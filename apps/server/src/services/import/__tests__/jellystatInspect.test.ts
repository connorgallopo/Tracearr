import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BAC_SERVER_ID, writeBac, type BacActivity } from '../../../test/jellystatBackups.js';
import type { servers } from '../../../db/schema.js';

vi.mock('../userMapping.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../userMapping.js')>()),
  createUserMapping: vi.fn(),
  accountsByUsername: vi.fn(),
  syncImportUsers: vi.fn(),
}));
vi.mock('../../serverIdentity.js', () => ({ ensureServerIdentifier: vi.fn() }));

import { ensureServerIdentifier } from '../../serverIdentity.js';
import { accountsByUsername, createUserMapping, syncImportUsers } from '../userMapping.js';
import { inspectJellystatBackup } from '../jellystatInspect.js';

const CABIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2';

const server = {
  id: '',
  type: 'jellyfin',
  machineIdentifier: BAC_SERVER_ID,
  createdAt: new Date('2025-06-01T00:00:00Z'),
} as typeof servers.$inferSelect;

let folder: string;

async function lookAtV1(plays: Record<string, unknown>[], movedServer = false) {
  const path = join(folder, 'backup.json');
  await writeFile(path, JSON.stringify([{ jf_playback_activity: plays }]));
  return inspectJellystatBackup(path, server, { movedServer });
}

async function lookAtV2(plays: BacActivity[], sourceServerId?: string) {
  const path = writeBac(join(folder, 'backup.bac'), plays, [
    { id: BAC_SERVER_ID, name: 'Home' },
    { id: CABIN_ID, name: 'Cabin' },
  ]);
  const summary = await inspectJellystatBackup(path, server, {
    sourceServerId,
    movedServer: false,
  });
  await rm(path);
  return summary;
}

let nextId = 0;
const play = (UserId: string, UserName: string | null, more: Record<string, unknown> = {}) => ({
  Id: `play-${nextId++}`,
  UserId,
  UserName,
  NowPlayingItemId: 'film-1',
  NowPlayingItemName: 'Film',
  PlaybackDuration: '3600',
  ActivityDateInserted: '2025-02-01T04:00:00.000Z',
  PlayMethod: 'DirectPlay',
  ...more,
});

beforeEach(async () => {
  server.id = randomUUID();
  folder = await mkdtemp(join(tmpdir(), 'jellystat-inspect-'));
  vi.mocked(ensureServerIdentifier).mockImplementation(async (row) => row.machineIdentifier);
  vi.mocked(syncImportUsers).mockResolvedValue(new Set(['ann']));
  vi.mocked(createUserMapping).mockResolvedValue(new Map([['ann', 'account-ann']]));
  vi.mocked(accountsByUsername).mockResolvedValue(new Map([['ann', 'account-ann']]));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('the sync of the server users before a look', () => {
  const look = () => lookAtV1([play('ann', 'Ann'), play('new', 'Nat')]);

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is good for five minutes, with everybody it listed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(syncImportUsers)
      .mockClear()
      .mockResolvedValue(new Set(['ann', 'new']));

    for (const minutes of [0, 4]) {
      vi.setSystemTime(Date.UTC(2026, 0, 1, 12, minutes));
      expect(await look()).toMatchObject({ departedPeople: 0 });
    }
    expect(syncImportUsers).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 5));
    await look();
    expect(syncImportUsers).toHaveBeenCalledTimes(2);
  });

  it('is tried again when it failed, and is not taken from another server', async () => {
    vi.mocked(syncImportUsers).mockClear().mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await look();
    await look();
    server.id = randomUUID();
    await look();

    expect(syncImportUsers).toHaveBeenCalledTimes(3);
  });
});

