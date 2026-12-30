/**
 * Imported plays of people who have left the media server: a Jellystat backup with one person
 * still on the server and one who is gone, and what sign-in, user sync and the poller make of
 * the removed account it adds. Also what importing the same backup again changes on stored plays.
 *
 * Run with: pnpm --filter @tracearr/server test:integration departedAccounts
 */

import '../../src/test/ownTmpdir.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { createTestServer, createTestSession } from '@tracearr/test-utils/factories';
import type * as LeaderLeaseModule from '../../src/services/leaderLease.js';
import type * as MediaServerModule from '../../src/services/mediaServer/index.js';
import type { MediaSession, MediaUser } from '../../src/services/mediaServer/index.js';
import { db } from '../../src/db/client.js';
import { servers, serverUsers, sessions, users } from '../../src/db/schema.js';
import { canMemberLogin } from '../../src/lib/authGuards.js';
import { ownServerUsers } from '../../src/lib/scope.js';
import {
  invalidateAutomationsCache,
  invalidateServersCache,
} from '../../src/jobs/poller/database.js';
import { initializePoller, stopPoller, triggerPoll } from '../../src/jobs/poller/index.js';
import { createCacheService, createPubSubService } from '../../src/services/cache.js';
import { createUserMapping, departedAccounts } from '../../src/services/import/index.js';
import { importJellystatBackup } from '../../src/services/jellystat.js';
import { startedBackup } from '../../src/test/jellystatBackups.js';
import { fakeJellyfinClient } from '../../src/test/mediaServerFakes.js';
import { syncServer } from '../../src/services/sync.js';
import { compressSessionChunks } from '../../src/test/compressChunks.js';

const { serverState } = vi.hoisted(() => ({
  serverState: { users: [] as unknown[], playing: [] as unknown[] },
}));

vi.mock('../../src/services/mediaServer/index.js', async (importOriginal) => {
  const { fakeJellyfinClient: fake } = await import('../../src/test/mediaServerFakes.js');
  return {
    ...(await importOriginal<typeof MediaServerModule>()),
    createMediaServerClient: () =>
      fake({
        getUsers: () => Promise.resolve(serverState.users as MediaUser[]),
        getSessions: () => Promise.resolve(serverState.playing as MediaSession[]),
      }),
  };
});

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderLeaseModule>()),
  isLeader: () => true,
}));

const PRESENT: MediaUser = { id: 'jf-present', username: 'Pat', isAdmin: false };
const DEPARTED: MediaUser = { id: 'jf-departed', username: 'Dana', isAdmin: false };

const MOVIE_PLAY = {
  Id: 'rec-1',
  UserId: PRESENT.id,
  UserName: PRESENT.username,
  Client: 'Jellyfin Android TV',
  DeviceName: 'Living Room',
  DeviceId: 'device-1',
  ApplicationVersion: '0.18.4',
  NowPlayingItemId: 'jf-movie',
  NowPlayingItemName: 'Arrival',
  PlaybackDuration: '3600',
  ActivityDateInserted: '2024-03-10T21:00:00.000Z',
  PlayMethod: 'Transcode',
  MediaStreams: [{ Type: 'Video', Codec: 'hevc', BitRate: 12_000_000 }],
  TranscodingInfo: {
    IsVideoDirect: true,
    IsAudioDirect: false,
    TranscodeReasons: ['AudioCodecNotSupported'],
  },
  RemoteEndPoint: '192.168.1.20',
  imported: false,
};
const DEPARTED_PLAY = {
  ...MOVIE_PLAY,
  Id: 'rec-2',
  UserId: DEPARTED.id,
  UserName: DEPARTED.username,
  ActivityDateInserted: '2024-04-02T20:30:00.000Z',
};
const DEPARTED_PLUGIN_PLAY = {
  ...DEPARTED_PLAY,
  Id: '77',
  UserName: null,
  ActivityDateInserted: '2023-02-01T19:00:00.000Z',
  PlayMethod: 'DirectPlay',
  MediaStreams: null,
  TranscodingInfo: null,
  imported: true,
};

async function importBackup(
  serverId: string,
  plays: object[],
  options: { updateStreamDetails?: boolean; movedServer?: boolean } = {}
) {
  return importJellystatBackup(
    serverId,
    await startedBackup(JSON.stringify([{ jf_playback_activity: plays }])),
    false,
    undefined,
    options
  );
}

