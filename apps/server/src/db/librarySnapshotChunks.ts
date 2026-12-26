import { sql } from 'drizzle-orm';
import { db } from './client.js';
import {
  LIBRARY_AGGREGATES,
  LIBRARY_SNAPSHOT_RETENTION_DAYS,
  LibraryHistoryBusyError,
  dropLibrarySnapshotChunks,
  getTimescaleStatus,
  holdLibrarySnapshotRetentionOff,
  refreshLibraryAggregates,
  setLibrarySnapshotRetentionScheduled,
  withExpiredSnapshotsLock,
  withoutHoldingUpReaders,
} from './timescale.js';
import { floorToUtcDay } from './sessions/rules.js';
import { LIBRARY_DATE_FLOOR } from '../utils/libraryDates.js';

const DAY_MS = 86_400_000;
// About 36 of the 10-day aggregate chunks at about 8 locks each, near 300 locks a call
const AGGREGATE_WINDOW_DAYS = 360;

type OnBatch = (droppedSoFar: number, batchEnd: Date) => Promise<void>;

/**
 * Drops the relation's chunks wholly before `to`, stepping older_than from
 * `from` by windowDays: one drop_chunks over thousands of chunks holds every
 * chunk lock in one transaction and can exhaust max_locks_per_transaction or
 * the container's memory. onBatch runs after every window except one that ran out
 * of lock memory, which stops the loop.
 */
