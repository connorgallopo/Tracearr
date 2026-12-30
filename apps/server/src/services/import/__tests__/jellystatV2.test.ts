import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { jellystatPlaybackActivitySchema } from '@tracearr/shared';
import { BAC_SERVER_ID, writeBac, type BacActivity } from '../../../test/jellystatBackups.js';
import {
  jellystatPluginRowId,
  readJellystatV2Activities,
  scanJellystatV2,
} from '../jellystatV2.js';

const CABIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2';

let folder: string;
const bac = (activities: BacActivity[], servers?: { id: string; name: string }[]) =>
  writeBac(join(folder, 'backup.bac'), activities, servers);

async function readFile(path: string, serverId = BAC_SERVER_ID) {
  const rows: Record<string, unknown>[] = [];
  const scan = await scanJellystatV2(path);
  for await (const row of readJellystatV2Activities(path, serverId, scan)) rows.push(row);
  return rows;
}

const read = (activities: BacActivity[], serverId?: string) => readFile(bac(activities), serverId);

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'jellystat-v2-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('jellystatPluginRowId', () => {
  it('gives the id Jellystat 2.0.3 wrote for the row', () => {
    expect(jellystatPluginRowId(BAC_SERVER_ID, '42')).toBe('b271f3ae-bb1e-5331-ba0d-aa822c330db4');
  });
});

describe('readJellystatV2Activities', () => {
  it('gives a movie as a version 1 row with its runtime', async () => {
    const [row] = await read([
      {
        Id: 'play-1',
        PlayMethod: 'Transcode',
        MediaStreams: '[{"Codec":"hevc","Type":"Video"}]',
        TranscodingInfo: '{"VideoCodec":"h264","IsVideoDirect":false}',
        DateCreated: '2025-02-01 03:30:00.123457',
        RuntimeTicks: 72_000_000_000,
      },
    ]);

    expect(row).toMatchObject({
      Id: 'play-1',
      ServerId: BAC_SERVER_ID,
      UserId: 'user-1',
      UserName: 'Ann',
      NowPlayingItemId: 'film-1',
      NowPlayingItemName: 'Invented Film',
      EpisodeId: null,
      PlaybackDuration: 5400,
      PlayMethod: 'Transcode',
      MediaStreams: [{ Codec: 'hevc', Type: 'Video' }],
      TranscodingInfo: { VideoCodec: 'h264', IsVideoDirect: false },
      RemoteEndPoint: '192.168.1.20',
      DeviceName: 'Firefox',
      DeviceId: 'device-1',
      RuntimeTicks: 72_000_000_000,
      imported: false,
    });
    expect(new Date(String(row?.ActivityDateInserted)).toISOString()).toBe(
      '2025-02-01T03:30:00.123Z'
    );
    expect(jellystatPlaybackActivitySchema.safeParse(row).success).toBe(true);
  });

  it('keys an episode on the episode, which has no episodes table to look it up in', async () => {
    const [row] = await read([
      {
        Id: 'play-1',
        Name: 'The Second',
        SeriesName: 'Invented Show',
        ItemId: 'episode-9',
        SeriesId: 'show-1',
        SeasonId: 'season-1',
      },
    ]);

    expect(row).toMatchObject({
      NowPlayingItemId: 'episode-9',
      EpisodeId: 'episode-9',
      SeasonId: 'season-1',
      SeriesName: 'Invented Show',
    });
  });

  it('takes the season off an episode id that old plugin rows carry it on', async () => {
    const [row] = await read([
      {
        Id: '42',
        Imported: 1,
        ItemId: 'episode-9season-1',
        SeriesId: 'episode-9',
        SeasonId: 'season-1',
      },
    ]);

    expect(row).toMatchObject({ NowPlayingItemId: 'episode-9', EpisodeId: 'episode-9' });
  });

  it('marks a plugin row, and gives no date for one Jellystat could not read', async () => {
    const rows = await read([
      { Id: jellystatPluginRowId(BAC_SERVER_ID, '1'), Imported: 1 },
      {
        Id: jellystatPluginRowId(BAC_SERVER_ID, '2'),
        Imported: 1,
        DateCreated: '1970-01-01 00:00:00',
      },
    ]);

    expect(rows.map((row) => [row.imported, row.ActivityDateInserted])).toEqual([
      [true, '2025-02-01T03:30:00Z'],
      [true, null],
    ]);
  });

  it('gives a plugin row once when the file also has it under its version 1 id', async () => {
    const hashed = jellystatPluginRowId(BAC_SERVER_ID, '42');
    const rows = await read([
      { Id: '42', Imported: 1 },
      { Id: '43', Imported: 1 },
      { Id: hashed, Imported: 1 },
    ]);

    expect(rows.map((row) => row.Id)).toEqual(['43', hashed]);
  });

  it.each(['Unknown', null, '', 'na'])(
    'takes the play method %s as not known',
    async (PlayMethod) => {
      const [row] = await read([{ Id: 'play-1', PlayMethod }]);
      expect(row?.PlayMethod).toBe('Unknown');
      expect(jellystatPlaybackActivitySchema.safeParse(row).success).toBe(true);
    }
  );

  it('keeps a play whose stream details are damaged', async () => {
    const [row] = await read([{ Id: 'play-1', MediaStreams: '[{', TranscodingInfo: 'x' }]);
    expect(row).toMatchObject({ Id: 'play-1', MediaStreams: null, TranscodingInfo: null });
  });

  it.each([
    ['no date', `UPDATE Activity SET DateCreated = x'00' WHERE Id = 'odd'`],
    ['an unreadable date', `UPDATE Activity SET DateCreated = 'soon' WHERE Id = 'odd'`],
    [
      'a duration no number can hold',
      `UPDATE Activity SET Duration = ${2n ** 62n} WHERE Id = 'odd'`,
    ],
  ])('keeps reading past a row with %s, which the import then refuses', async (_name, change) => {
    const path = bac([{ Id: 'before' }, { Id: 'odd' }, { Id: 'after' }]);
    const db = new DatabaseSync(path);
    db.exec(change);
    db.close();

    const rows = await readFile(path);

    expect(
      rows.map((row) => [row.Id, jellystatPlaybackActivitySchema.safeParse(row).success])
    ).toEqual([
      ['before', true],
      ['odd', false],
      ['after', true],
    ]);
    expect((await scanJellystatV2(path)).servers[0]).toMatchObject({ plays: 2 });
  });

  it('reads the rows of a file whose row numbers are far apart', async () => {
    const path = bac([{ Id: 'first' }, { Id: 'far' }]);
    const db = new DatabaseSync(path);
    db.exec(`UPDATE Activity SET rowid = ${2n ** 62n} WHERE Id = 'far'`);
    db.exec(`UPDATE Activity SET rowid = -5 WHERE Id = 'first'`);
    db.close();

    expect((await readFile(path)).map((row) => row.Id)).toEqual(['first', 'far']);
  });

  it('gives the plays of one server only', async () => {
    const rows = await read([{ Id: 'home' }, { Id: 'cabin', ServerId: CABIN_ID }], CABIN_ID);
    expect(rows.map((row) => row.Id)).toEqual(['cabin']);
  });
});