async function accountOf(serverId: string, externalId: string) {
  const rows = await db.select().from(serverUsers).where(eq(serverUsers.serverId, serverId));
  const found = rows.filter((row) => row.externalId === externalId);
  expect(found).toHaveLength(1);
  return found[0]!;
}

function playsOf(serverId: string) {
  return db
    .select()
    .from(sessions)
    .where(eq(sessions.serverId, serverId))
    .orderBy(asc(sessions.startedAt));
}

let serverId: string;

beforeEach(async () => {
  serverId = (await createTestServer({ type: 'jellyfin' })).id;
  serverState.users = [PRESENT];
  serverState.playing = [];
});

describe('a Jellystat import with a person who left the server', () => {
  it('keeps their plays under one removed account, however often it runs', async () => {
    const plays = [MOVIE_PLAY, DEPARTED_PLUGIN_PLAY, DEPARTED_PLAY];

    const first = await importBackup(serverId, plays);
    const second = await importBackup(serverId, plays);

    expect(first).toMatchObject({ imported: 3, skipped: 0, departedAccounts: 1 });
    expect(second).toMatchObject({ imported: 0, skipped: 3, departedAccounts: 0 });

    const present = await accountOf(serverId, PRESENT.id);
    const departed = await accountOf(serverId, DEPARTED.id);
    expect(present.removedAt).toBeNull();
    expect(departed).toMatchObject({
      username: 'Dana',
      removedAt: expect.any(Date),
      isServerAdmin: false,
      libraryIds: null,
      joinedAt: null,
      lastActivityAt: new Date('2024-04-02T20:30:00.000Z'),
    });
    const [person] = await db.select().from(users).where(eq(users.id, departed.userId));
    expect(person).toMatchObject({
      username: 'Dana',
      role: 'member',
      lastActivityAt: departed.lastActivityAt,
    });
    expect(await db.$count(users)).toBe(2);

    expect(await playsOf(serverId)).toMatchObject([
      {
        externalSessionId: '77',
        serverUserId: departed.id,
        startedAt: new Date('2023-02-01T19:00:00.000Z'),
        stoppedAt: new Date('2023-02-01T20:00:00.000Z'),
      },
      {
        externalSessionId: 'rec-1',
        serverUserId: present.id,
        startedAt: new Date('2024-03-10T20:00:00.000Z'),
        playerVersion: '0.18.4',
        videoDecision: 'copy',
        audioDecision: 'transcode',
        transcodeInfo: { reasons: ['AudioCodecNotSupported'] },
      },
      { externalSessionId: 'rec-2', serverUserId: departed.id },
    ]);
  });

  it('gives the person no way to sign in and no access', async () => {
    await db.update(servers).set({ allowMemberLogin: true }).where(eq(servers.id, serverId));
    await importBackup(serverId, [MOVIE_PLAY, DEPARTED_PLAY]);
    const present = await accountOf(serverId, PRESENT.id);
    const departed = await accountOf(serverId, DEPARTED.id);

    expect(await canMemberLogin(departed.userId, serverId)).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(await ownServerUsers(departed.userId)).toEqual([]);
    expect(await ownServerUsers(present.userId)).toHaveLength(1);
  });

  it('gets the account back when a user sync lists it again', async () => {
    await importBackup(serverId, [MOVIE_PLAY, DEPARTED_PLAY]);
    const departed = await accountOf(serverId, DEPARTED.id);
    serverState.users = [PRESENT, { ...DEPARTED, username: 'Dana B' }];

    const result = await syncServer(serverId, { syncUsers: true, syncLibraries: false });

    expect(result).toMatchObject({ usersAdded: 0, usersRestored: 1, errors: [] });
    expect(await accountOf(serverId, DEPARTED.id)).toMatchObject({
      id: departed.id,
      userId: departed.userId,
      username: 'Dana B',
      removedAt: null,
    });
    expect((await playsOf(serverId))[1]).toMatchObject({
      externalSessionId: 'rec-2',
      serverUserId: departed.id,
    });
  });

  it('adds nobody and no play from the backup of another server', async () => {
    const result = await importBackup(serverId, [DEPARTED_PLAY, DEPARTED_PLUGIN_PLAY]);

    expect(result).toMatchObject({ imported: 0, skipped: 2, departedAccounts: 0 });
    expect(result.message).toContain('1 account was not added because');
    expect(await playsOf(serverId)).toEqual([]);
    expect(await db.$count(users)).toBe(1);
  });

  it('reads ids that differ only by dashes or case as one account', async () => {
    const pat = 'a91468af8ed947e0add77f191736dab5';
    const dana = 'b2c5e6f78ed947e0add77f191736dab5';
    const dashed = (id: string) =>
      id.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5').toUpperCase();
    serverState.users = [{ ...PRESENT, id: pat }];

    const result = await importBackup(serverId, [
      { ...DEPARTED_PLUGIN_PLAY, Id: '1', UserId: dashed(pat) },
      { ...DEPARTED_PLUGIN_PLAY, Id: '2', UserId: dashed(dana) },
      { ...DEPARTED_PLAY, UserId: dana },
    ]);

    expect(result).toMatchObject({ imported: 3, departedAccounts: 1 });
    const patAccount = await accountOf(serverId, pat);
    const danaAccount = await accountOf(serverId, dana);
    const plays = await playsOf(serverId);
    expect(new Map(plays.map((play) => [play.externalSessionId, play.serverUserId]))).toEqual(
      new Map([
        ['1', patAccount.id],
        ['2', danaAccount.id],
        ['rec-2', danaAccount.id],
      ])
    );
  });

  it('adds one account when two imports meet the same person at once', async () => {
    const importers = [1, 2, 3].map(() =>
      departedAccounts(serverId, new Map(), { listedIds: new Set() })
    );

    const ids = await Promise.all(
      importers.map((importer) => importer.idFor(DEPARTED.id, 'Dana', new Date('2024-01-01')))
    );

    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toBe((await accountOf(serverId, DEPARTED.id)).id);
    expect(importers.reduce((sum, importer) => sum + importer.added, 0)).toBe(1);
    expect(await db.$count(users)).toBe(1);
  });

  it('takes last activity from the stored plays when an attempt stopped before its end', async () => {
    const stopped = departedAccounts(serverId, new Map(), { listedIds: new Set() });
    const id = await stopped.idFor(DEPARTED.id, 'Dana', new Date('2023-01-01T00:00:00Z'));
    await createTestSession({
      serverId,
      serverUserId: id!,
      externalSessionId: 'rec-9',
      state: 'stopped',
      startedAt: new Date('2024-05-01T18:00:00Z'),
      stoppedAt: new Date('2024-05-01T20:00:00Z'),
    });

    await departedAccounts(serverId, await createUserMapping(serverId), {
      listedIds: new Set(),
    }).finish();

    const departed = await accountOf(serverId, DEPARTED.id);
    expect(departed.lastActivityAt).toEqual(new Date('2024-05-01T20:00:00Z'));
    const [person] = await db.select().from(users).where(eq(users.id, departed.userId));
    expect(person?.lastActivityAt).toEqual(new Date('2024-05-01T20:00:00Z'));
  });
});