export async function dropChunksInWindows(
  relation: string,
  windowDays: number,
  from: Date,
  to: Date,
  onBatch?: OnBatch
): Promise<{ dropped: number; errors: number }> {
  let dropped = 0;
  let errors = 0;
  let currentDate = new Date(from);

  while (currentDate < to) {
    const batchEnd = new Date(Math.min(currentDate.getTime() + windowDays * DAY_MS, to.getTime()));

    try {
      // Literal bound: a filter built from now() is not known at plan time. No
      // newer_than: it skips a chunk the previous window's end cut through, which
      // chunks of uneven intervals (a changed chunk interval) put on any boundary
      const result = await withoutHoldingUpReaders((tx) =>
        tx.execute(sql`
          SELECT drop_chunks(${relation}::regclass, older_than => ${batchEnd.toISOString()}::timestamptz)
        `)
      );
      dropped += result.rowCount ?? 0;
    } catch (error) {
      if (error instanceof LibraryHistoryBusyError) throw error;
      console.error(
        `[Maintenance] Error dropping ${relation} chunks for ${currentDate.toISOString()} to ${batchEnd.toISOString()}:`,
        error
      );
      errors++;
      if (error instanceof Error && error.message.includes('shared memory')) {
        console.error(
          `[Maintenance] Lock exhaustion at ${currentDate.toISOString().split('T')[0]}. Try increasing max_locks_per_transaction.`
        );
        break;
      }
    }

    await onBatch?.(dropped, batchEnd);
    currentDate = new Date(batchEnd);
    // Small delay between batches to let other operations through
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return { dropped, errors };
}

/** Catalog reads plus a bounded look at the aggregate chunk that spans the floor. */
export async function hasPreFloorLibraryHistory(): Promise<boolean> {
  const floor = LIBRARY_DATE_FLOOR.toISOString();
  const { extensionInstalled } = await getTimescaleStatus();
  if (!extensionInstalled) {
    const result = await db.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM library_snapshots WHERE snapshot_time < ${floor}::timestamptz
      ) AS found
    `);
    return (result.rows[0] as { found: boolean } | undefined)?.found === true;
  }

  const checks = [
    ...['library_snapshots', ...LIBRARY_AGGREGATES].map(
      (name) =>
        sql`EXISTS (SELECT 1 FROM show_chunks(${name}::regclass, older_than => ${floor}::timestamptz))`
    ),
    ...LIBRARY_AGGREGATES.map(
      (name) => sql`EXISTS (
        SELECT 1 FROM ${sql.identifier(name)}
        WHERE day >= ${floor}::timestamptz - INTERVAL '31 days' AND day < ${floor}::timestamptz
      )`
    ),
  ];
  const result = await db.execute(sql`SELECT (${sql.join(checks, sql` OR `)}) AS found`);
  return (result.rows[0] as { found: boolean } | undefined)?.found === true;
}

/** The oldest chunk start of a hypertable or continuous aggregate. */
async function oldestChunkStart(relation: string): Promise<Date | null> {
  const result = await db.execute(sql`
    SELECT MIN(c.range_start) AS oldest
    FROM timescaledb_information.chunks c
    LEFT JOIN timescaledb_information.continuous_aggregates a
      ON a.materialization_hypertable_schema = c.hypertable_schema
      AND a.materialization_hypertable_name = c.hypertable_name
    WHERE COALESCE(a.view_name, c.hypertable_name) = ${relation}
  `);
  const oldest = (result.rows[0] as { oldest: string | null } | undefined)?.oldest;
  return oldest ? new Date(oldest) : null;
}

/**
 * Drops the raw chunks the retention policy would drop, and any before the date floor, a few at a
 * time: the policy's own single drop_chunks over years of them can run out of lock memory. Waits
 * for a refresh of expired days to end, which needs them.
 */
export async function dropExpiredLibrarySnapshots(onBatch?: OnBatch): Promise<number> {
  const retentionStart =
    floorToUtcDay(new Date()).getTime() - LIBRARY_SNAPSHOT_RETENTION_DAYS * DAY_MS;
  const end = new Date(Math.max(LIBRARY_DATE_FLOOR.getTime(), retentionStart));
  return withExpiredSnapshotsLock((assertHeld) =>
    dropLibrarySnapshotChunks({ end }, assertHeld, { onDropped: onBatch })
  );
}

/**
 * Drops library history before the date floor, plus raw chunks the retention
 * policy would drop: raw chunks a few at a time, aggregate chunks wholly
 * before the floor in 360-day windows, then a refresh of the month
 * before the floor so the aggregate chunk spanning it loses its pre-floor rows.
 * The retention policy is paused meanwhile, since its own single drop_chunks
 * over the same chunks is the memory spike the batching avoids.
 */
export async function trimPreFloorLibraryHistory(
  onBatch?: OnBatch
): Promise<{ dropped: number; errors: number; refreshFailures: number }> {
  const floor = LIBRARY_DATE_FLOOR.toISOString();
  const { extensionInstalled } = await getTimescaleStatus();
  if (!extensionInstalled) {
    const result = await db.execute(
      sql`DELETE FROM library_snapshots WHERE snapshot_time < ${floor}::timestamptz`
    );
    return { dropped: result.rowCount ?? 0, errors: 0, refreshFailures: 0 };
  }

  const cleanup = await holdLibrarySnapshotRetentionOff();
  try {
    let dropped = await dropExpiredLibrarySnapshots(onBatch);
    let errors = 0;
    for (const name of LIBRARY_AGGREGATES) {
      const oldest = await oldestChunkStart(name);
      if (!oldest) continue;
      const before = dropped;
      const result = await dropChunksInWindows(
        name,
        AGGREGATE_WINDOW_DAYS,
        oldest,
        LIBRARY_DATE_FLOOR,
        onBatch && ((droppedSoFar, batchEnd) => onBatch(before + droppedSoFar, batchEnd))
      );
      dropped += result.dropped;
      errors += result.errors;
    }

    const failed = await refreshLibraryAggregates(new Date(0), LIBRARY_DATE_FLOOR);
    return { dropped, errors, refreshFailures: failed.length };
  } finally {
    await cleanup.release();
    await setLibrarySnapshotRetentionScheduled(true);
  }
}

/**
 * Pauses or resumes the retention policy of the raw snapshots; a no-op without TimescaleDB. It is
 * not resumed while a rebuild of library_stats_daily is unfinished.
 */
export async function scheduleLibrarySnapshotRetention(scheduled: boolean): Promise<void> {
  if (!(await getTimescaleStatus()).extensionInstalled) return;
  await setLibrarySnapshotRetentionScheduled(scheduled);
}
