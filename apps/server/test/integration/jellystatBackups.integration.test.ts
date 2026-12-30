/**
 * One history that reaches Tracearr three ways: in a Jellystat 1 backup, in a Jellystat 2 backup
 * and from the Playback Reporting plugin itself. Also that a look at a backup tells what its
 * import then does.
 *
 * Run with: pnpm --filter @tracearr/server test:integration jellystatBackups
 */

import '../../src/test/ownTmpdir.js';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, like } from 'drizzle-orm';
import { createStoppedSession, createTestServer } from '@tracearr/test-utils/factories';
import type * as MediaServerModule from '../../src/services/mediaServer/index.js';
import { db } from '../../src/db/client.js';
import { libraryItems, servers, serverUsers, sessions, users } from '../../src/db/schema.js';
import { inspectJellystatBackup } from '../../src/services/import/jellystatInspect.js';
import { jellystatPluginRowId } from '../../src/services/import/jellystatV2.js';
import { importJellystatBackup } from '../../src/services/jellystat.js';
import { importPlaybackReporting } from '../../src/services/playbackReporting.js';
import {
  BAC_SERVER_ID,
  startedBackup,
  writeBac,
  type BacActivity,
} from '../../src/test/jellystatBackups.js';

const PLUGIN_COLUMNS = [
  'DateCreated',
  'UserId',
  'ItemId',
  'ItemType',
  'ItemName',
  'PlaybackMethod',
  'ClientName',
  'DeviceName',
  'PlayDuration',
];

const pluginRow = (
  rowid: string,
  DateCreated: string,
  { UserId = 'ann', ItemId = 'film-1', ItemType = 'Movie', ItemName = 'Invented Film' } = {}
) => [
  rowid,
  DateCreated,
  UserId,
  ItemId,
  ItemType,
  ItemName,
  'DirectPlay',
  'Jellyfin Web',
  'Firefox',
  '3600',
];

const PLUGIN_ROWS = [
  pluginRow('41', '2024-01-11 20:00:00'),
  pluginRow('42', '2024-01-12 20:00:00'),
  pluginRow('43', '2024-02-02 15:00:00'),
  pluginRow('44', '2024-01-20 20:00:00'),
];

const { mediaServer } = vi.hoisted(() => ({
  mediaServer: {
    identity: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1' as string | null,
    items: [] as object[],
    pluginRows: [] as string[][],
    pluginReads: 0,
  },
}));

vi.mock('../../src/services/mediaServer/index.js', async (importOriginal) => {
  const { fakeJellyfinClient: fake } = await import('../../src/test/mediaServerFakes.js');
  const client = () =>
    fake({
      getUsers: () => Promise.resolve([{ id: 'ann', username: 'Ann', isAdmin: false }]),
      getServerIdentity: () => Promise.resolve(mediaServer.identity),
      getItems: () => Promise.resolve(mediaServer.items as never),
      getPlaybackReportingInfo: () =>
        Promise.resolve({
          installed: true,
          columns: PLUGIN_COLUMNS,
          totalRecords: mediaServer.pluginRows.length,
        } as never),
      queryPlaybackReporting: (query) => {
        mediaServer.pluginReads++;
        const [, after, limit] = /rowid > (\d+) .* LIMIT (\d+)/.exec(query) ?? [];
        return Promise.resolve(
          mediaServer.pluginRows
            .filter(([rowid]) => Number(rowid) > Number(after))
            .slice(0, Number(limit))
        );
      },
    });
  return {
    ...(await importOriginal<typeof MediaServerModule>()),
    createMediaServerClient: client,
    createJellyfinEmbyClient: client,
  };
});

let serverId: string;

beforeEach(async () => {
  serverId = (await createTestServer({ type: 'jellyfin' })).id;
  await db.update(servers).set({ machineIdentifier: null }).where(eq(servers.id, serverId));
  mediaServer.identity = BAC_SERVER_ID;
  mediaServer.items = [];
  mediaServer.pluginRows = PLUGIN_ROWS;
  mediaServer.pluginReads = 0;
});

