import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseJellystatBackup } from '../../jellystat.js';
import { isSqliteFile, readJellystatV1Activities } from '../jellystatFile.js';

let folder: string;
let path: string;

async function read(content: string) {
  await writeFile(path, content);
  const rows: unknown[] = [];
  for await (const row of readJellystatV1Activities(path)) rows.push(row);
  return rows;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'jellystat-file-'));
  path = join(folder, 'backup');
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

const HARD_STRINGS = [
  'plain',
  '}]},{"jf_playback_activity":[{',
  'quote " and \\ and \\" and trailing \\',
  '\u00e9\u6f22\ud83d\ude00\u2028\n\t',
  '',
];

const row = (index: number, title: string) => ({
  Id: `play-${index}`,
  NowPlayingItemName: title,
  MediaStreams: [{ Type: 'Video', DisplayTitle: title }, { nested: [[], {}, [title]] }],
  PlayState: { [title]: null },
});

describe('readJellystatV1Activities', () => {
  it.each([
    ['compact', undefined],
    ['indented', 2],
  ])('reads the plays the import finds, wherever a read ends (%s)', async (_name, indent) => {
    // Runs of three-byte characters move every later byte, so reads end inside each kind of token
    const activity = Array.from({ length: 3000 }, (_, i) =>
      row(i, `${HARD_STRINGS[i % HARD_STRINGS.length]}${'\u6f22'.repeat(i % 97)}`)
    );
    const others = HARD_STRINGS.map((title, i) => row(i, title));
    const sections = [
      { jf_library_items: others },
      { jf_library_episodes: [], jf_playback_activity: activity },
      { jf_playback_activity: others },
    ];
    const content = JSON.stringify(sections, null, indent);
    expect(Buffer.byteLength(content)).toBeGreaterThan(4 * 256 * 1024);

    const plays = await read(content);
    expect(plays).toEqual(activity);
    expect(plays).toEqual(parseJellystatBackup(content).activities);
  });

  it('reads the plays of a JSONL backup between other tables', async () => {
    const activity = Array.from({ length: 3000 }, (_, i) =>
      row(i, `${HARD_STRINGS[i % HARD_STRINGS.length]}${'\u6f22'.repeat(i % 97)}`)
    );
    const table = (name: string, rows: unknown[]) => [
      JSON.stringify({ type: 'table', table: name }),
      ...rows.map((data) => JSON.stringify({ type: 'row', table: name, data })),
    ];
    const lines = [
      ...table('jf_libraries', [row(1, 'x')]),
      ...table('jf_playback_activity', activity),
      ...table('jf_library_items', [row(2, 'y')]),
    ];

    const content = lines.join('\n');
    expect(await read(content)).toEqual(activity);
    expect(await read(content)).toEqual(parseJellystatBackup(content).activities);
    expect(await read(`${lines.join('\r\n')}\r\n`)).toEqual(activity);
  });

  describe('a JSONL backup with a line over 16 MB', () => {
    const tableOf = (name: string, data: unknown) =>
      `${JSON.stringify({ type: 'table', table: name })}\n${JSON.stringify({ type: 'row', table: name, data })}\n`;
    const huge = { Id: 'long', Data: 'x'.repeat(17 * 1024 * 1024) };

    it('is read past the line when another table has it', async () => {
      const content = `${tableOf('jf_item_info', huge)}${tableOf('jf_playback_activity', { Id: '1' })}${tableOf('jf_libraries', huge)}`;

      const plays = await read(content);

      expect(plays).toEqual([{ Id: '1' }]);
      expect(plays).toEqual(parseJellystatBackup(content).activities);
    });

    it('is refused as unreadable when the line is a play', async () => {
      await expect(read(tableOf('jf_playback_activity', huge))).rejects.toMatchObject({
        problem: 'unreadable',
      });
    });
  });

  it('reads no plays from a backup that left the table out', async () => {
    expect(await read('[{"jf_library_items":[]}]')).toEqual([]);
  });

  it.each([
    ['a Streamystats export', '{\n  "exportInfo": {"version": "streamystats"}, "sessions": []}'],
  ])('knows %s', async (_name, content) => {
    await expect(read(content)).rejects.toMatchObject({ problem: 'streamystats' });
  });

  it.each([
    ['another JSON array', '[{"name":"x"}]'],
    ['an empty array', '[]'],
    ['another JSON object', '{"name":"x"}'],
    ['another JSON object over lines', '{\n "name": "x"\n}'],
    ['text', 'Id,Name'],
    ['an empty file', ''],
  ])('refuses %s as not from Jellystat', async (_name, content) => {
    await expect(read(content)).rejects.toMatchObject({ problem: 'notJellystat' });
  });

  it.each([
    ['cut off inside a play', '[{"jf_playback_activity":[{"Id":"1"},{"Id":"2'],
    ['cut off after a play', '[{"jf_playback_activity":[{"Id":"1"}'],
    ['with text after its end', '[{"jf_playback_activity":[{"Id":"1"}]}] more'],
    ['with a broken play', '[{"jf_playback_activity":[{"Id":}]}]'],
    [
      'cut off in a JSONL line',
      '{"type":"table","table":"jf_playback_activity"}\n{"type":"row","table":"jf_playb',
    ],
  ])('refuses a backup %s as unreadable', async (_name, content) => {
    await expect(read(content)).rejects.toMatchObject({ problem: 'unreadable' });
  });
});

describe('isSqliteFile', () => {
  it('goes by the first bytes', async () => {
    await writeFile(path, 'SQLite format 3\0rest');
    expect(await isSqliteFile(path)).toBe(true);
    await writeFile(path, '[{}]');
    expect(await isSqliteFile(path)).toBe(false);
  });
});
