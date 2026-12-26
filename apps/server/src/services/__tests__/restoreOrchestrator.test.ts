import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../../db/client.js', () => ({
  closeDatabase: vi.fn().mockResolvedValue(undefined),
  recreatePool: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../db/connection.js', () => ({ setBackgroundWorkers: vi.fn() }));
vi.mock('../databaseDump.js', () => ({ startJobsUnlessDumping: vi.fn() }));

vi.mock('../../db/migrationRunner.js', () => ({
  runMigrationsGuarded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/auth.js', () => ({
  closeAuth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../backup.js', () => ({
  checkDumpCompatibility: vi.fn().mockResolvedValue(undefined),
  extractDump: vi
    .fn()
    .mockResolvedValue({ dumpPath: '/tmp/dump/database.dump', tempDir: '/tmp/dump' }),
  purgeRedisKeys: vi.fn().mockResolvedValue(0),
  removeLeftoverFolders: vi.fn().mockResolvedValue(undefined),
  removeTempDir: vi.fn().mockResolvedValue(undefined),
  cleanupTailscaleState: vi.fn(),
}));

vi.mock('../restoreDatabase.js', () => ({
  anythingToSettle: vi.fn(),
  catchUpAggregates: vi.fn(),
  databaseRestarted: vi.fn().mockResolvedValue(false),
  finishRestore: vi.fn(),
  loadBeside: vi.fn(),
  markRestore: vi.fn().mockResolvedValue(undefined),
  recordRestore: vi.fn(),
  settleRestore: vi.fn(),
  swapBack: vi.fn(),
  swapIn: vi.fn(),
}));

vi.mock('../../serverState.js', () => ({
  isRestoring: vi.fn().mockReturnValue(false),
  getRestoreProgress: vi.fn(),
  setRestoring: vi.fn(),
  setRestoreProgress: vi.fn(),
  setServerMode: vi.fn(),
}));

vi.mock('../settings.js', () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
  resetSettingsCache: vi.fn(),
}));

vi.mock('../../plugins/auth.js', () => ({
  loadJwtRevokeSettings: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../db/timescale.js', () => ({
  LibraryHistoryBusyError: class extends Error {
    override message = 'Library history is being refreshed elsewhere; try again later';
  },
  initTimescaleDB: vi.fn().mockResolvedValue({
    actions: [],
    status: { sessionsIsHypertable: true, continuousAggregates: ['daily_bandwidth_by_user'] },
  }),
}));

import type { BackupMetadata } from '@tracearr/shared';
import { recreatePool } from '../../db/client.js';
import { startJobsUnlessDumping } from '../databaseDump.js';
import { LibraryHistoryBusyError } from '../../db/timescale.js';
import { runMigrationsGuarded } from '../../db/migrationRunner.js';
import { closeAuth } from '../../lib/auth.js';
import { extractDump, purgeRedisKeys, removeLeftoverFolders } from '../backup.js';
import {
  anythingToSettle,
  catchUpAggregates,
  databaseRestarted,
  finishRestore,
  loadBeside,
  markRestore,
  settleRestore,
  swapBack,
  swapIn,
} from '../restoreDatabase.js';
import {
  getRestoreProgress,
  isRestoring,
  setRestoreProgress,
  setRestoring,
  setServerMode,
} from '../../serverState.js';
import { getSetting, setSetting } from '../settings.js';
import {
  confirmRestore,
  handleFailedStart,
  orchestrateRestore,
  resumeRestore,
} from '../restoreOrchestrator.js';

const ID = 'restore-1';
const metadata = {
  createdAt: '2026-07-11T00:00:00.000Z',
  app: { version: 'v3.4.0' },
  database: { timescaleVersion: '2.29.1' },
} as BackupMetadata;

function fakeApp(): FastifyInstance {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as FastifyInstance;
}

const { log } = fakeApp();
const restore = () =>
  orchestrateRestore('/data/backup/tracearr-backup-20260711.zip', fakeApp(), metadata, '2.29.1');
const lockTimeout = Object.assign(new Error('canceled by lock timeout'), { code: '55P03' });
const shownLast = () => vi.mocked(setRestoreProgress).mock.lastCall?.[0];