const v1Play = (Id: string, ActivityDateInserted: string, more: Record<string, unknown> = {}) => ({
  Id,
  UserId: 'ann',
  UserName: 'Ann',
  Client: 'Jellyfin Web',
  DeviceName: 'Firefox',
  NowPlayingItemId: 'film-1',
  NowPlayingItemName: 'Invented Film',
  PlaybackDuration: '3600',
  ActivityDateInserted,
  PlayMethod: 'DirectPlay',
  imported: false,
  ...more,
});

const bacPlay = (
  Id: string,
  DateCreated: string,
  more: Partial<BacActivity> = {}
): BacActivity => ({
  Id,
  UserId: 'ann',
  UserName: 'Ann',
  Duration: 3600,
  DateCreated,
  ...more,
});

const v1File = (plays: object[]) => JSON.stringify([{ jf_playback_activity: plays }]);

let bacCount = 0;
const bacFile = (plays: BacActivity[]) =>
  readFile(writeBac(join(process.env.TMPDIR!, `${bacCount++}.bac`), plays));

const importV1 = async (
  plays: object[],
  { enrichMedia = false, ...options }: { enrichMedia?: boolean; movedServer?: boolean } = {}
) =>
  importJellystatBackup(
    serverId,
    await startedBackup(v1File(plays)),
    enrichMedia,
    undefined,
    options
  );

const importV2 = async (
  plays: BacActivity[],
  {
    enrichMedia = false,
    ...options
  }: { enrichMedia?: boolean; movedServer?: boolean; sourceServerId?: string } = {}
) =>
  importJellystatBackup(
    serverId,
    await startedBackup(await bacFile(plays)),
    enrichMedia,
    undefined,
    { sourceServerId: BAC_SERVER_ID, ...options }
  );

const importPlugin = ({ importFullRange = false } = {}) =>
  importPlaybackReporting(serverId, {
    timezone: 'America/New_York',
    enrichMedia: false,
    importFullRange,
  });

const hashed = (rowid: string) => jellystatPluginRowId(BAC_SERVER_ID, rowid);
const recorded = (n: number) => `0b5f7a51-0000-4000-8000-00000000000${n}`;

const storedDays = async () => {
  const stored = await db
    .select({ startedAt: sessions.startedAt })
    .from(sessions)
    .where(eq(sessions.serverId, serverId))
    .orderBy(asc(sessions.startedAt));
  return stored.map(({ startedAt }) => startedAt.toISOString().slice(0, 10));
};

describe('the same history from every source', () => {
  // The plugin writes New York time. Jellystat 1 took it for UTC, Jellystat 2 converts it. The
  // plugin was reinstalled once and counted from 1 again, so 44 is a play of 2023 and one of 2024.
  // Row 43 is a play Jellystat recorded too, and Jellystat 2 has it at the wrong hour
  const steps = {
    v1: () =>
      importV1([
        v1Play('44', '2023-06-10T20:00:00.000Z', { imported: true }),
        v1Play('41', '2024-01-11T20:00:00.000Z', { imported: true }),
        v1Play('42', '2024-01-12T20:00:00.000Z', { imported: true }),
        v1Play(recorded(1), '2024-02-01T21:00:00.000Z'),
        v1Play(recorded(2), '2024-02-02T21:00:00.000Z'),
      ]),
    v2: () =>
      importV2([
        bacPlay('44', '2023-06-10 20:00:00', { Imported: 1 }),
        bacPlay('41', '2024-01-11 20:00:00', { Imported: 1 }),
        bacPlay(hashed('41'), '2024-01-12 01:00:00', { Imported: 1 }),
        bacPlay(hashed('42'), '2024-01-13 01:00:00', { Imported: 1 }),
        bacPlay(hashed('43'), '2024-02-02 15:00:00', { Imported: 1 }),
        bacPlay(hashed('44'), '2024-01-21 01:00:00', { Imported: 1 }),
        bacPlay(recorded(1), '2024-02-01 21:00:00'),
        bacPlay(recorded(2), '2024-02-02 21:00:00'),
        bacPlay(recorded(3), '2024-02-04 21:00:00.123457'),
      ]),
    plugin: () => importPlugin(),
  };
  type Step = keyof typeof steps;

  it.each<[Step, Step, Step]>([
    ['v1', 'v2', 'plugin'],
    ['v1', 'plugin', 'v2'],
    ['v2', 'v1', 'plugin'],
    ['v2', 'plugin', 'v1'],
    ['plugin', 'v1', 'v2'],
    ['plugin', 'v2', 'v1'],
  ])('is stored once, imported as %s, %s, %s and all again', async (...order) => {
    let imported = 0;
    for (const step of order) {
      const result = await steps[step]();
      expect(result.errors).toBe(0);
      imported += result.imported;
    }

    expect(await storedDays()).toEqual([
      '2023-06-10',
      expect.stringMatching(/^2024-01-1[12]$/),
      expect.stringMatching(/^2024-01-1[23]$/),
      expect.stringMatching(/^2024-01-2[01]$/),
      '2024-02-01',
      '2024-02-02',
      '2024-02-04',
    ]);
    expect(imported).toBe(7);
    for (const step of order) expect((await steps[step]()).imported).toBe(0);
  });
});