describe('a Jellystat backup from before the server was reinstalled', () => {
  const REMOVED = new Date('2025-01-01T00:00:00Z');
  const playBy = (UserId: string, UserName: string, day: string) => ({
    ...MOVIE_PLAY,
    Id: `rec-${UserId}`,
    UserId,
    UserName,
    ActivityDateInserted: `${day}T21:00:00.000Z`,
  });
  const BACKUP = [
    playBy('old-pat', 'PAT', '2024-01-01'),
    playBy('old-sam', 'Sam', '2024-01-02'),
    playBy('old-olaf', 'Olaf', '2024-01-03'),
    playBy('old-dana', 'Dana', '2024-01-04'),
  ];

  const accounts = () =>
    db
      .select()
      .from(serverUsers)
      .where(eq(serverUsers.serverId, serverId))
      .orderBy(asc(serverUsers.externalId));

  /** Pat and Sam are on the new install; an older Sam and Olaf had been removed from it. */
  beforeEach(async () => {
    serverState.users = [PRESENT, { id: 'jf-sam', username: 'Sam', isAdmin: false }];
    for (const [externalId, username] of [
      ['jf-sam-old', 'sam'],
      ['jf-olaf', 'olaf'],
    ] as const) {
      const [person] = await db.insert(users).values({ username }).returning();
      await db
        .insert(serverUsers)
        .values({ userId: person!.id, serverId, externalId, username, removedAt: REMOVED });
    }
  });

  it("imports nothing without the owner's word", async () => {
    const result = await importBackup(serverId, BACKUP);

    expect(result).toMatchObject({ imported: 0, skipped: 4, departedAccounts: 0 });
    expect(result.message).toContain('4 accounts were not added because');
    expect(await accounts()).toHaveLength(4);
  });

  it('holds back a person whose username one account has when the file knows others by id', async () => {
    const here = { ...playBy('old-kim', 'Kim', '2024-01-05'), UserId: PRESENT.id };
    const mixed = [here, ...BACKUP];

    const unasked = await importBackup(serverId, mixed);

    // Pat's and Olaf's names belong to one account each; two accounts are named Sam
    expect(unasked).toMatchObject({ imported: 3, skipped: 2, departedAccounts: 2 });
    expect(unasked.message).toContain(
      '. 2 accounts were not added because this server has an account with the same username'
    );
    expect(unasked.skippedUsers?.map((person) => person.username)).toEqual(['PAT', 'Olaf']);
    expect((await accounts()).map((account) => account.username)).not.toContain('PAT');

    const asked = await importBackup(serverId, mixed, { movedServer: true });

    expect(asked).toMatchObject({ imported: 2, skipped: 3, departedAccounts: 0 });
    const plays = await playsOf(serverId);
    expect(plays[0]?.serverUserId).toBe((await accountOf(serverId, PRESENT.id)).id);
    expect(plays[2]?.serverUserId).toBe((await accountOf(serverId, 'jf-olaf')).id);
  });

  it('holds back new plays of a matched person when a later file comes without the word', async () => {
    await importBackup(serverId, BACKUP, { movedServer: true });
    const stored = await accounts();
    const newer = { ...playBy('old-pat', 'PAT', '2024-02-01'), Id: 'rec-newer' };

    const result = await importBackup(serverId, [...BACKUP, newer]);

    expect(result).toMatchObject({ imported: 0, skipped: 5, departedAccounts: 0 });
    expect(result.message).toContain('1 account was not added because this server has');
    expect(result.skippedUsers).toEqual([
      { jellyfinUserId: 'old-pat', username: 'PAT', recordCount: 1 },
    ]);
    expect(await accounts()).toHaveLength(stored.length);
  });

  it('matches people by a username only one account has, and adds the others once', async () => {
    const first = await importBackup(serverId, BACKUP, { movedServer: true });
    const stored = await accounts();
    const plays = await playsOf(serverId);

    expect(first).toMatchObject({ imported: 4, skipped: 0, departedAccounts: 2 });
    expect(first.message).not.toContain('not added');
    const idOf = new Map(stored.map((account) => [account.externalId, account.id]));
    expect([...idOf.keys()]).toEqual([
      'jf-olaf',
      'jf-present',
      'jf-sam',
      'jf-sam-old',
      'old-dana',
      'old-sam',
    ]);
    expect(plays.map((play) => play.serverUserId)).toEqual([
      idOf.get('jf-present'),
      idOf.get('old-sam'),
      idOf.get('jf-olaf'),
      idOf.get('old-dana'),
    ]);

    const again = await importBackup(serverId, BACKUP, { movedServer: true });
    const unasked = await importBackup(serverId, BACKUP);

    expect(again).toMatchObject({ imported: 0, skipped: 4, departedAccounts: 0 });
    expect(unasked).toMatchObject({ imported: 0, skipped: 4, departedAccounts: 0 });
    expect(unasked.message).not.toContain('not added');
    expect((await accounts()).map((account) => account.id)).toEqual(
      stored.map((account) => account.id)
    );
    expect(await playsOf(serverId)).toHaveLength(4);
  });
});

