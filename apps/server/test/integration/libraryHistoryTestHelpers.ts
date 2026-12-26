/**
 * A year of recorded library history as a long-running install has it, shared by the suites that
 * check nothing deletes it: every day is in library_stats_daily, and the raw snapshots behind the
 * days past 90 are gone.
 */

import { vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestServer } from '@tracearr/test-utils/factories';
import { createRawPgClient, db } from '../../src/db/client.js';
import { libraryItems } from '../../src/db/schema.js';
import { retentionScheduled } from './libraryTrimTestHelpers.js';

export const RECORDED_DAYS = 399;
const DAY_MS = 86_400_000;

export const utcDay = (daysAgo: number) =>
  new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - daysAgo * DAY_MS);

const isoDay = (daysAgo: number) => utcDay(daysAgo).toISOString();

/** Writes days straight into what library_stats_daily has stored, as its refreshes did over time */
export async function storeDays(columns: string, select: string): Promise<void> {
  const { rows } = await db.execute(sql`
    SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) AS name
    FROM timescaledb_information.continuous_aggregates WHERE view_name = 'library_stats_daily'
  `);
  await db.execute(
    sql.raw(`INSERT INTO ${(rows[0] as { name: string }).name} (${columns}) ${select}`)
  );
}

/**
 * Two libraries seen daily, of which `gone` has been deleted since and `kept` still has its items.
 * Fewer recent days leave out the ones between them and the expired ones: each is a chunk to make.
 */
export async function recordedHistory(days = RECORDED_DAYS, recentDays = 90): Promise<string> {
  await db.execute(
    sql`SELECT drop_chunks('library_snapshots', older_than => now() + INTERVAL '2 days')`
  );
  // A view an earlier test put in place came with a refresh policy that runs right away, and two
  // refreshes of one view at a time fail
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_refresh_continuous_aggregate'
  `);
  await vi.waitFor(
    () => db.execute(sql`CALL refresh_continuous_aggregate('library_stats_daily', NULL, NULL)`),
    10_000
  );
  const { id } = await createTestServer({ type: 'jellyfin' });
  await db.insert(libraryItems).values(
    [0, days].map((age) => ({
      serverId: id,
      libraryId: 'kept',
      ratingKey: `item-${age}`,
      title: `Item ${age}`,
      mediaType: 'movie',
      fileSize: 1_000_000_000,
      createdAt: utcDay(age),
    }))
  );
  await db.execute(sql`
    INSERT INTO library_snapshots
      (server_id, library_id, snapshot_time, item_count, total_size, movie_count, count_4k,
       count_8k, music_count, count_high_quality, version_count)
    SELECT ${id}::uuid, library, ${isoDay(0)}::timestamptz - d * INTERVAL '1 day' + INTERVAL '3 hours',
           1000 - d, (1000 - d) * 1000000000::bigint, 1000 - d, 500 - d, 5, 3, 900 - d, 2000 - d
    FROM generate_series(1, ${recentDays}::int) d, unnest(ARRAY['kept', 'gone']) library
  `);
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily', NULL, ${isoDay(0)}::timestamptz)`
  );
  // TimescaleDB logs the days whose raw chunks it drops as due for a refresh, which would empty them
  await db.execute(sql`
    INSERT INTO _timescaledb_catalog.continuous_aggs_materialization_invalidation_log
      (materialization_id, lowest_modified_value, greatest_modified_value)
    SELECT h.id, extract(epoch FROM ${isoDay(days)}::timestamptz)::bigint * 1000000,
      extract(epoch FROM ${isoDay(90)}::timestamptz)::bigint * 1000000 - 1
    FROM _timescaledb_catalog.hypertable h
    JOIN timescaledb_information.continuous_aggregates a ON a.materialization_hypertable_name = h.table_name
    WHERE a.view_name = 'library_stats_daily'
  `);
  await storeDays(
    `day, server_id, library_id, total_items, total_size_bytes, movie_count, episode_count,
     show_count, music_count, count_8k, count_4k, count_1440p, count_1080p, count_720p, count_480p,
     count_sd, count_high_quality, version_count`,
    `SELECT '${isoDay(0)}'::timestamptz - d * INTERVAL '1 day', '${id}', library, 1000 - d,
       (1000 - d) * 1000000000::bigint, 1000 - d, 0, 0, 3, 5, 500 - d, 0, 0, 0, 0, 0, 900 - d, 2000 - d
     FROM generate_series(91, ${days}) d, unnest(ARRAY['kept', 'gone']) library`
  );
  return id;
}

/** Every completed day of a server as the charts read it, whole rows so that no column goes unseen */
export async function recordedDays(serverId: string): Promise<Record<string, unknown>[]> {
  const result = await db.execute(sql`
    SELECT * FROM library_stats_daily
    WHERE server_id = ${serverId}::uuid AND day < ${utcDay(0).toISOString()}::timestamptz
    ORDER BY library_id, day
  `);
  return result.rows as Record<string, unknown>[];
}