beforeEach(async () => {
  vi.mocked(getRestoreProgress).mockReturnValue({} as never);
  vi.mocked(isRestoring).mockReturnValue(false);
  vi.mocked(settleRestore).mockResolvedValue({ state: 'none' });
  vi.mocked(loadBeside).mockResolvedValue({ id: ID, plays: 100, aggregatesBehind: null });
  vi.mocked(swapIn).mockResolvedValue(ID);
  vi.mocked(finishRestore).mockResolvedValue({ keptDatabase: null });
  // Forgets the restore of the test before
  vi.mocked(anythingToSettle).mockResolvedValue('nothing');
  await resumeRestore(log);
  vi.mocked(anythingToSettle).mockResolvedValue('restore');
  vi.clearAllMocks();
});

describe('orchestrateRestore', () => {
  function expectReinitializedOnce(): void {
    expect(recreatePool).toHaveBeenCalledTimes(1);
    expect(closeAuth).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setRestoring).mock.calls.at(-1)).toEqual([false]);
  }

  it('reinitializes the pool and the auth singleton after a successful restore', async () => {
    await restore();

    expectReinitializedOnce();
    const poolOrder = vi.mocked(recreatePool).mock.invocationCallOrder[0]!;
    const authOrder = vi.mocked(closeAuth).mock.invocationCallOrder[0]!;
    expect(poolOrder).toBeLessThan(authOrder);
    expect(shownLast()).toMatchObject({ phase: 'restarting' });
  });

  it('reinitializes the pool and auth singleton when the backup does not load', async () => {
    vi.mocked(loadBeside).mockRejectedValueOnce(new Error('pg_restore failed (exit code 1)'));

    await restore();

    expectReinitializedOnce();
    expect(swapBack).not.toHaveBeenCalled();
    expect(shownLast()).toMatchObject({ phase: 'failed', dataUnchanged: true });
  });

  it.each([
    ['before the swap, which leaves the data as it was', loadBeside, true],
    ['in the swap, which may have gone through', swapIn, false],
  ])(
    'knows whether the data is unchanged when cleaning up fails too, %s',
    async (_, step, unchanged) => {
      vi.mocked(step as typeof swapIn).mockRejectedValueOnce(new Error('Connection terminated'));
      vi.mocked(settleRestore).mockRejectedValueOnce(new Error('connection refused'));

      await restore();

      expectReinitializedOnce();
      expect(shownLast()).toMatchObject({ phase: 'failed' });
      expect(shownLast()?.dataUnchanged ?? false).toBe(unchanged);
    }
  );

  it('leaves the pool alone when it fails before services are shut down', async () => {
    vi.mocked(extractDump).mockRejectedValueOnce(new Error('disk full'));

    await restore();

    expect(setServerMode).not.toHaveBeenCalled();
    expect(recreatePool).not.toHaveBeenCalled();
    expect(shownLast()).toMatchObject({ phase: 'failed', dataUnchanged: true });
    expect(vi.mocked(setRestoring).mock.calls.at(-1)).toEqual([false]);
  });
});

describe('a restore that failed while the database was down', () => {
  const earlier = { at: '2026-07-01T00:00:00.000Z', outcome: 'restored', reason: null };
  const written = () =>
    vi
      .mocked(setSetting)
      .mock.calls.filter(([key]) => key === 'lastRestore')
      .map(([, value]) => value);

  beforeEach(() => void vi.mocked(getSetting).mockResolvedValue(earlier as never));
  afterEach(() => void vi.mocked(getSetting).mockResolvedValue(null as never));

  it('gets its reason once a start has finished, and only once', async () => {
    vi.mocked(loadBeside).mockRejectedValueOnce(new Error('No space left on device'));
    vi.mocked(settleRestore).mockRejectedValueOnce(new Error('in recovery mode'));
    await restore();
    const [record] = written();
    vi.mocked(setSetting).mockClear();

    await resumeRestore(log);
    await confirmRestore(log);
    await confirmRestore(log);

    expect(written()).toEqual([{ ...(record as object), reason: 'No space left on device' }]);
  });

  it('never puts its reason on the record of an earlier restore', async () => {
    vi.mocked(setSetting).mockRejectedValueOnce(new Error('Connection terminated'));

    await restore();

    expect(written().at(-1)).toMatchObject({
      backupCreatedAt: metadata.createdAt,
      outcome: 'failed',
      reason: 'Connection terminated',
    });
    expect(written().at(-1)).not.toMatchObject({ at: earlier.at });
  });
});