describe('a play that both Jellystat and the plugin recorded', () => {
  const LEFT_OUT =
    '1 play left out because Jellystat and the Playback Reporting plugin both had it';

  it('comes in once from a version 2 backup, and its plugin row alone not at all', async () => {
    const plugin = bacPlay(hashed('43'), '2024-02-02 15:00:00', { Imported: 1 });
    const both = await importV2([bacPlay(recorded(1), '2024-02-02 21:00:00'), plugin]);
    const pluginOnly = await importV2([plugin]);

    expect([both.imported, pluginOnly.imported]).toEqual([1, 0]);
    for (const result of [both, pluginOnly]) {
      expect(result.message).toContain(LEFT_OUT);
      expect(result.skipped).toBe(1);
    }
  });

  it('is not one of somebody else, of another title or of another day', async () => {
    const result = await importV2([
      bacPlay(recorded(1), '2024-02-02 21:00:00'),
      bacPlay(hashed('1'), '2024-02-02 20:00:00', { Imported: 1, UserId: 'bob', UserName: 'Bob' }),
      bacPlay(hashed('2'), '2024-02-02 20:00:00', {
        Imported: 1,
        ItemId: 'film-2',
        Name: 'Another Film',
      }),
      bacPlay(hashed('3'), '2024-02-04 20:00:00', { Imported: 1 }),
    ]);

    expect(result).toMatchObject({ imported: 4, skipped: 0 });
  });

  it.each([
    [
      'version 1',
      () =>
        importV1([
          v1Play(recorded(1), '2024-02-02T18:30:00.000Z'),
          v1Play(recorded(2), '2024-02-02T21:00:00.000Z'),
        ]),
    ],
    [
      'version 2',
      () =>
        importV2([
          bacPlay(recorded(1), '2024-02-02 18:30:00'),
          bacPlay(recorded(2), '2024-02-02 21:00:00'),
        ]),
    ],
  ])('stands for one viewing when the plugin came before a %s backup', async (_name, run) => {
    await importPlugin();

    const first = await run();
    const again = await run();

    expect(first).toMatchObject({ imported: 1, skipped: 1 });
    expect(first.message).toContain(LEFT_OUT);
    expect(again).toMatchObject({ imported: 0, skipped: 2 });
    const [viewing] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.externalSessionId, recorded(1)));
    expect(viewing).toBeDefined();
  });
});

