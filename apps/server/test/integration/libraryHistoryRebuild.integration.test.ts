/**
 * Rebuilding the views replaces library_stats_daily, which is the only place that still has the
 * days past the 90 the raw snapshots are kept for. Every one of them has to come through, from the
 * maintenance job and from a new schema version at startup, whatever step the process dies at.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryHistoryRebuild
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createRawPgClient, db } from '../../src/db/client.js';
import { scheduleLibrarySnapshotRetention } from '../../src/db/librarySnapshotChunks.js';
import {
  AGGREGATE_SCHEMA_VERSION,
  LibraryHistoryBusyError,
  getBackfillMarker,
  initTimescaleDB,
  libraryStatsRebuildPending,
  runAggregateBackfill,
} from '../../src/db/timescale.js';
import {
  processBackfillLibrarySnapshotsJob,
  processRebuildTimescaleViewsJob,
  processTrimPreFloorLibraryHistoryJob,
} from '../../src/jobs/maintenanceQueue.js';
import { setSetting } from '../../src/services/settings.js';
import {
  RECORDED_DAYS,
  asOlderRelease,
  rawSnapshotsPastRetention,
  endBackups,
  readPages,
  recordedDays,
  recordedHistory,
  runCleanupIfOn,
  startBackup,
  utcDay,
} from './libraryHistoryTestHelpers.js';
import {
  beforeEachStatement,
  holdTimescaleJobs,
  retentionScheduled,
  setRetentionScheduled,
  skipBatchPauses,
  stubJob,
} from './libraryTrimTestHelpers.js';

const dialect = new PgDialect();

const rebuild = () => processRebuildTimescaleViewsJob(stubJob('rebuild_timescale_views'));
const resumeCleanup = () =>
  processTrimPreFloorLibraryHistoryJob(stubJob('trim_pre_floor_library_history'));

async function setStoredVersion(version: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO timescale_metadata (key, value) VALUES ('aggregate_schema_version', ${String(version)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
  `);
}

/** A start of the server: the setup, then what it does in the background once it listens */
async function boot(): Promise<void> {
  const { backfillPending } = await initTimescaleDB();
  if (!backfillPending) return;
  const { success } = await runAggregateBackfill(backfillPending.targetVersion, {
    // The refresh policies of the new views run right away and can have a batch at that moment
    initialDelayMs: 500,
  });
  expect(success).toBe(true);
}

/** The process dies at the nth statement that matches: neither it nor any after it runs */
function dieAt(statement: RegExp, nth = 1): { died: () => boolean; restart: () => void } {
  let left = nth;
  const check = (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    // Postgres rolls back by itself when the connection of a dead process closes
    if (text === 'rollback') return;
    if (left > 0 && statement.test(`${text} ${params.join(' ')}`)) left--;
    if (left === 0) throw new Error('process killed');
  };
  const execute = db.execute.bind(db);
  const transaction = db.transaction.bind(db);
  const executeSpy = vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
    check(query);
    return execute(query);
  }) as unknown as typeof db.execute);
  const transactionSpy = vi.spyOn(db, 'transaction').mockImplementation(((
    run: Parameters<typeof db.transaction>[0]
  ) =>
    transaction(async (tx) => {
      const txExecute = tx.execute.bind(tx);
      tx.execute = (async (query: SQL) => {
        check(query);
        return txExecute(query);
      }) as unknown as typeof tx.execute;
      return run(tx);
    })) as typeof db.transaction);
  return {
    died: () => left === 0,
    restart: () => {
      executeSpy.mockRestore();
      transactionSpy.mockRestore();
    },
  };
}

const FILL_NEW_VIEW = /CALL refresh_continuous_aggregate[^]* library_stats_daily_next/;
const KILLS: [string, RegExp, number?][] = [
  ['before the new view exists', /CREATE MATERIALIZED VIEW IF NOT EXISTS library_stats_daily/],
  ['after the other views are dropped', /CREATE MATERIALIZED VIEW IF NOT EXISTS content_quality/],
  ['while the older days are written back', /INSERT INTO library_snapshots/, 2],
  ['while the new view is filled', FILL_NEW_VIEW, 4],
  ['as the old view is dropped', /DROP MATERIALIZED VIEW library_stats_daily/],
  ['between that and the rename', /ALTER MATERIALIZED VIEW/],
];