describe('purging Redis', () => {
  const refused = Object.assign(new Error("ERR unknown command 'FLUSHDB'"), { name: 'ReplyError' });

  it('goes on when Redis refuses it, which a next try would not change', async () => {
    vi.mocked(purgeRedisKeys).mockRejectedValueOnce(refused);
    await restore();
    expect(runMigrationsGuarded).toHaveBeenCalled();
    expect(swapBack).not.toHaveBeenCalled();
  });

  it.each([
    new Error('Redis is already connecting/connected'),
    Object.assign(new Error('LOADING Redis is loading the dataset in memory'), {
      name: 'ReplyError',
    }),
  ])('waits for the next start when Redis is not there: %s', async (away) => {
    vi.mocked(purgeRedisKeys).mockRejectedValueOnce(away);
    await restore();
    expect(runMigrationsGuarded).not.toHaveBeenCalled();
    expect(swapBack).not.toHaveBeenCalled();
    expect(shownLast()).toMatchObject({ phase: 'restarting' });
  });
});

describe('restored data given up while the database takes no notes', () => {
  const diskFull = Object.assign(new Error('No space left on device'), { code: '53100' });

  it('is not started on again once the database answers', async () => {
    vi.mocked(settleRestore).mockResolvedValue({ state: 'swapped', id: ID, starts: 1 });
    vi.mocked(runMigrationsGuarded).mockRejectedValueOnce(diskFull);
    await expect(resumeRestore(log)).rejects.toBe(diskFull);
    vi.mocked(markRestore).mockRejectedValueOnce(diskFull);
    vi.mocked(swapBack).mockRejectedValueOnce(diskFull);
    await handleFailedStart(log, diskFull);
    vi.mocked(runMigrationsGuarded).mockClear();

    await resumeRestore(log);

    expect(runMigrationsGuarded).not.toHaveBeenCalled();
    expect(swapBack).toHaveBeenCalledTimes(2);
    expect(swapBack).toHaveBeenLastCalledWith(ID, 'No space left on device');
    expect(shownLast()).toMatchObject({ phase: 'failed', dataUnchanged: true });
  });
});

describe('the reason after five tries', () => {
  const socketError = Object.assign(new Error('read ECONNRESET'), { syscall: 'read' });
  const startFailsAt = async (starts: number, err: Error) => {
    vi.mocked(settleRestore).mockResolvedValueOnce({
      state: 'swapped',
      id: ID,
      starts: starts - 1,
    });
    await resumeRestore(log);
    await handleFailedStart(log, err);
  };
  const givenReason = () => vi.mocked(swapBack).mock.lastCall?.[1];

  it.each([
    ['restarted', () => vi.mocked(databaseRestarted).mockResolvedValueOnce(true)],
    ['is still away', () => vi.mocked(databaseRestarted).mockRejectedValueOnce(socketError)],
  ])('says that the database stopped when it %s', async (_, arrange) => {
    arrange();
    await startFailsAt(5, socketError);
    expect(givenReason()).toMatch(/in 5 tries.*The database stopped or restarted/);
  });

  it('names the failure itself when the database was there all along', async () => {
    await startFailsAt(5, socketError);
    expect(givenReason()).toMatch(/in 5 tries.*read ECONNRESET/);
  });

  it('remembers it when nothing could be noted on the database', async () => {
    vi.mocked(databaseRestarted).mockRejectedValueOnce(socketError);
    vi.mocked(markRestore).mockResolvedValueOnce(undefined).mockRejectedValueOnce(socketError);
    await startFailsAt(4, socketError);

    vi.mocked(settleRestore).mockResolvedValueOnce({ state: 'swapped', id: ID, starts: 5 });
    await resumeRestore(log);
    expect(givenReason()).toMatch(/The database stopped or restarted/);
  });
});

