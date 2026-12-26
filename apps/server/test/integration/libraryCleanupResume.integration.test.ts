/**
 * The cleanup of raw library snapshots is switched off while a history fill works from them. One
 * that dies leaves it off, so it has to come back by itself, but never while something still needs
 * the raw rows: a fill refreshes days that expired long ago, and dropping their raw rows first
 * empties those days in library_stats_daily, for a deleted library for good.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryCleanupResume
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createTestLibraryItem, createTestServer } from '@tracearr/test-utils/factories';
import { ADVISORY_LOCKS } from '../../src/db/advisoryLocks.js';
import { createRawPgClient, db } from '../../src/db/client.js';
import { refreshLibraryAggregates, safeFullRefreshAllAggregates } from '../../src/db/timescale.js';
import { restoreExpiredSnapshots } from '../../src/db/librarySnapshots.js';
import { scheduleLibrarySnapshotRetention } from '../../src/db/librarySnapshotChunks.js';
import {
  enqueueLibraryHistoryTrimIfNeeded,
  enqueueMaintenanceJob,
  getMaintenanceJobStatus,
  initMaintenanceQueue,
  obliterateMaintenanceQueue,
  processBackfillLibrarySnapshotsJob,
  processRebuildTimescaleViewsJob,
  processTrimPreFloorLibraryHistoryJob,
  shutdownMaintenanceQueue,
  startMaintenanceWorker,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import { shutdownAllJobs } from '../../src/jobs/jobSafety.js';
import { setSetting } from '../../src/services/settings.js';
import {
  RECORDED_DAYS,
  rawSnapshotsPastRetention,
  recordedDays,
  recordedHistory,
  runCleanupIfOn,
  utcDay,
} from './libraryHistoryTestHelpers.js';
import {
  holdTimescaleJobs,
  retentionScheduled,
  setRetentionScheduled,
  skipBatchPauses,
  stubJob,
} from './libraryTrimTestHelpers.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6380';
const dialect = new PgDialect();

const fill = (overrides?: Parameters<typeof stubJob>[1]) =>
  processBackfillLibrarySnapshotsJob(stubJob('backfill_library_snapshots', overrides));

/** Everything the app does to switch the cleanup back on, and the cleanup itself if it did */
async function tryToClean(): Promise<void> {
  await enqueueLibraryHistoryTrimIfNeeded();
  await processTrimPreFloorLibraryHistoryJob(stubJob('trim_pre_floor_library_history'));
  await runCleanupIfOn();
}

/** Runs `then` right before the first statement that matches, as another session would */
function rightBefore(statement: RegExp, then: () => Promise<void>): () => boolean {
  const execute = db.execute.bind(db);
  let ran = false;
  vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
    if (!ran && statement.test(dialect.sqlToQuery(query).sql)) {
      ran = true;
      await then();
    }
    return execute(query);
  }) as unknown as typeof db.execute);
  return () => ran;
}

holdTimescaleJobs();

beforeEach(async () => {
  await setSetting('libraryHistoryFlooredAt', new Date().toISOString());
  await setRetentionScheduled(true);
  initMaintenanceQueue(REDIS_URL);
  // A job of the last test can have queued another as it completed
  await obliterateMaintenanceQueue();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownMaintenanceQueue();
});