describe('a live play by an account an import added as removed', () => {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await redis.flushdb();
    invalidateServersCache();
    invalidateAutomationsCache();
    initializePoller(
      createCacheService(redis),
      createPubSubService(
        { publish: async () => 1 } as unknown as Redis,
        { on: () => undefined } as unknown as Redis
      )
    );
  });

  afterEach(() => {
    stopPoller();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('is stored under that account', async () => {
    await importBackup(serverId, [MOVIE_PLAY, DEPARTED_PLAY]);
    const departed = await accountOf(serverId, DEPARTED.id);
    const [recorded] = await fakeJellyfinClient().getSessions();
    if (!recorded) throw new Error('the recording is missing a play');
    serverState.playing = [{ ...recorded, user: { ...recorded.user, ...DEPARTED } }];

    await triggerPoll();
    vi.setSystemTime(Date.now() + 31_000);
    await triggerPoll();

    const plays = await playsOf(serverId);
    expect(plays).toHaveLength(3);
    expect(plays[2]).toMatchObject({ serverUserId: departed.id, stoppedAt: null });
    const after = await accountOf(serverId, DEPARTED.id);
    expect(after.id).toBe(departed.id);
    expect(after.lastActivityAt?.getTime()).toBeGreaterThan(departed.lastActivityAt!.getTime());
  });
});