describe('a backup that lists more plays than it holds', () => {
  it.each([
    [120_000, 115_680, { plays: 115_680, listed: 120_000 }],
    [300, 270, { plays: 270, listed: 300 }],
    [120_000, 119_800, undefined],
    [300, 295, undefined],
    [300, 300, undefined],
  ])('is noted when the shortfall is clear: %i listed, %i held', async (listed, plays, noted) => {
    vi.mocked(loadBeside).mockResolvedValue({ id: ID, plays, aggregatesBehind: null });

    await orchestrateRestore(
      '/data/backup/tracearr-backup-20260711.zip',
      fakeApp(),
      { ...metadata, counts: { sessions: listed } } as BackupMetadata,
      '2.29.1'
    );

    expect(vi.mocked(swapIn).mock.lastCall?.[0]?.incomplete).toEqual(noted);
  });
});

describe('a start on restored data', () => {
  const swapped = (starts: number) =>
    vi.mocked(settleRestore).mockResolvedValue({ state: 'swapped', id: ID, starts });

  it('does not migrate or clear Redis a second time in the same process', async () => {
    await restore();
    swapped(1);

    await resumeRestore(log);

    expect(purgeRedisKeys).toHaveBeenCalledTimes(1);
    expect(runMigrationsGuarded).toHaveBeenCalledTimes(1);
    expect(markRestore).not.toHaveBeenCalled();
  });

  it('is counted before it begins when a new process picks the restore up', async () => {
    swapped(2);

    await resumeRestore(log);

    expect(markRestore).toHaveBeenCalledWith(ID, { starts: 3 });
    const counted = vi.mocked(markRestore).mock.invocationCallOrder[0]!;
    expect(counted).toBeLessThan(vi.mocked(purgeRedisKeys).mock.invocationCallOrder[0]!);
  });

  it('is not tried a sixth time after five processes stopped in one', async () => {
    swapped(5);

    await resumeRestore(log);

    expect(swapBack).toHaveBeenCalledWith(ID, expect.any(String));
    expect(runMigrationsGuarded).not.toHaveBeenCalled();
  });

  it('does not go on when the tries are used up and going back fails', async () => {
    swapped(5);
    vi.mocked(swapBack).mockRejectedValueOnce(new Error('connection refused'));

    await expect(resumeRestore(log)).rejects.toThrow('is still live');
    await confirmRestore(log);

    expect(finishRestore).not.toHaveBeenCalled();
  });

  it('is tried again, a little later each time, when the failure may pass', async () => {
    swapped(2);
    await resumeRestore(log);

    expect(await handleFailedStart(log, lockTimeout)).toBe(30_000);

    expect(swapBack).not.toHaveBeenCalled();
    expect(markRestore).toHaveBeenLastCalledWith(ID, { reason: 'canceled by lock timeout' });
    expect(shownLast()).toMatchObject({ phase: 'restarting' });
  });

  it('waits for a Redis that is away, which still holds what belongs to the old data', async () => {
    swapped(1);
    const away = new Error('Connection is closed.');
    vi.mocked(purgeRedisKeys).mockRejectedValueOnce(away);

    await expect(resumeRestore(log)).rejects.toBe(away);

    expect(await handleFailedStart(log, away)).toBe(20_000);
    expect(swapBack).not.toHaveBeenCalled();
    // Without a new pool no later start could reach the database
    expect(recreatePool).toHaveBeenCalledTimes(1);
  });

  it('never goes back once one has finished', async () => {
    await restore();
    vi.mocked(finishRestore).mockRejectedValueOnce(new Error('connection refused'));
    await confirmRestore(log);

    expect(await handleFailedStart(log, new TypeError('damaged row'))).toBeNull();

    expect(swapBack).not.toHaveBeenCalled();
  });
});