describe('scanJellystatV2', () => {
  it('counts the plays an import can use, for servers without a row of their own too', async () => {
    const path = bac(
      [
        { Id: 'play-1' },
        { Id: '42', Imported: 1, Name: 'Another Film', ItemId: 'film-2' },
        {
          Id: jellystatPluginRowId(BAC_SERVER_ID, '42'),
          Imported: 1,
          Name: 'Another Film',
          ItemId: 'film-2',
        },
        { Id: 'undated', Imported: 1, DateCreated: '1970-01-01 00:00:00' },
        { Id: 'play-2', ServerId: 'deleted-server' },
      ],
      [
        { id: BAC_SERVER_ID, name: 'Home' },
        { id: CABIN_ID, name: 'Cabin' },
      ]
    );

    expect((await scanJellystatV2(path)).servers).toEqual([
      { id: CABIN_ID, name: 'Cabin', plays: 0, recordedTwice: 0, storedTwice: 0 },
      { id: BAC_SERVER_ID, name: 'Home', plays: 2, recordedTwice: 0, storedTwice: 1 },
      { id: 'deleted-server', name: 'deleted-server', plays: 1, recordedTwice: 0, storedTwice: 0 },
    ]);
  });

  it('leaves out a plugin row of a play Jellystat recorded, up to 27 hours apart', async () => {
    const plugin = (Id: string, DateCreated: string, more: Partial<BacActivity> = {}) => ({
      Id,
      DateCreated,
      Imported: 1,
      ...more,
    });
    const { servers, leftOut } = await scanJellystatV2(
      bac([
        { Id: 'recorded', DateCreated: '2025-02-01 03:30:00' },
        plugin('off-by-hours', '2025-02-01 16:00:00', { UserId: 'USER-1' }),
        plugin('two-days-later', '2025-02-03 03:30:00'),
        plugin('other-item', '2025-02-01 02:00:00', { ItemId: 'film-2', Name: 'Another Film' }),
        plugin('other-person', '2025-02-01 02:00:00', { UserId: 'user-2' }),
        plugin('other-server', '2025-02-01 02:00:00', { ServerId: CABIN_ID }),
      ])
    );

    expect([...leftOut]).toEqual(['off-by-hours']);
    expect(servers.find(({ id }) => id === BAC_SERVER_ID)).toMatchObject({
      plays: 4,
      recordedTwice: 1,
    });
  });

  it('leaves no files beside a backup in WAL mode', async () => {
    const path = bac([{ Id: 'play-1' }]);
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL');
    db.close();

    expect((await readFile(path)).map((row) => row.Id)).toEqual(['play-1']);
    expect(await readdir(folder)).toEqual(['backup.bac']);
  });

  it.each(['Activity', 'Servers'])('refuses a file whose %s is a view', async (name) => {
    const path = bac([{ Id: 'play-1' }]);
    const db = new DatabaseSync(path);
    db.exec(`ALTER TABLE ${name} RENAME TO Hidden; CREATE VIEW ${name} AS SELECT * FROM Hidden`);
    db.close();

    await expect(scanJellystatV2(path)).rejects.toMatchObject({ problem: 'notJellystat' });
  });

  it('refuses a damaged file without quoting it', async () => {
    const path = join(folder, 'damaged.bac');
    await writeFile(path, `SQLite format 3\0${'invented-api-key'.repeat(100)}`);

    await expect(scanJellystatV2(path)).rejects.toMatchObject({
      problem: 'unreadable',
      message: expect.not.stringContaining('invented-api-key'),
    });
  });
});
