import { sql, type SQL } from 'drizzle-orm';
import type { ResolutionBucket } from '@tracearr/shared';
import { db } from './client.js';
import { perResolutionBucket } from '../utils/resolutionBuckets.js';

const RECENT_SNAPSHOT_MS = 7 * 24 * 60 * 60 * 1000;

const recentSnapshotFloor = () => new Date(Date.now() - RECENT_SNAPSHOT_MS);

export type LatestSnapshotRow = {
  server_id: string;
  library_id: string;
  item_count: number;
  total_size: string;
  movie_count: number;
  episode_count: number;
  show_count: number;
  snapshot_time: string;
} & Record<`count_${ResolutionBucket}`, number>;

async function latestPerLibrary(where: SQL): Promise<LatestSnapshotRow[]> {
  const result = await db.execute(sql`
    SELECT DISTINCT ON (ls.server_id, ls.library_id)
      ls.server_id,
      ls.library_id,
      ls.item_count,
      ls.total_size,
      ls.movie_count,
      ls.episode_count,
      ls.show_count,
      ${perResolutionBucket((bucket) => `ls.count_${bucket}`)},
      ls.snapshot_time
    FROM library_snapshots ls
    WHERE ${where}
    ORDER BY ls.server_id, ls.library_id, ls.snapshot_time DESC
  `);
  return result.rows as LatestSnapshotRow[];
}

/**
 * Latest row per library in scope: a 7-day read first, then the unbounded read for the
 * libraries the window missed. The filters are fragments over the alias `ls`. The libraries
 * in scope come from the snapshots themselves, not the libraries table, so a library without a
 * row there still counts as long as it holds items. A deleted library keeps its snapshots for
 * the charts, but holds nothing now.
 */
export async function latestSnapshotPerLibrary(filters: {
  serverFragment: SQL;
  libraryFilter: SQL;
}): Promise<LatestSnapshotRow[]> {
  const { serverFragment, libraryFilter } = filters;
  const [latest, inScope] = await Promise.all([
    latestPerLibrary(
      sql`ls.snapshot_time >= ${recentSnapshotFloor()} ${serverFragment} ${libraryFilter}`
    ),
    // Asked once per library: an emptied one is only known by reading all its removed rows
    db.execute(sql`
      SELECT lib.server_id, lib.library_id
      FROM (
        SELECT DISTINCT ls.server_id, ls.library_id
        FROM library_snapshots ls
        WHERE 1=1 ${serverFragment} ${libraryFilter}
      ) lib
      WHERE EXISTS (
        SELECT 1 FROM library_items li
        WHERE li.server_id = lib.server_id AND li.library_id = lib.library_id
          AND li.removed_at IS NULL
      )
    `),
  ]);
  const libraryKey = (row: { server_id: string; library_id: string }) =>
    `${row.server_id}:${row.library_id}`;
  const holding = inScope.rows as { server_id: string; library_id: string }[];
  const holdingKeys = new Set(holding.map(libraryKey));
  const recent = latest.filter((row) => holdingKeys.has(libraryKey(row)));
  const found = new Set(recent.map(libraryKey));
  const missed = holding.filter((row) => !found.has(libraryKey(row)));
  if (missed.length === 0) return recent;
  const pairs = sql.join(
    missed.map((row) => sql`(${row.server_id}::uuid, ${row.library_id})`),
    sql`, `
  );
  return [...recent, ...(await latestPerLibrary(sql`(ls.server_id, ls.library_id) IN (${pairs})`))];
}

const DAY_MS = 86_400_000;
/**
 * As the backfill writes them: one insert locks every chunk it touches, and a database from before
 * chunks held 30 days still has one a day for the last months
 */
export const RESTORE_WINDOW_DAYS = 90;

/**
 * Writes the days between two UTC midnights back as raw snapshots where only library_stats_daily
 * still has them, one row per library and day.
 */
export async function writeBackStoredDays(
  start: Date,
  end: Date,
  executor: Pick<typeof db, 'execute'> = db
): Promise<number> {
  const buckets = perResolutionBucket((bucket) => `count_${bucket}`);
  // Null only where a view from an older release lacks the column, which the raw table cannot store
  const storedBuckets = perResolutionBucket((bucket) => `COALESCE(lsd.count_${bucket}, 0)`);
  const windowStart = sql`${start.toISOString()}::timestamptz`;
  const windowEnd = sql`${end.toISOString()}::timestamptz`;
  const result = await executor.execute(sql`
    WITH raw_days AS (
      SELECT DISTINCT server_id, library_id, time_bucket('1 day', snapshot_time) AS day
      FROM library_snapshots
      WHERE snapshot_time >= ${windowStart} AND snapshot_time < ${windowEnd}
    )
    INSERT INTO library_snapshots (
      server_id, library_id, snapshot_time, item_count, total_size,
      movie_count, episode_count, show_count, music_count,
      ${buckets}, count_high_quality, version_count
    )
    SELECT lsd.server_id, lsd.library_id, lsd.day + INTERVAL '23 hours 59 minutes 59 seconds',
      lsd.total_items, lsd.total_size_bytes,
      lsd.movie_count, lsd.episode_count, lsd.show_count, COALESCE(lsd.music_count, 0),
      ${storedBuckets}, lsd.count_high_quality, lsd.version_count
    FROM library_stats_daily lsd
    -- days of a deleted server stay in the aggregate
    JOIN servers s ON s.id = lsd.server_id
    WHERE lsd.day >= ${windowStart} AND lsd.day < ${windowEnd}
      AND NOT EXISTS (
        SELECT 1 FROM raw_days r
        WHERE r.server_id = lsd.server_id AND r.library_id = lsd.library_id AND r.day = lsd.day
      )
    ON CONFLICT (server_id, library_id, snapshot_time) DO NOTHING
  `);
  return result.rowCount ?? 0;
}

/**
 * Writes days from the given one on back as raw snapshots, for a job that adds old rows for one
 * library and has to see which days the others were seen on. The refresh after it makes sure of
 * them once more. The retention policy drops the restored rows again.
 */
export async function restoreExpiredSnapshots(
  from: Date,
  onWindow: () => Promise<void>
): Promise<number> {
  let restored = 0;
  for (let start = from.getTime(); start < Date.now(); start += RESTORE_WINDOW_DAYS * DAY_MS) {
    const end = new Date(start + RESTORE_WINDOW_DAYS * DAY_MS);
    restored += await writeBackStoredDays(new Date(start), end);
    await onWindow();
  }
  return restored;
}