describe('a play Jellystat and the plugin recorded under different items', () => {
  const PILOT = { SeriesName: 'Invented Show', NowPlayingItemName: 'Pilot' };

  it('comes in once from a file in which Jellystat moved its own to a new item', async () => {
    const result = await importV2([
      bacPlay(recorded(1), '2024-02-02 21:00:00', { ItemId: 'new-id' }),
      bacPlay('42', '2024-02-02 15:00:00', { ItemId: 'old-id', Imported: 1 }),
      bacPlay(hashed('42'), '2024-02-02 20:00:00', { ItemId: 'old-id', Imported: 1 }),
    ]);

    expect(result).toMatchObject({ imported: 1, skipped: 2 });
    expect(await storedDays()).toEqual(['2024-02-02']);
  });

  describe.each([
    [
      'on a server that was moved',
      () =>
        importV1([v1Play(recorded(1), '2024-02-02T21:00:00.000Z', { UserId: 'old-ann' })], {
          movedServer: true,
        }),
      () =>
        importV2(
          [bacPlay(hashed('43'), '2024-02-02 15:00:00', { UserId: 'old-ann', Imported: 1 })],
          { movedServer: true }
        ),
    ],
    [
      'stored under its show',
      () =>
        importV1([
          v1Play(recorded(1), '2024-02-02T21:00:00.000Z', {
            ...PILOT,
            NowPlayingItemId: 'show-1',
            EpisodeId: 'episode-1',
          }),
        ]),
      () =>
        importV2([
          bacPlay(hashed('43'), '2024-02-02 15:00:00', {
            Name: 'Pilot',
            SeriesName: 'Invented Show',
            ItemId: 'episode-1',
            Imported: 1,
          }),
        ]),
    ],
  ])('%s', (_name, recordedFile, pluginFile) => {
    it.each([
      ['recorded', recordedFile, pluginFile],
      ['plugin', pluginFile, recordedFile],
    ])('is stored once with the %s play first', async (_first, first, second) => {
      const results = [await first(), await second(), await first(), await second()];

      expect(results.map(({ imported }) => imported)).toEqual([1, 0, 0, 0]);
    });
  });

  // A daily show whose episodes are all called the same
  const daily = (n: number) => ({ Name: 'Episode', SeriesName: 'Daily', ItemId: `daily-${n}` });

  it('keeps the episodes of a show that all have one title', async () => {
    const result = await importV2([
      bacPlay(recorded(1), '2024-02-02 11:00:00', daily(1)),
      bacPlay(recorded(2), '2024-02-02 12:00:00', daily(2)),
      bacPlay(recorded(3), '2024-02-02 13:00:00', daily(3)),
      bacPlay(hashed('1'), '2024-02-02 10:00:00', { ...daily(1), Imported: 1 }),
      bacPlay(hashed('2'), '2024-02-02 11:00:00', { ...daily(2), Imported: 1 }),
      bacPlay(hashed('4'), '2024-02-02 13:00:00', { ...daily(4), Imported: 1 }),
      bacPlay(hashed('5'), '2024-02-02 14:00:00', { ...daily(5), Imported: 1 }),
    ]);

    // Of rows 4 and 5 one can be the third recording under an older item, never both
    expect(result).toMatchObject({ imported: 4, skipped: 3 });
  });

  it('tells such episodes apart by their numbers where both are known', async () => {
    mediaServer.items = [1, 2].map((n) => ({
      Id: `daily-${n}`,
      Name: 'Episode',
      Type: 'Episode',
      ParentIndexNumber: 1,
      IndexNumber: n,
    }));
    const { Name, SeriesName } = daily(1);

    await importV2([bacPlay(hashed('1'), '2024-02-02 10:00:00', { ...daily(1), Imported: 1 })], {
      enrichMedia: true,
    });
    const other = await importV1(
      [
        v1Play(recorded(2), '2024-02-02T12:00:00.000Z', {
          SeriesName,
          NowPlayingItemName: Name,
          NowPlayingItemId: 'daily-2',
          EpisodeId: 'daily-2',
        }),
      ],
      { enrichMedia: true }
    );

    expect(other.imported).toBe(1);
  });
});