describe('a start without a leftover restore', () => {
  it('has no part in a failure', async () => {
    vi.mocked(anythingToSettle).mockResolvedValueOnce('nothing');
    await resumeRestore(log);

    expect(await handleFailedStart(log, lockTimeout)).toBeNull();
    expect(settleRestore).not.toHaveBeenCalled();
  });

  it('does not wait for a backup folder that never answers', async () => {
    vi.mocked(anythingToSettle).mockResolvedValueOnce('nothing');
    vi.mocked(removeLeftoverFolders).mockReturnValueOnce(new Promise(() => undefined));

    const started = resumeRestore(log).then(() => 'started');
    const waited = new Promise((done) => setTimeout(done, 200, 'still waiting'));

    expect(await Promise.race([started, waited])).toBe('started');
  });

  it('goes on when a leftover restore cannot be looked for', async () => {
    vi.mocked(anythingToSettle).mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: '42501' })
    );

    await expect(resumeRestore(log)).resolves.toBeUndefined();
    expect(settleRestore).not.toHaveBeenCalled();
  });
});

describe('confirmRestore', () => {
  it('starts the jobs only once the aggregates are caught up, which it does not wait for', async () => {
    let caughtUp = (): void => undefined;
    vi.mocked(catchUpAggregates).mockReturnValueOnce(new Promise((done) => (caughtUp = done)));
    await restore();

    await confirmRestore(log);
    expect(finishRestore).toHaveBeenCalledTimes(1);
    expect(startJobsUnlessDumping).not.toHaveBeenCalled();

    caughtUp();
    await vi.waitFor(() => expect(startJobsUnlessDumping).toHaveBeenCalled());
  });

  it('starts the jobs after an ordinary start too, since a restore that was cut off leaves them off', async () => {
    vi.mocked(anythingToSettle).mockResolvedValueOnce('nothing');
    await resumeRestore(log);
    expect(startJobsUnlessDumping).not.toHaveBeenCalled();

    await confirmRestore(log);

    await vi.waitFor(() => expect(startJobsUnlessDumping).toHaveBeenCalled());
  });

  it('runs the jobs after five tries to catch up, and goes on trying once an hour', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(catchUpAggregates).mockRejectedValue(new Error('overlaps another refresh'));

      await confirmRestore(log);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(catchUpAggregates).toHaveBeenCalledTimes(4);
      expect(startJobsUnlessDumping).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(catchUpAggregates).toHaveBeenCalledTimes(5);
      expect(startJobsUnlessDumping).toHaveBeenCalled();

      vi.mocked(catchUpAggregates).mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(catchUpAggregates).toHaveBeenCalledTimes(6);
    } finally {
      vi.mocked(catchUpAggregates).mockReset();
      vi.useRealTimers();
    }
  });

  it('says in one line that someone else works on the library days, and tries again a minute later', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(catchUpAggregates).mockRejectedValueOnce(new LibraryHistoryBusyError());

      await expect(confirmRestore(log)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/refreshed elsewhere.*a minute/));
      expect(log.error).not.toHaveBeenCalled();
      expect(startJobsUnlessDumping).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(catchUpAggregates).toHaveBeenCalledTimes(2);
      expect(startJobsUnlessDumping).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the catch-up when the next restore stops the services, and begins again after it', async () => {
    const signals: AbortSignal[] = [];
    vi.mocked(catchUpAggregates).mockImplementation((signal) => {
      signals.push(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Refresh cancelled')));
      });
    });
    try {
      await confirmRestore(log);
      await restore();
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
      expect(startJobsUnlessDumping).not.toHaveBeenCalled();

      await confirmRestore(log);
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      vi.mocked(catchUpAggregates).mockResolvedValue(undefined);
      await restore();
      await confirmRestore(log);
      await vi.waitFor(() => expect(startJobsUnlessDumping).toHaveBeenCalled());
    } finally {
      vi.mocked(catchUpAggregates).mockReset();
    }
  });

  it('does nothing while another restore runs', async () => {
    await restore();
    vi.mocked(isRestoring).mockReturnValue(true);

    await confirmRestore(log);

    expect(finishRestore).not.toHaveBeenCalled();
  });

  it('gives up its retry when the next restore starts', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(settleRestore).mockResolvedValueOnce({ state: 'swapped', id: ID, starts: 1 });
      await resumeRestore(log);
      vi.mocked(finishRestore).mockRejectedValueOnce(new Error('connection refused'));
      await confirmRestore(log);

      const next = restore();
      await vi.advanceTimersByTimeAsync(61_000);
      await next;

      expect(finishRestore).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