describe('importing a backup again over stored plays', () => {
  async function storePlay(values: Partial<typeof sessions.$inferInsert>) {
    await syncServer(serverId, { syncUsers: true, syncLibraries: false });
    const { id: serverUserId } = await accountOf(serverId, PRESENT.id);
    await db.insert(sessions).values({
      serverId,
      serverUserId,
      sessionKey: String(values.externalSessionId),
      state: 'stopped',
      mediaType: 'movie',
      mediaTitle: 'Arrival',
      startedAt: new Date('2024-03-10T20:00:00Z'),
      stoppedAt: new Date('2024-03-10T21:00:00Z'),
      lastSeenAt: new Date('2024-03-10T21:00:00Z'),
      durationMs: 3_600_000,
      ipAddress: '192.168.1.20',
      ...values,
    });
  }

  it('adds the transcode reasons and the bitrate in kbps, in compressed chunks too', async () => {
    await storePlay({ externalSessionId: 'rec-1' });
    await storePlay({
      externalSessionId: 'rec-3',
      sourceVideoCodec: 'HEVC',
      bitrate: 12_000,
      transcodeInfo: { streamContainer: 'ts' },
    });
    expect((await compressSessionChunks(30)).length).toBeGreaterThan(0);
    const backup = [MOVIE_PLAY, { ...MOVIE_PLAY, Id: 'rec-3' }];

    const result = await importBackup(serverId, backup, { updateStreamDetails: true });
    const again = await importBackup(serverId, backup, { updateStreamDetails: true });

    expect(result).toMatchObject({ imported: 0, updated: 2 });
    expect(again).toMatchObject({ imported: 0, updated: 0, skipped: 2 });
    const plays = new Map((await playsOf(serverId)).map((play) => [play.externalSessionId, play]));
    expect(plays.get('rec-1')).toMatchObject({
      sourceVideoCodec: 'HEVC',
      bitrate: 12_000,
      transcodeInfo: { reasons: ['AudioCodecNotSupported'] },
    });
    expect(plays.get('rec-3')).toMatchObject({
      bitrate: 12_000,
      transcodeInfo: { streamContainer: 'ts', reasons: ['AudioCodecNotSupported'] },
    });
  });

  it("changes no play a stranger's file has the id of", async () => {
    await storePlay({
      externalSessionId: 'rec-2',
      startedAt: new Date('2024-04-02T19:30:00Z'),
      stoppedAt: new Date('2024-04-02T20:30:00Z'),
    });
    const before = await playsOf(serverId);

    const result = await importBackup(serverId, [DEPARTED_PLAY], { updateStreamDetails: true });

    expect(result).toMatchObject({ imported: 0, updated: 0, skipped: 1 });
    expect(await playsOf(serverId)).toEqual(before);
  });

  it('leaves a plugin play an earlier import stored at the wrong time as it is, and adds no second one', async () => {
    const pluginPlay = {
      ...DEPARTED_PLUGIN_PLAY,
      UserId: PRESENT.id,
      PlaybackDuration: String(30 * 3600),
      ActivityDateInserted: '2024-03-10T21:00:00.000Z',
    };
    const wrongStart = new Date('2024-03-09T15:00:00Z');
    await storePlay({ externalSessionId: '77', startedAt: wrongStart, durationMs: 108_000_000 });
    // The same plugin's row 78, read from the plugin by a Playback Reporting import
    await storePlay({ externalSessionId: 'pr-78', startedAt: new Date('2024-03-10T11:00:00Z') });

    const result = await importBackup(serverId, [pluginPlay, { ...pluginPlay, Id: '78' }]);

    expect(result).toMatchObject({ imported: 0, updated: 0, skipped: 2 });
    const plays = await playsOf(serverId);
    expect(plays.map((play) => play.externalSessionId)).toEqual(['77', 'pr-78']);
    expect(plays[0]?.startedAt).toEqual(wrongStart);
  });
});