it('lets a stored plugin play stand for the plugin row of a file before a recorded one', async () => {
  await importPlugin();

  const result = await importV1([
    v1Play('42', '2024-01-12T20:00:00.000Z', { imported: true }),
    v1Play(recorded(1), '2024-01-13T20:00:00.000Z'),
  ]);

  expect(result).toMatchObject({ imported: 1, skipped: 1 });
});

it('pairs many plays of one title whose plugin times are off by hours', async () => {
  const HOUR = 3_600_000;
  const START = Date.UTC(2024, 2, 1);
  const ends = Array.from({ length: 60 }, (_, n) => START + n * 8 * HOUR + (n % 7) * 0.9 * HOUR);
  const at = (time: number) => new Date(time).toISOString().replace('T', ' ').replace('Z', '');
  await importV2(
    ends.map((end, n) => bacPlay(hashed(String(n)), at(end - HOUR - 5 * HOUR), { Imported: 1 }))
  );

  const result = await importV1(
    ends.map((end, n) =>
      v1Play(`0b5f7a51-0000-4000-8000-${String(n).padStart(12, '0')}`, new Date(end).toISOString())
    )
  );

  expect(result).toMatchObject({ imported: 0, skipped: 60 });
});

it('takes a chosen server with another id for this one before a move, whoever says so', async () => {
  await db.insert(libraryItems).values({
    serverId,
    libraryId: 'movies',
    ratingKey: 'film-1',
    title: 'Something else',
    mediaType: 'movie',
  });

  await importV2(
    [bacPlay('rec', '2024-02-02 21:00:00', { UserId: 'old-ann', ServerId: 'old-server-id' })],
    { sourceServerId: 'old-server-id', movedServer: false }
  );

  const stored = await db
    .select({ ratingKey: sessions.ratingKey, username: serverUsers.username })
    .from(sessions)
    .innerJoin(serverUsers, eq(serverUsers.id, sessions.serverUserId))
    .where(eq(sessions.serverId, serverId));
  expect(stored).toEqual([{ ratingKey: null, username: 'Ann' }]);
  expect(await db.$count(serverUsers, eq(serverUsers.serverId, serverId))).toBe(1);
});

it('takes a plugin row under both its ids for one play only around the same time', async () => {
  const result = await importV2([
    bacPlay('41', '2024-01-11 20:00:00', { Imported: 1 }),
    bacPlay(hashed('41'), '2024-06-11 20:00:00', { Imported: 1 }),
    bacPlay('42', '2024-01-12 20:00:00', { Imported: 1 }),
    bacPlay(hashed('42'), '2024-01-13 01:00:00', { Imported: 1 }),
  ]);

  expect(await storedDays()).toEqual(['2024-01-11', '2024-01-13', '2024-06-11']);
  expect(result).toMatchObject({ imported: 3, skipped: 1 });
  expect(result.message).toContain('1 play left out because the backup holds it twice');
});

it.each([
  [
    'version 1',
    (day: string) =>
      importV1([
        v1Play(recorded(1), '2024-01-01T21:00:00.000Z'),
        v1Play('41', `${day}T20:00:00.000Z`, { imported: true }),
        v1Play(recorded(2), '2024-12-01T21:00:00.000Z'),
      ]),
  ],
  [
    'version 2',
    (day: string) =>
      importV2([
        bacPlay(recorded(1), '2024-01-01 21:00:00'),
        bacPlay(hashed('41'), `${day} 20:00:00`, { Imported: 1 }),
        bacPlay(recorded(2), '2024-12-01 21:00:00'),
      ]),
  ],
])('stores two plays under one %s id once each', async (_name, importDay) => {
  const imported: number[] = [];
  for (const day of ['2024-03-11', '2024-06-11', '2024-03-11', '2024-06-11', '2024-03-11']) {
    imported.push((await importDay(day)).imported);
  }

  expect(imported).toEqual([3, 1, 0, 0, 0]);
});

it('takes the other plays of the plugin after a version 2 backup that has one of them', async () => {
  await importV2([bacPlay(hashed('41'), '2024-01-12 01:00:00', { Imported: 1 })]);

  expect(await importPlugin()).toMatchObject({ imported: 3, duplicates: 1, overlap: 0 });
});