describe('switching the cleanup of raw snapshots back on', { timeout: 120_000 }, () => {
  it('happens at the next check when a fill left it off', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    await setRetentionScheduled(false);

    expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(true);
    startMaintenanceWorker();

    await vi.waitFor(async () => expect(await retentionScheduled()).toBe(true), 15_000);
    expect(await recordedDays(server)).toEqual(before);
    await vi.waitFor(async () => expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(false));
  });

  it('waits while a maintenance job is pending', async () => {
    await setRetentionScheduled(false);
    await enqueueMaintenanceJob('backfill_library_snapshots', 'system');

    expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(false);
    expect(await retentionScheduled()).toBe(false);
  });

  it.each([
    ['while a fill is only queued', undefined, undefined],
    ['before a fill has worked out what to refresh', /SELECT MIN\(snapshot_time\)::date/, false],
    ['as the refresh of a fill starts', /CALL refresh_continuous_aggregate/, false],
    ['once a fill that stepped aside has its raw rows back', /CALL refresh_cont/, true],
  ])('costs no recorded day %s', async (_name, statement, resumed) => {
    const server = await recordedHistory();
    const before = await recordedDays(server);
    skipBatchPauses();
    let tried = () => true;
    if (statement) tried = rightBefore(statement, tryToClean);
    else await tryToClean();
    const day = utcDay(RECORDED_DAYS).toISOString().slice(0, 10);

    const result = await fill(
      resumed
        ? {
            backfillResume: {
              processed: 1,
              created: 1,
              cleanedUp: 0,
              errors: 0,
              earliest: day,
              refreshFrom: day,
              startedAt: Date.now(),
            },
          }
        : undefined
    );

    expect(tried()).toBe(true);
    expect(result.success).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
    expect(await rawSnapshotsPastRetention()).toBe(0);
  });

  it('costs no recorded day between two fills', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    skipBatchPauses();

    await fill();
    await tryToClean();
    await fill();
    await runCleanupIfOn();

    expect(await recordedDays(server)).toEqual(before);
  });

  it('costs no recorded day when startup refreshes the views beside a fill', async () => {
    const server = await recordedHistory(280);
    const before = await recordedDays(server);
    const added = await createTestServer({ type: 'jellyfin' });
    await createTestLibraryItem({ serverId: added.id, fileSize: 7, createdAt: utcDay(270) });
    skipBatchPauses();
    const ran = rightBefore(/CALL refresh_cont/, () => safeFullRefreshAllAggregates());

    await processBackfillLibrarySnapshotsJob(stubJob('backfill_library_snapshots'));

    expect(ran()).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
    expect(await recordedDays(added.id)).toHaveLength(270);
  });

  it('is not done by a refresh that ends while a fill is under way', async () => {
    await recordedHistory(150);
    const added = await createTestServer({ type: 'jellyfin' });
    await createTestLibraryItem({ serverId: added.id, fileSize: 7, createdAt: utcDay(140) });
    let filled: Promise<unknown> | undefined;
    let stretches = 0;
    // The cleanup was on when this one began, before the fill switched it off. By then it has done
    // the expired days, so what the fill adds to those is in raw rows alone
    const failed = await refreshLibraryAggregates(new Date(0), new Date(), {
      delayBetweenBatches: 0,
      onStretch: async () => {
        if (++stretches < 2) return;
        filled ??= fill();
        await vi.waitFor(async () => {
          const { rows } = await db.execute(sql`
            SELECT 1 FROM library_snapshots WHERE server_id = ${added.id}::uuid LIMIT 1
          `);
          expect(rows).toHaveLength(1);
        }, 20_000);
      },
    });
    await runCleanupIfOn();
    await filled;

    expect(failed).toEqual([]);
    expect(await recordedDays(added.id)).toHaveLength(140);
    expect(await retentionScheduled()).toBe(true);
  });

  // 3.4.0 wrote an estimate for every day of every library, recorded or not, and only then refreshed
  it.each([
    ['the next fill', () => fill()],
    ['the next check', tryToClean],
    [
      'a rebuild',
      () =>
        processRebuildTimescaleViewsJob(stubJob('rebuild_timescale_views')).then(() => undefined),
    ],
  ])(
    'comes back after an update in the middle of a fill of 3.4.0, with %s',
    async (_name, next) => {
      const server = await recordedHistory(280);
      const before = await recordedDays(server);
      const added = await createTestServer({ type: 'jellyfin' });
      await createTestLibraryItem({ serverId: added.id, fileSize: 7, createdAt: utcDay(270) });
      skipBatchPauses();
      await setRetentionScheduled(false);
      await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      SELECT server_id::uuid, library_id, ${utcDay(0).toISOString()}::timestamptz - d * INTERVAL '1 day'
        + INTERVAL '23 hours 59 minutes 59 seconds', 1, 7
      FROM generate_series(91, 280) d, library_items
      WHERE rating_key NOT LIKE 'item-0' AND created_at <= ${utcDay(0).toISOString()}::timestamptz - d * INTERVAL '1 day'
    `);

      await next();

      expect(await recordedDays(server)).toEqual(before);
      await tryToClean();
      expect(await retentionScheduled()).toBe(true);
      expect(await rawSnapshotsPastRetention()).toBe(0);
      expect(await recordedDays(server)).toEqual(before);
      const estimated = (await recordedDays(added.id)).filter(
        (row) => new Date(String(row.day)) < utcDay(90)
      );
      expect(estimated).toHaveLength(180);
    }
  );

  describe('after a fill that died', () => {
    /** Days it wrote for a library added since and never refreshed, so only raw rows have them */
    const addedDays = (serverId: string) =>
      db.execute(sql`
        INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
        SELECT ${serverId}::uuid, 'added', ${utcDay(0).toISOString()}::timestamptz - d * INTERVAL '1 day', 7, 7
        FROM generate_series(1, 140) d
      `);

    const runJob = async (type: MaintenanceJobData['type']) => {
      startMaintenanceWorker();
      const id = await enqueueMaintenanceJob(type, 'system');
      await vi.waitFor(
        async () => expect((await getMaintenanceJobStatus(id))?.state).toBe('completed'),
        { timeout: 90_000, interval: 250 }
      );
    };

    it.each([
      ['the next check', tryToClean],
      ['cleanup_old_chunks', () => runJob('cleanup_old_chunks')],
    ])('%s saves the days only raw snapshots have before it drops them', async (_name, clean) => {
      const server = await recordedHistory(150);
      const before = await recordedDays(server);
      skipBatchPauses();
      await setRetentionScheduled(false);
      await restoreExpiredSnapshots(utcDay(150), async () => undefined);
      await addedDays(server);

      await clean();

      expect(await rawSnapshotsPastRetention()).toBe(0);
      const after = await recordedDays(server);
      expect(after.filter((row) => row.library_id !== 'added')).toEqual(before);
      expect(after.filter((row) => row.library_id === 'added')).toHaveLength(140);
    });

    it('full_aggregate_rebuild leaves alone the days it had not written back yet', async () => {
      const server = await recordedHistory(280);
      const before = await recordedDays(server);
      skipBatchPauses();
      const died = restoreExpiredSnapshots(utcDay(280), () => Promise.reject(new Error('killed')));
      await expect(died).rejects.toThrow('killed');

      await runJob('full_aggregate_rebuild');

      expect(await recordedDays(server)).toEqual(before);
    });
  });

  // As when it wrote back from the oldest item of a server that is deleted again before it retries
  it.each([
    ['a fill that died after its first stretch', 280, 190],
    ['a trim that was interrupted', 200, 150],
  ])('costs no recorded day when a fill meets raw rows left by %s', async (_name, from, to) => {
    const server = await recordedHistory(280);
    await db.execute(sql`DELETE FROM library_items WHERE rating_key = 'item-280'`);
    await createTestLibraryItem({
      serverId: server,
      libraryId: 'kept',
      fileSize: 7,
      createdAt: utcDay(120),
    });
    const before = await recordedDays(server);
    skipBatchPauses();
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size,
        movie_count, count_4k, count_8k, music_count, count_high_quality, version_count)
      SELECT server_id, library_id, day + INTERVAL '3 hours', total_items, total_size_bytes,
        movie_count, count_4k, count_8k, music_count, count_high_quality, version_count
      FROM library_stats_daily
      WHERE day >= ${utcDay(from).toISOString()}::timestamptz AND day < ${utcDay(to).toISOString()}::timestamptz
    `);

    expect(await fill()).toMatchObject({ success: true });

    expect(await recordedDays(server)).toEqual(before);
  });

  it('is left to a later check by a fill whose refresh failed', async () => {
    const server = await recordedHistory(150);
    const added = await createTestServer({ type: 'jellyfin' });
    await createTestLibraryItem({ serverId: added.id, fileSize: 7, createdAt: utcDay(140) });
    skipBatchPauses();
    const execute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
      if (/CALL refresh_cont/.test(dialect.sqlToQuery(query).sql)) throw new Error('out of memory');
      return execute(query);
    }) as unknown as typeof db.execute);

    await fill();

    expect(await retentionScheduled()).toBe(false);
    vi.mocked(db.execute).mockRestore();
    await tryToClean();
    expect(await retentionScheduled()).toBe(true);
    expect(await recordedDays(server)).toHaveLength(2 * 150);
    expect(await recordedDays(added.id)).toHaveLength(140);
  });

  it('is left to the run that replaced one whose job lock was lost', async () => {
    await recordedHistory(150);
    skipBatchPauses();
    let locks = 0;
    const job = stubJob('backfill_library_snapshots');
    // Lost during the refresh, whose batches do not stop for it
    job.extendLock = async () => (locks++ < 100 && !(await refreshing()) ? 1 : 0);
    const refreshing = async () =>
      vi
        .mocked(execute)
        .mock.calls.some(([query]) =>
          /CALL refresh_cont/.test(dialect.sqlToQuery(query as SQL).sql)
        );
    const execute = vi.spyOn(db, 'execute');

    await processBackfillLibrarySnapshotsJob(job);

    expect(await retentionScheduled()).toBe(false);
  });

  it('happens within the hour when nothing else asks for it', async () => {
    await setRetentionScheduled(false);
    let check: (() => void) | undefined;
    const setInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) => {
      if (ms === 3_600_000) check = run;
      return setInterval(run, ms);
    }) as unknown as typeof globalThis.setInterval);
    startMaintenanceWorker();

    check?.();

    await vi.waitFor(async () => expect(await retentionScheduled()).toBe(true), 15_000);
  });

  describe('while someone else refreshes expired days', () => {
    let holder: ReturnType<typeof createRawPgClient>;

    beforeEach(async () => {
      holder = createRawPgClient('test-holder');
      await holder.connect();
      await holder.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCKS.expiredLibrarySnapshots]);
      await setRetentionScheduled(false);
      startMaintenanceWorker();
    });
    afterEach(() => holder.end().catch(() => undefined));

    it('gives up its turn, so that other maintenance jobs go on', async () => {
      expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(true);

      const next = await vi.waitFor(() => enqueueMaintenanceJob('cleanup_old_chunks', 'system'), {
        timeout: 45_000,
        interval: 250,
      });

      await vi.waitFor(
        async () => expect((await getMaintenanceJobStatus(next))?.state).toBe('completed'),
        { timeout: 45_000, interval: 250 }
      );
      expect(await retentionScheduled()).toBe(false);
    });

    it('does not hold up a shutdown', async () => {
      expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(true);
      // It asks for the lock again and again, so it was refused and waits
      const asked = new Set<unknown>();
      await vi.waitFor(
        async () => {
          const { rows } = await db.execute(sql`
            SELECT query_start::text AS at FROM pg_stat_activity a
            WHERE datname = current_database() AND query LIKE '%pg_try_advisory_lock%'
              AND pid <> pg_backend_pid()
              AND NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid = a.pid AND locktype = 'advisory')
          `);
          for (const { at } of rows) asked.add(at);
          expect(asked.size).toBeGreaterThan(2);
        },
        { timeout: 10_000, interval: 100 }
      );
      const startedAt = Date.now();

      await shutdownAllJobs(8000);

      expect(Date.now() - startedAt).toBeLessThan(8000);
      // Its processor lives on in this process, and does its work once the lock is free
      await holder.end();
      await vi.waitFor(async () => expect(await retentionScheduled()).toBe(true), 15_000);
    });
  });

  it('never fails when two fills switch it at the same moment', async () => {
    for (let pair = 0; pair < 40; pair++) {
      await Promise.all([
        scheduleLibrarySnapshotRetention(pair % 3 === 0),
        scheduleLibrarySnapshotRetention(pair % 2 === 0),
      ]);
    }
    await scheduleLibrarySnapshotRetention(true);
    expect(await retentionScheduled()).toBe(true);
  });

  it('follows a fill that the database went away from for 5 seconds', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    skipBatchPauses();
    const execute = db.execute.bind(db);
    const transaction = db.transaction.bind(db);
    let downUntil = 0;
    const answer = async <T>(run: () => Promise<T>, text = ''): Promise<T> => {
      if (downUntil === 0 && /INSERT INTO library_snapshots/.test(text)) {
        downUntil = Date.now() + 5000;
      }
      if (Date.now() < downUntil) throw new Error('connect ECONNREFUSED');
      return run();
    };
    vi.spyOn(db, 'execute').mockImplementation(((query: SQL) =>
      answer(
        async () => execute(query),
        dialect.sqlToQuery(query).sql
      )) as unknown as typeof db.execute);
    vi.spyOn(db, 'transaction').mockImplementation(((run: Parameters<typeof db.transaction>[0]) =>
      answer(() => transaction(run))) as typeof db.transaction);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    startMaintenanceWorker();

    const id = await enqueueMaintenanceJob('backfill_library_snapshots', 'system');
    // Refused also in the pause before the next attempt
    await vi.waitFor(
      async () => expect((await getMaintenanceJobStatus(id))?.state).toBe('delayed'),
      30_000
    );
    await vi.waitFor(
      async () => expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(false),
      30_000
    );
    expect(await retentionScheduled()).toBe(false);

    await vi.waitFor(
      async () => expect((await getMaintenanceJobStatus(id))?.state).toBe('completed'),
      { timeout: 90_000, interval: 250 }
    );
    expect(downUntil).toBeGreaterThan(0);
    expect(await retentionScheduled()).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
  }, 240_000);
});