/** What TimescaleDB does on its own once a day, unless the policy is switched off */
export async function runCleanupIfOn(): Promise<void> {
  if (!(await retentionScheduled())) return;
  const result = await db.execute(sql`
    SELECT job_id FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
  await db.execute(sql.raw(`CALL run_job(${(result.rows[0] as { job_id: number }).job_id})`));
}

export async function rawSnapshotsPastRetention(): Promise<number> {
  // show_chunks fails on a chunk that someone drops at that moment
  const result = await db.execute(sql`
    SELECT count(*)::int AS chunks FROM timescaledb_information.chunks
    WHERE hypertable_name = 'library_snapshots' AND range_end <= now() - INTERVAL '90 days'
  `);
  return (result.rows[0] as { chunks: number }).chunks;
}

const openBackups: ReturnType<typeof createRawPgClient>[] = [];

/** For a test that failed before it ended its backup, which would block the reset of every later one */
export async function endBackups(): Promise<void> {
  await Promise.all(openBackups.splice(0).map((backup) => backup.end()));
}

/** Starts what pg_dump holds until it is done, a read lock on every table, and returns its end */
export async function startBackup(): Promise<() => Promise<void>> {
  const backup = createRawPgClient('test-backup');
  openBackups.push(backup);
  await backup.connect();
  await backup.query('BEGIN');
  await backup.query(`
    DO $$ DECLARE t regclass; BEGIN
      FOR t IN SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND (n.nspname = 'public' OR n.nspname LIKE '\\_timescaledb%')
      LOOP EXECUTE format('LOCK TABLE ONLY %s IN ACCESS SHARE MODE', t); END LOOP;
    END $$
  `);
  return () => backup.end();
}

/**
 * The longest in ms that anyone stood in line to lock readers out, until it was stopped. Everyone
 * who comes to read meanwhile waits behind that. Postgres times it, so a busy machine adds little.
 */
export function watchLockQueue(): () => Promise<number> {
  let longest = 0;
  let stopped = false;
  const watching = (async () => {
    while (!stopped) {
      const { rows } = await db.execute(sql`
        SELECT COALESCE(MAX(EXTRACT(epoch FROM clock_timestamp() - waitstart)) * 1000, 0)::int AS ms
        FROM pg_locks
        WHERE NOT granted AND mode = 'AccessExclusiveLock'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `);
      longest = Math.max(longest, (rows[0] as { ms: number }).ms);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  return async () => {
    stopped = true;
    await watching;
    return longest;
  };
}

/** The slowest answer in ms that pages reading these tables and views got until it was stopped */
export function readPages(...relations: string[]): () => Promise<number> {
  let slowest = 0;
  let stopped = false;
  const reading = (async () => {
    while (!stopped) {
      for (const relation of relations) {
        const startedAt = Date.now();
        await db.execute(sql`SELECT count(*) FROM ${sql.identifier(relation)}`);
        slowest = Math.max(slowest, Date.now() - startedAt);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  return async () => {
    stopped = true;
    await reading;
    return slowest;
  };
}

/** library_stats_daily as releases before the 8K and version columns had it, with its days */
export async function asOlderRelease(): Promise<void> {
  const columns =
    'day, server_id, library_id, total_items, total_size_bytes, movie_count, episode_count, show_count, count_4k, count_1080p, count_720p, count_sd';
  await db.execute(
    sql`CREATE TABLE recorded_by_older_release AS SELECT * FROM library_stats_daily`
  );
  await db.execute(sql`DROP MATERIALIZED VIEW library_stats_daily`);
  await db.execute(sql`
    CREATE MATERIALIZED VIEW library_stats_daily
    WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
    SELECT time_bucket('1 day', snapshot_time) AS day, server_id, library_id,
      MAX(item_count) AS total_items, MAX(total_size) AS total_size_bytes,
      MAX(movie_count) AS movie_count, MAX(episode_count) AS episode_count,
      MAX(show_count) AS show_count, MAX(count_4k) AS count_4k, MAX(count_1080p) AS count_1080p,
      MAX(count_720p) AS count_720p, MAX(count_sd) AS count_sd
    FROM library_snapshots GROUP BY day, server_id, library_id
    WITH NO DATA
  `);
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily', ${isoDay(85)}::timestamptz, ${isoDay(0)}::timestamptz)`
  );
  await storeDays(
    columns,
    `SELECT ${columns} FROM recorded_by_older_release WHERE day < '${isoDay(85)}'`
  );
  await db.execute(sql`DROP TABLE recorded_by_older_release`);
}