it('takes a plugin row whose rowid an older plugin database used', async () => {
  await importV1([v1Play('43', '2024-01-15T20:00:00.000Z', { imported: true })]);

  expect(await importPlugin()).toMatchObject({ imported: 4, duplicates: 0 });
});

describe('the plugin after a backup', () => {
  const LEFT_OUT = '1 play left out because a Jellystat backup already brought it in';
  const fullHistory = () => importPlugin({ importFullRange: true });
  const storedPluginIds = async () => {
    const stored = await db
      .select({ id: sessions.externalSessionId })
      .from(sessions)
      .where(and(eq(sessions.serverId, serverId), like(sessions.externalSessionId, 'pr-%')))
      .orderBy(asc(sessions.externalSessionId));
    return stored.map(({ id }) => id);
  };

  // Row 41 is in the backup under its own id, row 43 as the play Jellystat recorded
  const backups = {
    'version 1': () =>
      importV1([
        v1Play('41', '2024-01-11T20:00:00.000Z', { imported: true }),
        v1Play(recorded(1), '2024-02-02T21:00:00.000Z'),
      ]),
    'version 2': () =>
      importV2([
        bacPlay(hashed('41'), '2024-01-12 01:00:00', { Imported: 1 }),
        bacPlay(recorded(1), '2024-02-02 21:00:00'),
      ]),
  };

  it.each(['version 1', 'version 2'] as const)(
    'adds with its full history only what a %s backup lacks',
    async (kind) => {
      await backups[kind]();

      const first = await fullHistory();
      const again = await fullHistory();
      const backupAgain = await backups[kind]();

      expect(first).toMatchObject({ imported: 2, duplicates: 1, overlap: 0, skipped: 2 });
      expect(again).toMatchObject({ imported: 0, duplicates: 3, overlap: 0, skipped: 4 });
      for (const result of [first, again]) expect(result.message).toContain(LEFT_OUT);
      expect(backupAgain.imported).toBe(0);
      expect(await storedPluginIds()).toEqual(['pr-42', 'pr-44']);
    }
  );

  it.each(['version 1', 'version 2'] as const)(
    'stops by default at the first play a %s backup has as recorded',
    async (kind) => {
      await backups[kind]();

      const result = await importPlugin();

      expect(result).toMatchObject({ imported: 2, duplicates: 1, overlap: 1, skipped: 2 });
      expect(result.message).not.toContain('left out');
    }
  );

  it('leaves out the first recorded play where the plugin saw it start earlier', async () => {
    await importV1([v1Play(recorded(1), '2024-02-02T21:00:00.000Z')]);
    mediaServer.pluginRows = [
      pluginRow('43', '2024-02-02 14:50:00'),
      pluginRow('44', '2024-02-02 17:00:00'),
    ];

    const result = await importPlugin();

    expect(result).toMatchObject({ imported: 0, overlap: 1, skipped: 2 });
    expect(result.message).toContain(LEFT_OUT);
  });

  it('brings in a second viewing on the same day that only the plugin saw', async () => {
    await importV1([v1Play(recorded(1), '2024-02-02T21:00:00.000Z')]);
    mediaServer.pluginRows = [
      pluginRow('43', '2024-02-02 15:00:00'),
      pluginRow('45', '2024-02-02 20:00:00'),
    ];

    const imported = [await fullHistory(), await fullHistory()].map((result) => result.imported);

    expect(imported).toEqual([1, 0]);
    expect(await storedPluginIds()).toEqual(['pr-45']);
  });

  it('counts a play of the backup once however far apart the rows are in the plugin', async () => {
    await importV1([v1Play(recorded(1), '2024-02-02T21:00:00.000Z')]);
    mediaServer.pluginRows = [
      pluginRow('1', '2024-02-02 20:00:00'),
      ...Array.from({ length: 5000 }, (_, n) =>
        pluginRow(String(n + 2), '2024-01-01 20:00:00', { UserId: 'nobody' })
      ),
      pluginRow('5002', '2024-02-02 15:00:00'),
    ];

    expect(await fullHistory()).toMatchObject({ imported: 1, skipped: 5001 });
    expect(await storedPluginIds()).toEqual(['pr-1']);
  });

  it('keeps a play of the backup for the row whose id it has', async () => {
    await importV2([bacPlay(hashed('43'), '2024-02-02 20:00:00', { Imported: 1 })]);
    mediaServer.pluginRows = [
      pluginRow('43', '2024-02-02 15:00:00'),
      pluginRow('45', '2024-02-02 16:00:00'),
    ];

    expect(await fullHistory()).toMatchObject({ imported: 1, duplicates: 1 });
  });

  it('knows an episode by its show and numbers where its id changed', async () => {
    const episode = { SeriesName: 'Invented Show', ItemId: 'old-id' };
    await importV2([
      bacPlay(recorded(1), '2024-02-02 21:00:00', { ...episode, Name: 'Pilot' }),
      bacPlay(recorded(2), '2024-02-02 23:00:00', { ...episode, Name: 'Second' }),
    ]);
    const ItemType = 'Episode';
    mediaServer.pluginRows = [
      pluginRow('1', '2024-02-02 15:00:00', {
        ItemType,
        ItemId: 'new-1',
        ItemName: 'Invented Show - s01e01 - Pilot',
      }),
      pluginRow('2', '2024-02-02 15:00:00', {
        ItemType,
        ItemId: 'new-2',
        ItemName: 'Another Show - s01e01 - Pilot',
      }),
    ];

    expect(await fullHistory()).toMatchObject({ imported: 1, skipped: 1 });
    expect(await storedPluginIds()).toEqual(['pr-2']);
  });

  it.each([false, true])(
    'adds nothing twice on a reinstalled server that kept the plugin database, full history: %s',
    async (importFullRange) => {
      const gone = { UserId: 'gone', UserName: 'Gail', ServerId: 'old-server-id', Imported: 1 };
      await importV2(
        [
          bacPlay(jellystatPluginRowId('old-server-id', '41'), '2024-01-12 01:00:00', gone),
          bacPlay(jellystatPluginRowId('old-server-id', '42'), '2024-01-13 01:00:00', gone),
        ],
        { sourceServerId: 'old-server-id' }
      );
      mediaServer.pluginRows = ['41', '42', '43'].map((rowid, n) =>
        pluginRow(rowid, `2024-01-1${n + 1} 20:00:00`, { UserId: 'gone' })
      );

      const first = await importPlugin({ importFullRange });
      const again = await importPlugin({ importFullRange });

      expect(first).toMatchObject({ imported: 1, duplicates: 0, skipped: 2 });
      expect(first.message).toContain('2 plays left out because a Jellystat backup');
      expect(again).toMatchObject({ imported: 0, duplicates: 1, skipped: 3 });
      expect(await storedDays()).toEqual(['2024-01-12', '2024-01-13', '2024-01-14']);
    }
  );

  it('reads the plugin once and takes every row where no backup was imported', async () => {
    const [ann] = await db.insert(users).values({ username: 'Ann' }).returning({ id: users.id });
    const [account] = await db
      .insert(serverUsers)
      .values({ serverId, userId: ann!.id, externalId: 'ann', username: 'Ann' })
      .returning({ id: serverUsers.id });
    await createStoppedSession({
      serverId,
      serverUserId: account!.id,
      mediaTitle: 'Invented Film',
      ratingKey: 'film-1',
      startedAt: new Date('2024-02-02T20:00:00Z'),
    });

    const first = await fullHistory();
    expect(first).toMatchObject({ imported: 4, skipped: 0 });
    expect(first.message).not.toContain('left out');
    expect(await fullHistory()).toMatchObject({ imported: 0, duplicates: 4 });
    expect(mediaServer.pluginReads).toBe(2);
  });
});