describe('a version 1 backup', () => {
  it('tells plays, dates, plugin plays and people who left', async () => {
    const summary = await lookAtV1([
      play('ann', 'Ann'),
      play('ann', 'Ann', { imported: true, ActivityDateInserted: '2024-05-01T20:00:00Z' }),
      play('gone', 'Old Gail'),
      play('gone', null),
      play('ann', 'Ann', { ActivityDateInserted: '2025-07-01T10:00:00Z' }),
      play('gone', 'Gail', { ActivityDateInserted: '2025-07-02T10:00:00Z' }),
      play('late', 'Lee', { ActivityDateInserted: '2025-07-02T10:00:00Z' }),
      play('ann', 'Ann', { ActivityDateInserted: 'no date' }),
      { Id: 'malformed' },
    ]);

    expect(summary).toEqual({
      kind: 'jellystat1',
      plays: 7,
      sourceServerId: null,
      firstPlayAt: '2024-05-01T20:00:00.000Z',
      lastPlayAt: '2025-07-02T09:00:00.000Z',
      servers: [],
      departedPeople: 1,
      departedPlays: 2,
      pluginPlays: 1,
      playsAfterServerAdded: 3,
      fromAnotherServer: false,
      sameNamePeople: 0,
    });
  });

  it('adds nobody from a file in which nobody is known, until it is this server moved', async () => {
    const plays = [play('old-ann', 'ANN'), play('gone', 'Gail')];

    expect(await lookAtV1(plays)).toMatchObject({
      fromAnotherServer: true,
      departedPeople: 0,
      departedPlays: 0,
      sameNamePeople: 1,
    });
    expect(await lookAtV1(plays, true)).toMatchObject({
      fromAnotherServer: true,
      departedPeople: 1,
      departedPlays: 1,
      sameNamePeople: 1,
    });
  });

  it('finds a person whose id the file writes with dashes and capitals', async () => {
    vi.mocked(createUserMapping).mockResolvedValue(
      new Map([['0123456789abcdef0123456789abcdef', 'account-ann']])
    );

    expect(await lookAtV1([play('01234567-89AB-CDEF-0123-456789ABCDEF', 'Zoe')])).toMatchObject({
      fromAnotherServer: false,
      departedPeople: 0,
    });
  });

  it('takes nobody the server lists for departed, stored or not', async () => {
    vi.mocked(syncImportUsers).mockResolvedValueOnce(new Set(['new']));

    expect(await lookAtV1([play('new', 'Nat')])).toMatchObject({
      fromAnotherServer: false,
      departedPeople: 0,
    });
  });

  it('works from the known accounts when the server is down', async () => {
    vi.mocked(syncImportUsers).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    expect(await lookAtV1([play('ann', 'Ann'), play('gone', 'Gail')])).toMatchObject({
      fromAnotherServer: false,
      departedPeople: 1,
    });
  });
});

describe('a version 2 backup', () => {
  it('takes the server that has the picked server’s own id', async () => {
    const summary = await lookAtV2([
      { Id: 'a', UserId: 'ann' },
      { Id: 'b', UserId: 'gone', UserName: 'Gail', DateCreated: '2025-01-01 10:00:00' },
      { Id: 'c', UserId: 'cat', UserName: 'Cat', ServerId: CABIN_ID },
    ]);

    expect(summary).toMatchObject({
      kind: 'jellystat2',
      plays: 2,
      sourceServerId: BAC_SERVER_ID,
      firstPlayAt: '2025-01-01T08:30:00.000Z',
      servers: [
        { id: CABIN_ID, name: 'Cabin', plays: 1, samePicked: false },
        { id: BAC_SERVER_ID, name: 'Home', plays: 2, samePicked: true },
      ],
      departedPeople: 1,
      departedPlays: 1,
      fromAnotherServer: false,
    });
  });

  it.each([undefined, 'not-in-the-file'])(
    'lists the servers and nothing else when none is meant (asked for %s)',
    async (sourceServerId) => {
      vi.mocked(ensureServerIdentifier).mockResolvedValue('another-id');

      expect(await lookAtV2([{ Id: 'a', ServerId: CABIN_ID }], sourceServerId)).toMatchObject({
        sourceServerId: null,
        plays: 0,
        firstPlayAt: null,
        fromAnotherServer: false,
        servers: [
          { name: 'Cabin', plays: 1, samePicked: false },
          { name: 'Home', plays: 0, samePicked: false },
        ],
      });
    }
  );

  it('goes by the people in the file when the id of the server cannot be read', async () => {
    vi.mocked(ensureServerIdentifier).mockResolvedValue(null);

    expect(await lookAtV2([{ Id: 'a', UserId: 'ann' }], BAC_SERVER_ID)).toMatchObject({
      sourceServerId: BAC_SERVER_ID,
      fromAnotherServer: false,
    });
    expect(await lookAtV2([{ Id: 'a', UserId: 'old-ann' }], BAC_SERVER_ID)).toMatchObject({
      fromAnotherServer: true,
    });
  });

  it('counts no play of a person who left that runs past the runtime in the file', async () => {
    const gone = { UserId: 'gone', UserName: 'Gail', RuntimeTicks: 36_000_000_000 };

    expect(
      await lookAtV2([
        { Id: 'a', Duration: 3600, ...gone },
        { Id: 'b', Duration: 7200, ...gone },
      ])
    ).toMatchObject({ plays: 2, departedPeople: 1, departedPlays: 1 });
  });

  it('takes choosing another server as the answer that this one was moved', async () => {
    const summary = await lookAtV2(
      [
        { Id: 'a', UserId: 'old-ann', ServerId: CABIN_ID },
        { Id: 'b', UserId: 'gone', UserName: 'Gail', ServerId: CABIN_ID },
      ],
      CABIN_ID
    );

    expect(summary).toMatchObject({
      sourceServerId: CABIN_ID,
      fromAnotherServer: true,
      departedPeople: 1,
      sameNamePeople: 1,
    });
  });
});
