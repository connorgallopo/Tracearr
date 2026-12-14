import { sql } from 'drizzle-orm';
import { db } from './client.js';
import { LIBRARY_AGGREGATES, getTimescaleStatus, safeFullRefreshAggregate } from './timescale.js';
import { LIBRARY_DATE_FLOOR, LIBRARY_DATE_FLOOR_YEAR } from '../utils/libraryDates.js';

// One drop_chunks over thousands of 1-day chunks holds every chunk lock in one
// transaction and can exhaust max_locks_per_transaction or the container's memory
const BATCH_INTERVAL_DAYS = 30;
// Covers the 10-day aggregate chunk that spans the floor
const FLOOR_REFRESH_START = new Date(Date.UTC(LIBRARY_DATE_FLOOR_YEAR - 1, 11, 1));

/**
 * Drops library_snapshots chunks in [from, to) in 30-day windows. onBatch runs
 * after every window except one that ran out of lock memory, which stops the loop.
 */
export async function dropLibrarySnapshotChunks(
  from: Date,
  to: Date,
  onBatch?: (droppedSoFar: number, batchEnd: Date, errorsSoFar: number) => Promise<void>
): Promise<{ dropped: number; errors: number }> {
  let dropped = 0;
  let errors = 0;
  let currentDate = new Date(from);

  while (currentDate < to) {
    // UTC milliseconds: local-date steps drift off midnight across DST, and
    // drop_chunks skips a chunk that straddles two windows
    const batchEnd = new Date(
      Math.min(currentDate.getTime() + BATCH_INTERVAL_DAYS * 86_400_000, to.getTime())
    );

    try {
      // Literal bounds: a filter built from now() is not known at plan time
      const result = await db.execute(sql`
        SELECT drop_chunks(
          'library_snapshots',
          older_than => ${batchEnd.toISOString()}::timestamptz,
          newer_than => ${currentDate.toISOString()}::timestamptz
        )
      `);
      dropped += result.rowCount ?? 0;
    } catch (error) {
      console.error(
        `[Maintenance] Error dropping chunks for ${currentDate.toISOString()} to ${batchEnd.toISOString()}:`,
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

    await onBatch?.(dropped, batchEnd, errors);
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

/**
 * Drops library history before the date floor: raw chunks in batches, aggregate
 * chunks wholly before the floor, then a refresh of the month before it so the
 * aggregate chunk spanning the floor loses its pre-floor rows. The retention
 * policy is paused meanwhile, since its own single drop_chunks over the same
 * chunks is the memory spike the batching avoids.
 */
export async function trimPreFloorLibraryHistory(
  onBatch?: (droppedSoFar: number, batchEnd: Date, errorsSoFar: number) => Promise<void>
): Promise<{ dropped: number; errors: number; refreshFailures: number }> {
  const floor = LIBRARY_DATE_FLOOR.toISOString();
  const { extensionInstalled } = await getTimescaleStatus();
  if (!extensionInstalled) {
    const result = await db.execute(
      sql`DELETE FROM library_snapshots WHERE snapshot_time < ${floor}::timestamptz`
    );
    return { dropped: result.rowCount ?? 0, errors: 0, refreshFailures: 0 };
  }

  await setLibrarySnapshotRetentionScheduled(false);
  try {
    const oldestResult = await db.execute(sql`
      SELECT MIN(range_start) AS oldest
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'library_snapshots'
    `);
    const oldest = (oldestResult.rows[0] as { oldest: string | null } | undefined)?.oldest;
    const { dropped, errors } = oldest
      ? await dropLibrarySnapshotChunks(new Date(oldest), LIBRARY_DATE_FLOOR, onBatch)
      : { dropped: 0, errors: 0 };

    for (const name of LIBRARY_AGGREGATES) {
      await db.execute(
        sql`SELECT drop_chunks(${name}::regclass, older_than => ${floor}::timestamptz)`
      );
    }
    let refreshFailures = 0;
    for (const name of LIBRARY_AGGREGATES) {
      const failed = await safeFullRefreshAggregate(name, FLOOR_REFRESH_START, LIBRARY_DATE_FLOOR);
      refreshFailures += failed.length;
    }
    return { dropped, errors, refreshFailures };
  } finally {
    await setLibrarySnapshotRetentionScheduled(true);
  }
}

async function setLibrarySnapshotRetentionScheduled(scheduled: boolean): Promise<void> {
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => ${scheduled})
    FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
}

/**
 * Resumes the retention policy a trim paused, for a trim that stopped before
 * its own resume ran.
 */
export async function resumeLibrarySnapshotRetention(): Promise<void> {
  if (!(await getTimescaleStatus()).extensionInstalled) return;
  await setLibrarySnapshotRetentionScheduled(true);
}