holdTimescaleJobs();

beforeEach(async () => {
  await setSetting('libraryHistoryFlooredAt', new Date().toISOString());
  await setStoredVersion(AGGREGATE_SCHEMA_VERSION);
  await db.execute(sql`DELETE FROM timescale_metadata WHERE key = 'aggregate_backfill_pending'`);
  await setRetentionScheduled(true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await endBackups();
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS library_stats_daily_next CASCADE`);
});

describe('library history past the raw snapshots', { timeout: 120_000 }, () => {
  it('comes through the rebuild job, and the cleanup that runs after it', async () => {
    const server = await recordedHistory();
    const before = await recordedDays(server);
    expect(before).toHaveLength(2 * RECORDED_DAYS);
    skipBatchPauses();

    await rebuild();

    expect(await recordedDays(server)).toEqual(before);
    expect(await retentionScheduled()).toBe(true);
    await runCleanupIfOn();
    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('is on the pages all through a new schema version, and stays once that is done', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    await setStoredVersion(AGGREGATE_SCHEMA_VERSION - 1);
    skipBatchPauses();

    const { backfillPending } = await initTimescaleDB();

    expect(backfillPending).toBeDefined();
    expect(await recordedDays(server)).toEqual(before);
    // A history fill that finishes meanwhile must not switch the cleanup back on
    await scheduleLibrarySnapshotRetention(true);
    expect(await retentionScheduled()).toBe(false);
    expect(await runAggregateBackfill(AGGREGATE_SCHEMA_VERSION)).toMatchObject({ success: true });
    await resumeCleanup();
    expect(await retentionScheduled()).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
  });

  it.each(KILLS)('survives the rebuild job dying %s', async (_name, statement, nth) => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    skipBatchPauses();
    const process = dieAt(statement, nth);
    await expect(rebuild()).rejects.toThrow();
    expect(process.died()).toBe(true);
    process.restart();
    await runCleanupIfOn();

    expect(await recordedDays(server)).toEqual(before);
    await boot();
    await resumeCleanup();
    expect(await retentionScheduled()).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
    expect(await getBackfillMarker()).toBeNull();
  });

  it.each(KILLS)('survives a new schema version dying %s', async (_name, statement, nth) => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    await setStoredVersion(AGGREGATE_SCHEMA_VERSION - 1);
    skipBatchPauses();
    const process = dieAt(statement, nth);
    await boot().catch(() => undefined);
    expect(process.died()).toBe(true);
    process.restart();
    await runCleanupIfOn();

    expect(await recordedDays(server)).toEqual(before);
    await boot();
    await resumeCleanup();
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
    expect(await rawSnapshotsPastRetention()).toBe(0);
  });

  it('comes through a second rebuild started after the first one died half done', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    skipBatchPauses();
    const process = dieAt(FILL_NEW_VIEW, 4);
    await expect(rebuild()).rejects.toThrow();
    process.restart();

    await rebuild();

    await runCleanupIfOn();
    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('keeps the old view and the cleanup off while the new one differs, and says so once', async () => {
    const server = await recordedHistory(130, 10);
    skipBatchPauses();
    const { rows } = await db.execute(sql`
      SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) AS name
      FROM timescaledb_information.continuous_aggregates WHERE view_name = 'library_stats_daily'
    `);
    const stored = sql.raw((rows[0] as { name: string }).name);
    const execute = db.execute.bind(db);
    // The old view gets another value for a day the new one already has
    let changes = 0;
    vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      if (/CALL refresh_cont/.test(text) && params.includes('library_stats_daily_next')) {
        const last = Date.parse(String(params[2])) === utcDay(0).getTime();
        if (last && changes < 2) {
          changes++;
          await execute(sql`
            UPDATE ${stored} SET total_items = total_items + 1 WHERE day = ${utcDay(120).toISOString()}::timestamptz
          `);
        }
      }
      return execute(query);
    }) as unknown as typeof db.execute);

    await rebuild();
    await resumeCleanup();

    expect(changes).toBe(2);
    expect(await retentionScheduled()).toBe(false);
    const said = vi
      .mocked(console.error)
      .mock.calls.filter(([text]) => /differ/.test(String(text)));
    expect(said).toHaveLength(1);
    const before = await recordedDays(server);

    await resumeCleanup();
    expect(await retentionScheduled()).toBe(true);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('writes back no more than one stretch of days when a batch keeps failing', async () => {
    const server = await recordedHistory();
    const before = await recordedDays(server);
    skipBatchPauses();
    const execute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      if (/CALL refresh_cont/.test(text) && params.includes('library_stats_daily_next')) {
        throw new Error('out of memory');
      }
      return execute(query);
    }) as unknown as typeof db.execute);

    await expect(rebuild()).rejects.toThrow('could not be refreshed');

    expect(await rawSnapshotsPastRetention()).toBeLessThanOrEqual(90);
    expect(await recordedDays(server)).toEqual(before);

    // Neither a history fill nor the cleanup waits for a restart after that
    vi.mocked(db.execute).mockRestore();
    await resumeCleanup();
    expect(await retentionScheduled()).toBe(true);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('leaves nothing for the next start when a second attempt succeeds', async () => {
    await recordedHistory(130, 10);
    skipBatchPauses();
    const process = dieAt(FILL_NEW_VIEW, 2);
    await expect(rebuild()).rejects.toThrow();
    process.restart();

    await rebuild();

    expect(await getBackfillMarker()).toBeNull();
    expect((await initTimescaleDB()).backfillPending).toBeUndefined();
  });

  it('keeps the pages answering while something reads the old view for long', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    skipBatchPauses();
    const rebuilt = rebuild();
    const reader = createRawPgClient('test-reader');
    await reader.connect();
    await vi.waitFor(async () => expect(await rawSnapshotsPastRetention()).toBeGreaterThan(0), {
      timeout: 20_000,
      interval: 20,
    });
    await reader.query('BEGIN');
    await reader.query(
      "SELECT count(*) FROM library_stats_daily WHERE day < now() - INTERVAL '95 days'"
    );
    let slowest = 0;
    let done = false;
    const pages = (async () => {
      while (!done) {
        const startedAt = Date.now();
        await recordedDays(server);
        slowest = Math.max(slowest, Date.now() - startedAt);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    const release = setTimeout(() => void reader.query('COMMIT'), 9000);
    try {
      await rebuilt;
    } finally {
      done = true;
      clearTimeout(release);
      await pages;
      await reader.end();
    }

    expect(slowest).toBeLessThan(4000);
    expect(await recordedDays(server)).toEqual(before);
    expect(await retentionScheduled()).toBe(true);
  });

  it('does not begin while a backup has the views, nor hold up a page', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    skipBatchPauses(1000);
    const endBackup = await startBackup();
    const stopReading = readPages('servers', 'library_stats_daily', 'daily_content_engagement');
    // Only so that a rebuild that waits in line ends
    const release = setTimeout(() => void endBackup(), 120_000);

    await expect(rebuild()).rejects.toThrow(LibraryHistoryBusyError);

    clearTimeout(release);
    expect(await stopReading()).toBeLessThan(4000);
    expect(await recordedDays(server)).toEqual(before);
    await endBackup();
    expect(await libraryStatsRebuildPending()).toBe(false);
    expect(await getBackfillMarker()).toBeNull();
    expect(await retentionScheduled()).toBe(true);
  }, 300_000);

  it('goes on after a long backup from where it was, without holding up a page', async () => {
    const server = await recordedHistory(280, 10);
    const before = await recordedDays(server);
    skipBatchPauses(1000);
    const rebuilt = rebuild();
    rebuilt.catch(() => undefined);
    await vi.waitFor(async () => expect(await rawSnapshotsPastRetention()).toBeGreaterThan(0), {
      timeout: 20_000,
      interval: 20,
    });
    const endBackup = await startBackup();
    const stopReading = readPages('servers', 'library_stats_daily', 'daily_content_engagement');
    const release = setTimeout(() => void endBackup(), 120_000);

    await expect(rebuilt).rejects.toThrow(LibraryHistoryBusyError);
    await expect(resumeCleanup()).rejects.toThrow(LibraryHistoryBusyError);

    clearTimeout(release);
    expect(await stopReading()).toBeLessThan(4000);
    expect(await rawSnapshotsPastRetention()).toBeLessThanOrEqual(90);
    expect(await retentionScheduled()).toBe(false);
    expect(await recordedDays(server)).toEqual(before);
    await endBackup();

    await resumeCleanup();
    expect(await libraryStatsRebuildPending()).toBe(false);
    expect(await retentionScheduled()).toBe(true);
    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await recordedDays(server)).toEqual(before);
    expect(await getBackfillMarker()).toBeNull();
  }, 300_000);

  it('leaves nothing for the next start when the cleanup finishes a new schema version', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    await setStoredVersion(AGGREGATE_SCHEMA_VERSION - 1);
    skipBatchPauses();
    const { backfillPending } = await initTimescaleDB();
    expect(backfillPending).toBeDefined();
    beforeEachStatement((text, params) => {
      if (/CALL refresh_cont/.test(text) && params.includes('library_stats_daily_next')) {
        throw new Error('out of memory');
      }
    });
    const attempts = { maxAttempts: 2, initialDelayMs: 500 };
    expect(await runAggregateBackfill(AGGREGATE_SCHEMA_VERSION, attempts)).toMatchObject({
      success: false,
    });
    vi.restoreAllMocks();
    skipBatchPauses();

    await resumeCleanup();

    expect(await recordedDays(server)).toEqual(before);
    expect((await initTimescaleDB()).backfillPending).toBeUndefined();
  });

  it('leaves plays that a rebuild did not get to for the next start', async () => {
    await recordedHistory(130, 10);
    skipBatchPauses();
    const process = dieAt(/refresh_continuous_aggregate[^]*daily_content_engagement/);
    await expect(rebuild()).rejects.toThrow();
    expect(process.died()).toBe(true);
    process.restart();

    await resumeCleanup();

    expect(await libraryStatsRebuildPending()).toBe(false);
    expect(await getBackfillMarker()).not.toBeNull();
  });

  it('is left to one job at a time', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    await setStoredVersion(AGGREGATE_SCHEMA_VERSION - 1);
    skipBatchPauses();
    await initTimescaleDB();

    // Startup refreshes in the background, dropping the raw rows it has done with
    const refused = await runAggregateBackfill(AGGREGATE_SCHEMA_VERSION, {
      maxAttempts: 1,
      refreshFn: async () => {
        await expect(rebuild()).rejects.toThrow('still being filled');
        const filled = await processBackfillLibrarySnapshotsJob(
          stubJob('backfill_library_snapshots')
        );
        expect(filled).toMatchObject({ processed: 0, updated: 0 });
        await resumeCleanup();
        expect(await retentionScheduled()).toBe(false);
        throw new Error('killed');
      },
    });

    expect(refused.success).toBe(false);
    await boot();
    await resumeCleanup();
    expect(await retentionScheduled()).toBe(true);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('fills the columns an older view never had with nothing invented', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    await asOlderRelease();
    await setStoredVersion(4);
    skipBatchPauses();

    const { backfillPending } = await initTimescaleDB();

    // The pages ask for the new columns at once, and see the whole history without them
    const meanwhile = await recordedDays(server);
    expect(meanwhile).toHaveLength(before.length);
    expect(meanwhile[0]).toMatchObject({ total_items: before[0]?.total_items, count_8k: null });
    expect(backfillPending).toBeDefined();
    expect(await runAggregateBackfill(AGGREGATE_SCHEMA_VERSION)).toMatchObject({ success: true });
    // library_snapshots stores 0 for a bucket it was not given, and null for the version counts
    const missing = { count_8k: 0, music_count: 0, count_high_quality: null, version_count: null };
    const expired = (days: Record<string, unknown>[]) =>
      days.filter((row) => new Date(String(row.day)) < utcDay(91));
    expect(expired(await recordedDays(server))).toEqual(
      expired(before).map((row) => ({ ...row, ...missing }))
    );
  });
});