it.each([
  ['this server when it has somebody the server has', ['ann', 'old-ann'], 1],
  ['this server before a move when it has nobody the server has', ['old-ann'], 1],
])('takes a version 2 backup, with no id to compare, for %s', async (_name, people, imported) => {
  mediaServer.identity = null;

  const result = await importV2(
    people.map((UserId, n) => bacPlay(recorded(n), '2024-02-02 21:00:00', { UserId }))
  );

  // The namesake is held back on the same server, and is Ann on one that was moved
  expect(result).toMatchObject({ imported, departedAccounts: 0 });
});

it('gives a play from before a move no details of another title', async () => {
  mediaServer.items = [
    { Id: 'film-1', Name: 'Other', Type: 'Episode', ParentIndexNumber: 3, IndexNumber: 7 },
  ];

  await importV2([bacPlay('rec', '2024-02-02 21:00:00')], { enrichMedia: true, movedServer: true });

  const [stored] = await db.select().from(sessions).where(eq(sessions.serverId, serverId));
  expect(stored).toMatchObject({
    mediaType: 'movie',
    mediaTitle: 'Invented Film',
    ratingKey: null,
    seasonNumber: null,
  });
});

describe('a look at a backup', () => {
  const AFTER_SERVER_ADDED = '2099-01-01 10:00:00';
  const people = [
    { Id: 'known', UserId: 'ann', UserName: 'Ann' },
    { Id: 'left-1', UserId: 'gone', UserName: 'Gail' },
    { Id: 'left-2', UserId: 'gone', UserName: 'Gail', Name: '}]{" 漢字 \\"' },
    { Id: 'namesake', UserId: 'old-ann', UserName: 'ANN' },
    { Id: 'late', UserId: 'ann', UserName: 'Ann', DateCreated: AFTER_SERVER_ADDED },
    { Id: 'late-stranger', UserId: 'new', UserName: 'Nat', DateCreated: AFTER_SERVER_ADDED },
  ];
  const files = {
    'version 1': async () =>
      v1File(
        people.map(({ Id, UserId, UserName, Name, DateCreated }) =>
          v1Play(Id, `${(DateCreated ?? '2024-02-01 21:00:00').replace(' ', 'T')}Z`, {
            UserId,
            UserName,
            NowPlayingItemName: Name ?? 'Invented Film',
          })
        )
      ),
    'version 2': () =>
      bacFile(
        people.map(({ Id, DateCreated, ...more }) =>
          bacPlay(Id, DateCreated ?? '2024-02-01 21:00:00', more)
        )
      ),
  };

  it.each([
    ['version 1', false],
    ['version 1', true],
    ['version 2', false],
    ['version 2', true],
  ] as const)('tells what the import of a %s file does, moved: %s', async (kind, movedServer) => {
    const content = await files[kind]();
    const looked = join(process.env.TMPDIR!, 'looked-at');
    await writeFile(looked, content);
    const [server] = await db.select().from(servers).where(eq(servers.id, serverId));

    const summary = await inspectJellystatBackup(looked, server!, { movedServer });
    const result = await importJellystatBackup(
      serverId,
      await startedBackup(content),
      false,
      undefined,
      { movedServer, sourceServerId: summary.sourceServerId ?? undefined }
    );

    expect(summary).toMatchObject({
      plays: 6,
      departedPeople: 1,
      departedPlays: 2,
      sameNamePeople: 1,
      playsAfterServerAdded: 2,
      fromAnotherServer: false,
    });
    expect(result.imported + result.skipped).toBe(summary.plays);
    expect(result.departedAccounts).toBe(summary.departedPeople);
    const heldBack = movedServer ? 0 : 1;
    expect(result.imported).toBe(summary.plays - summary.playsAfterServerAdded - heldBack);
    const [departed] = await db
      .select()
      .from(serverUsers)
      .where(eq(serverUsers.externalId, 'gone'));
    expect(await db.$count(sessions, eq(sessions.serverUserId, departed!.id))).toBe(
      summary.departedPlays
    );
  });
});
