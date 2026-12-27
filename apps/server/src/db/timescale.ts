/**
 * TimescaleDB initialization and setup
 *
 * This module ensures TimescaleDB features are properly configured for the sessions table.
 * It runs on every server startup and is idempotent - safe to run multiple times.
 */

import { ADVISORY_LOCKS } from './advisoryLocks.js';
import { createRawPgClient, db, recreatePool, type Executor } from './client.js';
import { sql, type SQL } from 'drizzle-orm';
import type pg from 'pg';
import { PRIMARY_MEDIA_TYPES_SQL_LITERAL } from '../constants/mediaTypes.js';
import { RESTORE_WINDOW_DAYS, writeBackStoredDays } from './librarySnapshots.js';
import { paceAfter } from '../utils/pacing.js';
import { countedSession, countedSessionSql, floorToUtcDay } from './sessions/rules.js';
import {
  isPlausibleLibraryDate,
  LIBRARY_DATE_FLOOR,
  LIBRARY_DATE_FLOOR_YEAR,
} from '../utils/libraryDates.js';

/**
 * Schema version for continuous aggregate definitions.
 * INCREMENT THIS when any continuous aggregate WHERE clause or structure changes.
 * This triggers automatic rebuild of all aggregates on next server startup.
 * library_stats_daily is only replaced once the new view holds the values of the old one, so a
 * column of it whose meaning changes needs a new name.
 *
 * Version history:
 * - 1: Initial version (no media_type filtering)
 * - 2: Added media_type IN ('movie', 'episode') filter to all aggregates
 * - 3: Added daily_bandwidth_by_user aggregate for bandwidth analytics
 * - 4: Added library_stats_daily and content_quality_daily aggregates for library statistics
 * - 5: Added music_count to library_stats_daily for /growth route optimization
 * - 6: Removed unused aggregates (daily_plays_by_user, daily_plays_by_server,
 *      daily_stats_summary, hourly_concurrent_streams) - no routes query them
 * - 7: Added materialized_only=false to all aggregates, removed toolkit/fallback split
 *      (no toolkit hyperfunctions were actually used)
 * - 8: Fixed plays calculation in content_engagement_summary to align with 85% "watched"
 * - 9: Added max_progress_ms to daily_content_engagement for progress-based completion detection.
 *      Duration-based completion undercounted episodes/plays for users who skip intros/credits.
 * - 10: Fixed top_shows_by_engagement.unique_viewers to count distinct people (server_users.user_id)
 *       instead of distinct server accounts, so a merged person watching a show from two accounts
 *       counts once - matching the date-filtered /shows path, which already counted by user_id.
 * - 11: Added media identity: media_id/show_media_id on daily_content_engagement and
 *       content_engagement_summary, plus the user_media_plays_daily aggregate.
 * - 12: Added any_watched to user_media_plays_daily and a show_media_id index.
 * - 13: No aggregate definition change. Bumped to trigger a full historical
 *       backfill after the episode->show linkage fix (media.show_media_id was
 *       null for every episode, so user_media_plays_daily rows materialized
 *       before the fix carry a null show_media_id baked in). The migration
 *       repairs media/sessions, but only a full aggregate recompute picks up
 *       the correction for rows outside the refresh policy's 7-day window.
 * - 14: Added count_high_quality and version_count (multi-version rollups) to
 *       library_stats_daily and content_quality_daily. Resolution buckets in
 *       source snapshots are overlapping from this version on.
 * - 15: Migration 0096 repoints sessions onto the surviving account when it
 *       repairs a legacy plex owner. Every per-user aggregate groups by
 *       server_user_id, so buckets materialized before the repair still credit
 *       the deleted account.
 * - 16: Added count_8k, count_1440p and count_480p to library_stats_daily and
 *       content_quality_daily; every resolution tier has its own bucket.
 * - 17: user_media_plays_daily is grouped by resume chain (chain_id) and the
 *       plays count became a counted flag. A chain counts when any segment
 *       passes the 120s gate, once, instead of only when its head does.
 * - 18: A session counts toward plays and watch time when it passes the 120s
 *       gate or is marked watched, so short tracks played to the end count.
 */
export const AGGREGATE_SCHEMA_VERSION = 18;

/** Config for a continuous aggregate view */
interface AggregateDefinition {
  name: string;
  sql: string;
  refreshPolicy: {
    startOffset: string;
    endOffset: string;
    scheduleInterval: string;
  };
}

/**
 * All continuous aggregate definitions.
 *
 * Note: Removed unused aggregates in v6:
 * - daily_plays_by_user (no route queries it - routes use raw sessions)
 * - daily_plays_by_server (no route queries it - routes use raw sessions)
 * - daily_stats_summary (no route queries it - dashboard uses prepared statements)
 * - hourly_concurrent_streams (no route queries it - /stats/concurrent queries raw)
 */
function getAggregateDefinitions(): AggregateDefinition[] {
  const mediaFilter = PRIMARY_MEDIA_TYPES_SQL_LITERAL;

  return [
    {
      // Used by: /stats/engagement, /stats/me, /library/top-movies, /library/top-shows
      name: 'daily_content_engagement',
      sql: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS daily_content_engagement
        WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
        SELECT
          time_bucket('1 day', started_at) AS day,
          server_user_id,
          rating_key,
          MAX(media_title) AS media_title,
          MAX(grandparent_title) AS show_title,
          MAX(media_type) AS media_type,
          MAX(total_duration_ms) AS content_duration_ms,
          MAX(thumb_path) AS thumb_path,
          MAX(server_id::text)::uuid AS server_id,
          MAX(media_id::text)::uuid AS media_id,
          MAX(show_media_id::text)::uuid AS show_media_id,
          MAX(season_number) AS season_number,
          MAX(episode_number) AS episode_number,
          MAX(year) AS year,
          SUM(CASE WHEN ${countedSession()} THEN duration_ms ELSE 0 END) AS watched_ms,
          MAX(CASE WHEN ${countedSession()} THEN progress_ms ELSE NULL END) AS max_progress_ms,
          COUNT(*) FILTER (WHERE ${countedSession()}) AS valid_session_count,
          COUNT(*) AS total_session_count,
          BOOL_OR(watched) AS any_marked_watched
        FROM sessions
        WHERE rating_key IS NOT NULL
          AND total_duration_ms > 0
          AND ${mediaFilter}
        GROUP BY day, server_user_id, rating_key
        WITH NO DATA
      `,
      refreshPolicy: {
        startOffset: '7 days',
        endOffset: '1 hour',
        scheduleInterval: '15 minutes',
      },
    },
    {
      // Identity-aware plays: one row per user, media, resume chain and UTC day.
      // Readers count DISTINCT chain_id FILTER (WHERE counted); a chain that
      // crosses UTC midnight is two rows and one play.
      name: 'user_media_plays_daily',
      sql: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS user_media_plays_daily
        WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
        SELECT
          time_bucket('1 day', started_at) AS day,
          server_user_id,
          server_id,
          media_id,
          COALESCE(reference_id, id) AS chain_id,
          MAX(show_media_id::text)::uuid AS show_media_id,
          MAX(media_type) AS media_type,
          BOOL_OR(${countedSession()}) AS counted,
          SUM(CASE WHEN ${countedSession()} THEN duration_ms ELSE 0 END) AS watched_ms,
          MAX(progress_ms) AS max_progress_ms,
          MAX(total_duration_ms) AS content_duration_ms,
          BOOL_OR(watched) AS any_watched
        FROM sessions
        WHERE media_id IS NOT NULL
        GROUP BY day, server_user_id, server_id, media_id, COALESCE(reference_id, id)
        WITH NO DATA
      `,
      refreshPolicy: {
        startOffset: '7 days',
        endOffset: '1 hour',
        scheduleInterval: '15 minutes',
      },
    },
    {
      // Used by: /bandwidth/*
      name: 'daily_bandwidth_by_user',
      sql: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS daily_bandwidth_by_user
        WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
        SELECT
          time_bucket('1 day', started_at) AS day,
          server_id,
          server_user_id,
          COUNT(*) AS session_count,
          -- Store the product of bitrate * duration for accurate bandwidth calculation
          -- Formula: SUM(bitrate * duration_ms) / 8 / 1000 = total megabytes transferred
          SUM(COALESCE(bitrate, 0)::bigint * COALESCE(duration_ms, 0)::bigint) AS total_bits_ms,
          AVG(COALESCE(bitrate, 0))::BIGINT AS avg_bitrate,
          MAX(COALESCE(bitrate, 0)) AS peak_bitrate,
          SUM(COALESCE(duration_ms, 0)) AS total_duration_ms
        FROM sessions
        WHERE started_at IS NOT NULL
        GROUP BY day, server_id, server_user_id
        WITH NO DATA
      `,
      refreshPolicy: {
        startOffset: '3 days',
        endOffset: '1 hour',
        scheduleInterval: '1 hour',
      },
    },
    // Library Statistics Aggregates (from library_snapshots hypertable)
    {
      // Used by: /library/growth, /library/quality, /library/storage
      name: 'library_stats_daily',
      // Use MAX() not SUM() - multiple snapshots per day represent the same library state
      // If a library has 1000 items and 3 snapshots exist, SUM would incorrectly produce 3000
      sql: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS library_stats_daily
        WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
        SELECT
          time_bucket('1 day', snapshot_time) AS day,
          server_id,
          library_id,
          MAX(item_count) AS total_items,
          MAX(total_size) AS total_size_bytes,
          MAX(movie_count) AS movie_count,
          MAX(episode_count) AS episode_count,
          MAX(show_count) AS show_count,
          MAX(music_count) AS music_count,
          MAX(count_8k) AS count_8k,
          MAX(count_4k) AS count_4k,
          MAX(count_1440p) AS count_1440p,
          MAX(count_1080p) AS count_1080p,
          MAX(count_720p) AS count_720p,
          MAX(count_480p) AS count_480p,
          MAX(count_sd) AS count_sd,
          MAX(count_high_quality) AS count_high_quality,
          MAX(version_count) AS version_count
        FROM library_snapshots
        GROUP BY day, server_id, library_id
        WITH NO DATA
      `,
      refreshPolicy: {
        startOffset: '7 days',
        endOffset: '1 hour',
        scheduleInterval: '1 hour',
      },
    },
    {
      // Used by: internal/future - tracks quality distribution evolution over time
      name: 'content_quality_daily',
      // Server-level quality and codec metrics for tracking quality evolution over time
      // Use MAX() not SUM() - multiple intra-day snapshots represent the same server state
      sql: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS content_quality_daily
        WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
        SELECT
          time_bucket('1 day', snapshot_time) AS day,
          server_id,
          MAX(item_count) AS total_items,
          MAX(count_8k) AS count_8k,
          MAX(count_4k) AS count_4k,
          MAX(count_1440p) AS count_1440p,
          MAX(count_1080p) AS count_1080p,
          MAX(count_720p) AS count_720p,
          MAX(count_480p) AS count_480p,
          MAX(count_sd) AS count_sd,
          MAX(hevc_count) AS hevc_count,
          MAX(h264_count) AS h264_count,
          MAX(av1_count) AS av1_count,
          MAX(count_high_quality) AS count_high_quality,
          MAX(version_count) AS version_count
        FROM library_snapshots
        GROUP BY day, server_id
        WITH NO DATA
      `,
      refreshPolicy: {
        startOffset: '7 days',
        endOffset: '1 hour',
        scheduleInterval: '1 hour',
      },
    },
  ];
}

/**
 * Check if a continuous aggregate exists
 */
async function continuousAggregateExists(name: string): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT 1 FROM timescaledb_information.continuous_aggregates
      WHERE view_name = ${name}
    `);
    return result.rows.length > 0;
  } catch {
    return false;
  }
}

// Library aggregates that require library_snapshots to be a hypertable
export const LIBRARY_AGGREGATES = ['library_stats_daily', 'content_quality_daily'];

export const LIBRARY_SNAPSHOT_RETENTION_DAYS = 90;

/**
 * library_stats_daily is the only place that has the days whose raw snapshots expired, so a
 * rebuild fills this view beside it and puts it in its place once it has them all. While it
 * exists, a rebuild is unfinished.
 */
const LIBRARY_STATS_NEXT = 'library_stats_daily_next';

/**
 * Create a single continuous aggregate from its definition.
 *
 * Note: We check existence before creating because TimescaleDB's
 * CREATE MATERIALIZED VIEW IF NOT EXISTS doesn't work properly with
 * continuous aggregates - it throws "invalid continuous aggregate view"
 * instead of being a no-op when the view already exists.
 */
async function createAggregate(def: AggregateDefinition, skipLibraryInit = false): Promise<void> {
  // Check if aggregate already exists - skip if so
  const exists = await continuousAggregateExists(def.name);
  if (exists) {
    return;
  }

  // Library aggregates require library_snapshots to be a hypertable
  // skipLibraryInit prevents infinite recursion: createAggregate -> initLibrarySnapshotsHypertable -> createLibraryAggregates -> createAggregate
  if (LIBRARY_AGGREGATES.includes(def.name) && !skipLibraryInit) {
    await initLibrarySnapshotsHypertable();
  }

  try {
    await db.execute(sql.raw(def.sql));
  } catch (error) {
    console.error(`[TimescaleDB] Failed to create aggregate ${def.name}:`, error);
    throw error;
  }
}

/**
 * Add refresh policy for a single aggregate. A new one first runs an hour later: TimescaleDB would
 * start it at once, and then refuses the refresh of the whole history that follows a new view. Until
 * a view has stored something it reads everything from the raw rows.
 */
async function addRefreshPolicy(
  def: AggregateDefinition,
  executor: Pick<typeof db, 'execute'> = db
): Promise<void> {
  await executor.execute(
    sql.raw(`
    WITH policy AS MATERIALIZED (
      SELECT add_continuous_aggregate_policy('${def.name}',
        start_offset => INTERVAL '${def.refreshPolicy.startOffset}',
        end_offset => INTERVAL '${def.refreshPolicy.endOffset}',
        schedule_interval => INTERVAL '${def.refreshPolicy.scheduleInterval}',
        if_not_exists => true
      ) AS id
    )
    SELECT alter_job(id, next_start => now() + INTERVAL '1 hour') FROM policy WHERE id > 0
  `)
  );
}

export interface TimescaleStatus {
  extensionInstalled: boolean;
  sessionsIsHypertable: boolean;
  compressionEnabled: boolean;
  continuousAggregates: string[];
  chunkCount: number;
}

/**
 * Check if TimescaleDB extension is available
 */
async function isTimescaleInstalled(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'
      ) as installed
    `);
    return (result.rows[0] as { installed: boolean })?.installed ?? false;
  } catch {
    return false;
  }
}

/**
 * Check if sessions table is already a hypertable
 */
async function isSessionsHypertable(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM timescaledb_information.hypertables
        WHERE hypertable_name = 'sessions'
      ) as is_hypertable
    `);
    return (result.rows[0] as { is_hypertable: boolean })?.is_hypertable ?? false;
  } catch {
    // If timescaledb_information doesn't exist, extension isn't installed
    return false;
  }
}

/**
 * Get list of existing continuous aggregates
 */
async function getContinuousAggregates(): Promise<string[]> {
  try {
    const result = await db.execute(sql`
      SELECT view_name
      FROM timescaledb_information.continuous_aggregates
      WHERE hypertable_name = 'sessions'
    `);
    return (result.rows as { view_name: string }[]).map((r) => r.view_name);
  } catch {
    return [];
  }
}

/**
 * Get list of existing continuous aggregates for library_snapshots
 */
async function getLibrarySnapshotAggregates(): Promise<string[]> {
  try {
    const result = await db.execute(sql`
      SELECT view_name
      FROM timescaledb_information.continuous_aggregates
      WHERE hypertable_name = 'library_snapshots'
    `);
    return (result.rows as { view_name: string }[]).map((r) => r.view_name);
  } catch {
    return [];
  }
}

/**
 * Check if a materialized view exists (regardless of type)
 */
async function materializedViewExists(viewName: string): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM pg_matviews WHERE matviewname = ${viewName}
      ) as exists
    `);
    return (result.rows[0] as { exists: boolean })?.exists ?? false;
  } catch {
    return false;
  }
}

/**
 * Drop a materialized view if it exists and is NOT a continuous aggregate.
 * This is used to replace regular materialized views created by migrations
 * with TimescaleDB continuous aggregates.
 */
async function dropRegularMaterializedViewIfExists(
  viewName: string,
  continuousAggregates: string[]
): Promise<boolean> {
  // Explicit allow-list validation (defense-in-depth)
  const allowedViews = [
    'daily_plays_by_user',
    'daily_plays_by_server',
    'daily_stats_summary',
    'hourly_concurrent_streams',
    'daily_content_engagement',
    'user_media_plays_daily',
    'daily_bandwidth_by_user',
    'library_stats_daily',
    'content_quality_daily',
  ];

  if (!allowedViews.includes(viewName)) {
    console.warn(`Attempted to drop unexpected view: ${viewName}`);
    return false;
  }

  // Don't drop if it's already a continuous aggregate
  if (continuousAggregates.includes(viewName)) {
    return false;
  }

  // Check if it exists as a regular materialized view
  const exists = await materializedViewExists(viewName);
  if (!exists) {
    return false;
  }

  // Drop it so we can recreate as continuous aggregate
  // Use CASCADE to drop dependent views (they'll be recreated by createContinuousAggregates)
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS ${sql.identifier(viewName)} CASCADE`);
  return true;
}

/**
 * Check if compression is enabled on sessions
 */
async function isCompressionEnabled(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT compression_enabled
      FROM timescaledb_information.hypertables
      WHERE hypertable_name = 'sessions'
    `);
    return (result.rows[0] as { compression_enabled: boolean })?.compression_enabled ?? false;
  } catch {
    return false;
  }
}

/**
 * Check if compression orderby settings are correct
 * Returns true if orderby is explicitly set (not auto-detected)

 */
async function isCompressionOrderbyCorrect(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT attname, orderby_column_index
      FROM timescaledb_information.compression_settings
      WHERE hypertable_name = 'sessions'
        AND orderby_column_index IS NOT NULL
      ORDER BY orderby_column_index
    `);

    // If no rows have orderby set, TimescaleDB will auto-detect (causes 32-column error)
    if (result.rows.length === 0) {
      return false;
    }

    // Check that started_at is the first orderby column
    const firstOrderby = (result.rows[0] as { attname: string })?.attname;
    return firstOrderby === 'started_at';
  } catch {
    return false;
  }
}

/**
 * Update compression settings to fix orderby column limit issue
 * This is safe to run even if compression is already enabled
 */
async function fixCompressionSettings(): Promise<void> {
  console.log('[TimescaleDB] Fixing compression settings (orderby column limit issue)...');

  // Check for existing compressed chunks that may have old settings
  const compressedResult = await db.execute(sql`
    SELECT COUNT(*)::int as count
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions' AND is_compressed = true
  `);
  const compressedCount = (compressedResult.rows[0] as { count: number })?.count ?? 0;

  if (compressedCount > 0) {
    console.warn(
      `[TimescaleDB] Warning: ${compressedCount} compressed chunks exist with old settings. ` +
        'New chunks will use correct settings. If you see compression errors for old chunks, ' +
        "run: SELECT decompress_chunk(c) FROM show_chunks('sessions') c WHERE is_compressed;"
    );
  }

  // Remove existing policy first
  await db.execute(sql`
    SELECT remove_compression_policy('sessions', if_exists => true)
  `);

  // Update compression settings with explicit orderby
  await db.execute(sql`
    ALTER TABLE sessions SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'server_user_id, server_id',
      timescaledb.compress_orderby = 'started_at DESC, id'
    )
  `);

  // Re-add compression policy
  await db.execute(sql`
    SELECT add_compression_policy('sessions', INTERVAL '7 days', if_not_exists => true)
  `);

  console.log('[TimescaleDB] Compression settings fixed successfully');
}

/**
 * Get chunk count for sessions hypertable
 */
async function getChunkCount(): Promise<number> {
  try {
    const result = await db.execute(sql`
      SELECT count(*)::int as count
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'sessions'
    `);
    return (result.rows[0] as { count: number })?.count ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Ensure the timescale_metadata table exists for storing schema version
 */
async function ensureMetadataTable(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS timescale_metadata (
      key VARCHAR(255) PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function writeMetadata(
  key: string,
  value: string,
  executor: Pick<typeof db, 'execute'> = db
): Promise<void> {
  await ensureMetadataTable();
  await executor.execute(sql`
    INSERT INTO timescale_metadata (key, value, updated_at)
    VALUES (${key}, ${value}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
  `);
}

/**
 * Get the stored aggregate schema version
 * Returns 0 if no version is stored (first run or legacy install)
 */
async function getStoredSchemaVersion(): Promise<number> {
  try {
    await ensureMetadataTable();
    const result = await db.execute(sql`
      SELECT value FROM timescale_metadata WHERE key = 'aggregate_schema_version'
    `);
    const value = (result.rows[0] as { value: string })?.value;
    return value ? parseInt(value, 10) : 0;
  } catch {
    return 0;
  }
}

/**
 * Store the current aggregate schema version
 */
async function setStoredSchemaVersion(version: number): Promise<void> {
  await writeMetadata('aggregate_schema_version', version.toString());
}

const BACKFILL_MARKER_KEY = 'aggregate_backfill_pending';

export interface AggregateBackfillMarker {
  targetVersion: number;
  startedAt: string;
  /** Set while the background refresh of a startup has it in hand: from its setup until it gives up */
  startup?: boolean;
  /** Set once the plays are all refreshed: whoever finishes the library history is done with it */
  onlyLibraryLeft?: boolean;
}

/**
 * Get the pending aggregate backfill marker, if any.
 * Present when a version-mismatch DDL rebuild has run but the full historical
 * refresh (safeFullRefreshAllAggregates) hasn't completed successfully yet.
 */
export async function getBackfillMarker(): Promise<AggregateBackfillMarker | null> {
  try {
    await ensureMetadataTable();
    const result = await db.execute(sql`
      SELECT value FROM timescale_metadata WHERE key = ${BACKFILL_MARKER_KEY}
    `);
    const value = (result.rows[0] as { value: string } | undefined)?.value;
    if (!value) return null;
    return JSON.parse(value) as AggregateBackfillMarker;
  } catch {
    return null;
  }
}

// Resumable only if the marker already targets this exact version and every expected aggregate view is present; otherwise the views may still be shaped for the old version and need a real rebuild.
export function shouldResumeBackfillInsteadOfRebuild(
  marker: AggregateBackfillMarker | null,
  targetVersion: number,
  missingAggregateCount: number
): boolean {
  return marker !== null && marker.targetVersion === targetVersion && missingAggregateCount === 0;
}

async function setBackfillMarker(
  targetVersion: number,
  startup: boolean,
  executor: Pick<typeof db, 'execute'> = db
): Promise<void> {
  const marker: AggregateBackfillMarker = {
    targetVersion,
    startedAt: new Date().toISOString(),
    startup,
  };
  await writeMetadata(BACKFILL_MARKER_KEY, JSON.stringify(marker), executor);
}

/** Changes the marker if there is one. */
async function updateBackfillMarker(
  change: Partial<AggregateBackfillMarker>,
  executor: Pick<typeof db, 'execute'> = db
): Promise<void> {
  await ensureMetadataTable();
  await executor.execute(sql`
    UPDATE timescale_metadata
    SET value = (value::jsonb || ${JSON.stringify(change)}::jsonb)::text, updated_at = NOW()
    WHERE key = ${BACKFILL_MARKER_KEY}
  `);
}

async function clearBackfillMarker(): Promise<void> {
  await db.execute(sql`
    DELETE FROM timescale_metadata WHERE key = ${BACKFILL_MARKER_KEY}
  `);
}

/**
 * Convert sessions table to hypertable
 * This is idempotent - if_not_exists ensures it won't fail if already a hypertable
 */
async function convertToHypertable(): Promise<void> {
  // First, we need to handle the primary key change
  // TimescaleDB requires the partition column (started_at) in the primary key

  // Check if we need to modify the primary key
  const pkResult = await db.execute(sql`
    SELECT constraint_name
    FROM information_schema.table_constraints
    WHERE table_name = 'sessions'
    AND constraint_type = 'PRIMARY KEY'
  `);

  const pkName = (pkResult.rows[0] as { constraint_name: string })?.constraint_name;

  // Check if started_at is already in the primary key
  const pkColsResult = await db.execute(sql`
    SELECT column_name
    FROM information_schema.key_column_usage
    WHERE table_name = 'sessions'
    AND constraint_name = ${pkName}
  `);

  const pkColumns = (pkColsResult.rows as { column_name: string }[]).map((r) => r.column_name);

  if (!pkColumns.includes('started_at')) {
    // Need to modify primary key for hypertable conversion

    // Drop FK constraint from automation_runs if it exists. The constraint keeps its
    // pre-rename name: migrations 0000-0089 create it under that name on fresh installs.
    await db.execute(sql`
      ALTER TABLE "automation_runs" DROP CONSTRAINT IF EXISTS "violations_session_id_sessions_id_fk"
    `);

    // Drop existing primary key
    // Note: pkName comes from pg_catalog query, validated as identifier
    if (pkName && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(pkName)) {
      await db.execute(
        sql`ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS ${sql.identifier(pkName)}`
      );
    }

    // Add composite primary key
    await db.execute(sql`
      ALTER TABLE "sessions" ADD PRIMARY KEY ("id", "started_at")
    `);

    // Add index for run session lookup (since we can't have FK to hypertable)
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS "automation_runs_session_lookup_idx" ON "automation_runs" ("session_id")
    `);
  }

  // Convert to hypertable. 30-day chunks keep chunk fan-out low: at observed
  // volumes even large installs stay well under a million rows per chunk, while
  // the poller's 7-day-bounded lookups still exclude by time.
  await db.execute(sql`
    SELECT create_hypertable('sessions', 'started_at',
      chunk_time_interval => INTERVAL '30 days',
      migrate_data => true,
      if_not_exists => true
    )
  `);

  // create_hypertable builds this default index; idx_sessions_time_play_id
  // already leads with started_at DESC
  await db.execute(sql`DROP INDEX IF EXISTS sessions_started_at_idx`);

  // Create expression indexes for COALESCE(reference_id, id) pattern
  // This pattern is used throughout the codebase for play grouping
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_play_id
    ON sessions ((COALESCE(reference_id, id)))
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_time_play_id
    ON sessions (started_at DESC, (COALESCE(reference_id, id)))
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_user_play_id
    ON sessions (server_user_id, (COALESCE(reference_id, id)))
  `);
}

/**
 * Create partial indexes for common filtered queries
 * These reduce scan size by excluding irrelevant rows
 */
async function createPartialIndexes(): Promise<void> {
  // Partial index for geo queries (excludes NULL rows - ~20% savings)
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_geo_partial
    ON sessions (geo_lat, geo_lon, started_at DESC)
    WHERE geo_lat IS NOT NULL AND geo_lon IS NOT NULL
  `);

  // The two unacked partials predate the runs table: diagnostics are all unacked
  // and outnumber violations 20:1, so the predicate stopped selecting anything and
  // the planner abandoned them. The alias partial in schema.ts serves both reads.
  await db.execute(sql`DROP INDEX IF EXISTS idx_automation_runs_unacked_partial`);
  await db.execute(sql`DROP INDEX IF EXISTS idx_automation_runs_unacked_list`);

  // idx_sessions_active_partial removed - live "now playing" reads come from the
  // Redis cache, and violations detail reads its sessions by id through
  // sessions_pkey

  // Partial index for the stale-session sweep: open rows only, so the
  // sweep's lastSeenAt filter never seq-scans the current 30-day chunk
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_open_last_seen
    ON sessions (last_seen_at)
    WHERE stopped_at IS NULL
  `);

  // The dismissed-only index served a retention purge keyed on dismissed_at;
  // run retention filters on kind and finished_at, and no other read wants it
  await db.execute(sql`DROP INDEX IF EXISTS idx_automation_runs_dismissed_partial`);

  // Partial index for music track queries (artist, album lookups)
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_music_partial
    ON sessions (started_at DESC, artist_name, album_name)
    WHERE media_type = 'track'
  `);
}

/**
 * Create optimized indexes for top content queries
 * Time-prefixed indexes enable efficient time-filtered aggregations
 */
async function createContentIndexes(): Promise<void> {
  // idx_sessions_media_time removed - idx_sessions_top_content_covering leads with
  // the same started_at DESC and carries media_title/media_type, so it serves the
  // same time-range shapes

  // Time-prefixed index for show/episode queries (excludes NULLs)
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_show_time
    ON sessions (started_at DESC, grandparent_title, season_number, episode_number)
    WHERE grandparent_title IS NOT NULL
  `);

  // Covering index for top content query (includes frequently accessed columns)
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_top_content_covering
    ON sessions (started_at DESC, media_title, media_type)
    INCLUDE (duration_ms, server_user_id)
  `);

  // Device tracking index for device velocity rule
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_sessions_device_tracking
    ON sessions (server_user_id, started_at DESC, device_id, ip_address)
  `);
}

/**
 * Check if TimescaleDB Toolkit is installed
 */
async function isToolkitInstalled(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM pg_extension WHERE extname = 'timescaledb_toolkit'
      ) as installed
    `);
    return (result.rows[0] as { installed: boolean })?.installed ?? false;
  } catch {
    return false;
  }
}

/**
 * Check if TimescaleDB Toolkit is available to be installed on the system
 */
async function isToolkitAvailableOnSystem(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb_toolkit'
      ) as available
    `);
    return (result.rows[0] as { available: boolean })?.available ?? false;
  } catch {
    return false;
  }
}

/**
 * Create continuous aggregates for library statistics
 *
 * Library aggregates (library_stats_daily, content_quality_daily) use simple
 * MAX() aggregation and don't require HyperLogLog. They're created separately
 * from session aggregates and integrated into initLibrarySnapshotsHypertable.
 */
async function createLibraryAggregates(): Promise<void> {
  const definitions = getAggregateDefinitions();

  // Filter to library-specific aggregates (based on library_snapshots hypertable)
  const libraryAggregates = definitions.filter(
    (def) => def.name === 'library_stats_daily' || def.name === 'content_quality_daily'
  );

  // skipLibraryInit=true to prevent infinite recursion (we're already in library init)
  for (const def of libraryAggregates) {
    await createAggregate(def, true);
  }
}

/** Create continuous aggregates for dashboard performance */
async function createContinuousAggregates(): Promise<void> {
  const definitions = getAggregateDefinitions();

  // Drop old unused aggregates
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS daily_plays_by_platform CASCADE`);
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS daily_play_patterns CASCADE`);
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS hourly_play_patterns CASCADE`);

  for (const def of definitions) {
    await createAggregate(def);
  }
}

/** Set up refresh policies for continuous aggregates */
async function setupRefreshPolicies(): Promise<void> {
  const definitions = getAggregateDefinitions();
  for (const def of definitions) {
    await addRefreshPolicy(def);
  }
}

/**
 * Enable compression on sessions hypertable
 */
async function enableCompression(): Promise<void> {
  // Enable compression settings
  // Note: compress_orderby is explicitly set to avoid TimescaleDB auto-detecting
  // too many columns (>32), which fails with "cannot use more than 32 columns in an index"
  await db.execute(sql`
    ALTER TABLE sessions SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'server_user_id, server_id',
      timescaledb.compress_orderby = 'started_at DESC, id'
    )
  `);

  // Add compression policy (compress chunks older than 7 days)
  await db.execute(sql`
    SELECT add_compression_policy('sessions', INTERVAL '7 days', if_not_exists => true)
  `);
}

const COMPRESSION_POLICY_DEGRADED_KEY = 'sessions_compression_policy_degraded';

// The persisted flag in timescale_metadata stays the source of truth (it
// survives restarts and spans instances), but the health interval reads it
// every 10s and the healthy answer never changes on its own. Cache the
// healthy answer briefly; a local mark bypasses the cache entirely so the
// instance that broke the policy retries every tick until healed. The only
// cost is cross-instance heal latency moving from 10s to the TTL, against a
// compression job that fires every 12 hours.
const DEGRADED_CHECK_TTL_MS = 10 * 60 * 1000;
let degradedLocalHint = false;
let degradedCache: { value: boolean; checkedAt: number } | null = null;

export function _resetDegradedCacheForTests(): void {
  degradedLocalHint = false;
  degradedCache = null;
}

async function markCompressionPolicyDegraded(reason: string): Promise<void> {
  degradedLocalHint = true;
  degradedCache = null;
  try {
    await writeMetadata(COMPRESSION_POLICY_DEGRADED_KEY, reason);
  } catch (err) {
    console.error('[TimescaleDB] Failed to persist compression-policy-degraded flag:', err);
  }
}

async function clearCompressionPolicyDegraded(): Promise<void> {
  degradedLocalHint = false;
  degradedCache = { value: false, checkedAt: Date.now() };
  try {
    await db.execute(
      sql`DELETE FROM timescale_metadata WHERE key = ${COMPRESSION_POLICY_DEGRADED_KEY}`
    );
  } catch (err) {
    console.warn('[TimescaleDB] Failed to clear compression-policy-degraded flag:', err);
  }
}

/**
 * Whether a previous restore of the sessions compression policy failed and
 * hasn't self-healed yet. Persisted (not in-memory) so it survives a restart
 * and stays visible to every instance in a multi-instance deployment; the
 * healthy answer is cached in-process for DEGRADED_CHECK_TTL_MS so the
 * 10-second health interval doesn't re-ask the database.
 */
export async function isCompressionPolicyDegraded(): Promise<boolean> {
  if (degradedLocalHint) return true;
  if (degradedCache && Date.now() - degradedCache.checkedAt < DEGRADED_CHECK_TTL_MS) {
    return degradedCache.value;
  }
  try {
    await ensureMetadataTable();
    const result = await db.execute(
      sql`SELECT 1 FROM timescale_metadata WHERE key = ${COMPRESSION_POLICY_DEGRADED_KEY}`
    );
    const value = result.rows.length > 0;
    degradedCache = { value, checkedAt: Date.now() };
    return value;
  } catch {
    return false;
  }
}

async function addSessionsCompressionPolicy(): Promise<void> {
  await db.execute(
    sql`SELECT add_compression_policy('sessions', INTERVAL '7 days', if_not_exists => true)`
  );
}

/**
 * Periodically re-checked (from the DB health check interval in index.ts) to
 * retry restoring the sessions compression policy if a previous attempt left
 * it degraded. Self-heals a transient failure (e.g. the DB was briefly
 * unreachable right when withSessionsCompressionPaused tried to restore it)
 * without needing an operator to run the recovery command by hand.
 */
export async function retryDegradedCompressionPolicy(): Promise<void> {
  if (!(await isCompressionPolicyDegraded())) return;
  try {
    await addSessionsCompressionPolicy();
    console.log('[TimescaleDB] Sessions compression policy self-healed on retry');
    await clearCompressionPolicyDegraded();
  } catch (err) {
    console.warn('[TimescaleDB] Sessions compression policy still degraded, will retry:', err);
  }
}

export async function withSessionsCompressionPaused<T>(
  fn: () => Promise<T>,
  /** Delay before the single retry attempt. Overridable in tests to avoid a real sleep. */
  retryDelayMs = 5000
): Promise<T> {
  let paused = false;
  try {
    await db.execute(sql`SELECT remove_compression_policy('sessions', if_exists => true)`);
    paused = true;
    console.log('[TimescaleDB] Sessions compression policy paused');
  } catch (err) {
    console.warn(
      '[TimescaleDB] Could not pause sessions compression policy, proceeding without pause:',
      err
    );
  }

  try {
    return await fn();
  } finally {
    if (paused) {
      try {
        await addSessionsCompressionPolicy();
        console.log('[TimescaleDB] Sessions compression policy restored');
      } catch (err) {
        console.warn(
          `[TimescaleDB] Failed to restore sessions compression policy, retrying once in ${retryDelayMs}ms:`,
          err
        );
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        try {
          await addSessionsCompressionPolicy();
          console.log('[TimescaleDB] Sessions compression policy restored on retry');
        } catch (retryErr) {
          // Leaving the policy off means old chunks never compress. Mark it degraded so
          // retryDegradedCompressionPolicy (called from the DB health interval) keeps
          // retrying in the background, and surface a recovery command in case an
          // operator wants to run it by hand instead of waiting.
          console.error(
            '[TimescaleDB] CRITICAL: failed to restore sessions compression policy after a retry. ' +
              "Run: SELECT add_compression_policy('sessions', INTERVAL '7 days', if_not_exists => true)",
            retryErr
          );
          await markCompressionPolicyDegraded(
            retryErr instanceof Error ? retryErr.message : String(retryErr)
          );
        }
      }
    }
  }
}

export interface ChunkTimeRange {
  start: Date;
  end: Date;
}

/**
 * Time ranges of compressed sessions chunks, newest first. Empty when
 * TimescaleDB is absent or nothing is compressed yet. Callers window DML to
 * one range at a time so tuple decompression per transaction stays bounded
 * by a single chunk's segments.
 */
export async function getCompressedSessionChunkRanges(): Promise<ChunkTimeRange[]> {
  if (!(await isTimescaleInstalled())) return [];
  const result = await db.execute(sql`
    SELECT range_start, range_end
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions' AND is_compressed = true
    ORDER BY range_end DESC
  `);
  return toChunkTimeRanges(result.rows);
}

/**
 * Time ranges of every sessions chunk, compressed or not, newest first. Empty
 * when TimescaleDB is absent.
 */
export async function getSessionChunkRanges(): Promise<ChunkTimeRange[]> {
  if (!(await isTimescaleInstalled())) return [];
  const result = await db.execute(sql`
    SELECT range_start, range_end
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions'
    ORDER BY range_end DESC
  `);
  return toChunkTimeRanges(result.rows);
}

function toChunkTimeRanges(rows: unknown[]): ChunkTimeRange[] {
  // node-postgres parses timestamptz to Date, but a raw execute can hand back
  // either depending on the driver path - new Date() accepts both.
  return (rows as Array<{ range_start: string | Date; range_end: string | Date }>).map((r) => ({
    start: new Date(r.range_start),
    end: new Date(r.range_end),
  }));
}

/**
 * Above this many rows a session walk pass over a compressed chunk writes with its one
 * window-bounded statement instead of point updates on constant (id, started_at). A point update
 * decompresses the batch holding its row and writes it to the heap: about 16 to 28 ms a row on
 * TimescaleDB 2.31 over a 40,000-row chunk with the rows spread across it. The window statement
 * decompresses every batch the window reaches once, about a second there, whatever it writes.
 * The two cost the same at about 60 rows on 2.31; 2.28 crosses later.
 */
export const MAX_POINT_UPDATES_PER_PASS = 50;

/** A sessions row as read for a point write: its key and its compression segment. */
export interface SessionRowPoint {
  id: string;
  /** Postgres text, microseconds intact */
  started_at: string;
  server_user_id: string;
  server_id: string;
}

/**
 * Matches one sessions row (under `alias`) by constant values for its key and its compression
 * segment, so an UPDATE or DELETE on a compressed chunk decompresses only the batch holding the
 * row. Over a chunk split among 300 accounts, 50 point updates ran 15 to 25% faster with the
 * segment columns than on (id, started_at) alone, and no slower over 20 accounts.
 */
export function sessionRowPoint(alias: string, row: SessionRowPoint): SQL {
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return sql.join(
    [
      sql`${column('id')} = ${row.id}::uuid`,
      sql`${column('started_at')} = ${row.started_at}::timestamptz`,
      sql`${column('server_user_id')} = ${row.server_user_id}::uuid`,
      sql`${column('server_id')} = ${row.server_id}::uuid`,
    ],
    sql` AND `
  );
}

/**
 * Whether a started_at range reaches any of these chunks, which decides whether a write bounded
 * by that range would decompress compressed history. A missing bound leaves that side open. `end`
 * is exclusive, for a `started_at < end` bound, unless `endInclusive` says the range is closed,
 * for `started_at <= end`.
 */
export function rangeReachesChunk(
  chunks: ChunkTimeRange[],
  range: { start?: Date | null; end?: Date | null; endInclusive?: boolean }
): boolean {
  const { start, end, endInclusive = false } = range;
  return chunks.some(
    (chunk) =>
      (!start || chunk.end > start) &&
      (!end || (endInclusive ? chunk.start <= end : chunk.start < end))
  );
}

/**
 * started_at bound above which no sessions chunk is compressed - null when
 * nothing is compressed (or TimescaleDB is absent). Convenience for one-shot
 * callers that only need the boundary, not the per-chunk ranges.
 */
export async function getSessionsCompressionHorizon(): Promise<Date | null> {
  if (!(await isTimescaleInstalled())) return null;
  const result = await db.execute(sql`
    SELECT max(range_end) AS horizon
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions' AND is_compressed = true
  `);
  const horizon = (result.rows[0] as { horizon: string | Date | null } | undefined)?.horizon;
  return horizon ? new Date(horizon) : null;
}

const HORIZON_CACHE_TTL_MS = 60_000;
let horizonCache: { value: Date | null; expiresAt: number } | null = null;

/**
 * Poller-only variant of getSessionsCompressionHorizon. A horizon up to a minute
 * old only makes the stale sweep read one compressed chunk; callers that write
 * history (library sync backfill) must use the uncached read.
 */
export async function getCachedSessionsCompressionHorizon(): Promise<Date | null> {
  if (horizonCache && horizonCache.expiresAt > Date.now()) return horizonCache.value;
  const value = await getSessionsCompressionHorizon();
  horizonCache = { value, expiresAt: Date.now() + HORIZON_CACHE_TTL_MS };
  return value;
}

export const MAX_TUPLES_DECOMPRESSED_GUC =
  'timescaledb.max_tuples_decompressed_per_dml_transaction';

/**
 * Lift the per-transaction decompression cap inside one drizzle transaction.
 * SET LOCAL dies with the transaction, so nothing leaks back to the pool.
 * The GUC only exists when the timescaledb extension is loaded; on plain
 * postgres this is a no-op. The global-unlimited version of this setting is
 * what let runtime DML OOM postgres - callers get it per-transaction only.
 */
export async function uncapDecompressionForTx(tx: {
  execute: (query: SQL) => Promise<{ rows: unknown[] }>;
}): Promise<void> {
  const guc = await tx.execute(
    sql`SELECT 1 FROM pg_settings WHERE name = ${MAX_TUPLES_DECOMPRESSED_GUC}`
  );
  if (guc.rows.length > 0) {
    await tx.execute(sql.raw(`SET LOCAL ${MAX_TUPLES_DECOMPRESSED_GUC} = 0`));
  }
}

/**
 * Session-scoped variant for dedicated non-pooled clients (migrations): plain
 * SET, which dies with the connection. Never use on a pooled connection - an
 * uncapped session returned to the pool keeps the cap off for whoever gets it
 * next; pooled callers use uncapDecompressionForTx (SET LOCAL) instead.
 */
export async function uncapDecompressionForSession(client: pg.Client): Promise<void> {
  const guc = await client.query('SELECT 1 FROM pg_settings WHERE name = $1', [
    MAX_TUPLES_DECOMPRESSED_GUC,
  ]);
  if ((guc.rowCount ?? 0) > 0) {
    await client.query(`SET ${MAX_TUPLES_DECOMPRESSED_GUC} = 0`);
  }
}

/**
 * Options for refreshing continuous aggregates
 */
export interface RefreshAggregatesOptions {
  /**
   * Start of time range to refresh.
   * Floored to the containing UTC day, since the aggregates bucket daily.
   * Default: 7 days ago
   */
  startTime?: Date;
  /**
   * End of time range to refresh. Floored to the containing UTC day, and to the
   * start of today for a view that still reads today live; a window that
   * collapses to zero width is skipped.
   * Default: now + 1 day
   */
  endTime?: Date;
}

/**
 * Coerces a refresh-window bound to a valid Date, falling back to the given
 * default (and logging loudly) when the input is missing or unparseable.
 * Some callers source these from raw db.execute results, which return
 * timestamptz columns as strings rather than Date objects, so an invalid
 * value here must not fail silently the way the coercion it replaces did.
 */
export function coerceRefreshBound(
  value: Date | string | undefined,
  fallback: Date,
  label: string
): Date {
  const coerced = new Date(value ?? fallback);
  if (Number.isNaN(coerced.getTime())) {
    console.error(
      `[TimescaleDB] Invalid ${label} for aggregate refresh (received: ${String(value)}), falling back to default`
    );
    return fallback;
  }
  return coerced;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Align a refresh window to whole UTC-day buckets, flooring both ends. Every managed continuous
 * aggregate buckets by UTC day, and refresh_continuous_aggregate rejects windows narrower than
 * one bucket ("refresh window too small"). A window that collapses to zero width must NOT be
 * materialized (see the refresh-policy comment below re advancing the watermark through today's
 * bucket).
 * Returns null when nothing bucket-complete remains to refresh - callers
 * skip the refresh entirely (real-time aggregation covers the tail).
 */
export function alignRefreshWindow(start: Date, end: Date): { start: Date; end: Date } | null {
  const alignedStart = floorToUtcDay(start);
  const alignedEnd = floorToUtcDay(end);
  if (alignedEnd.getTime() <= alignedStart.getTime()) return null;
  return { start: alignedStart, end: alignedEnd };
}

const BUSY_ATTEMPTS = 100;
const BUSY_RETRY_MS = 3000;

/**
 * Refreshes the days of one view between two UTC midnights, or all before the second. TimescaleDB
 * refuses that while another refresh of the view, by its policy or a job of ours, has some of the
 * same days. The days would then stay out of the view for good, so this tries again for five minutes.
 */
async function refreshDays(
  aggregate: string,
  start: Date | null,
  end: Date,
  signal?: AbortSignal
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      // Must use explicit timestamptz cast - CALL statements don't infer parameter types
      await db.execute(
        sql`CALL refresh_continuous_aggregate(${aggregate}::regclass, ${start?.toISOString() ?? null}::timestamptz, ${end.toISOString()}::timestamptz)`
      );
      return;
    } catch (error) {
      if (!isLockTimeout(error) || attempt >= BUSY_ATTEMPTS || signal?.aborted) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
  }
}

/** The views on sessions that read today, or a part of it, from their stored days alone. */
async function viewsStoringToday(today: Date): Promise<Set<string>> {
  const result = await db.execute(sql`
    SELECT c.user_view_name AS view_name
    FROM _timescaledb_catalog.continuous_agg c
    JOIN _timescaledb_catalog.hypertable h ON h.id = c.raw_hypertable_id
    WHERE h.table_name = 'sessions'
      AND _timescaledb_functions.to_timestamp(
        _timescaledb_functions.cagg_watermark(c.mat_hypertable_id)) > ${today.toISOString()}::timestamptz
  `);
  return new Set((result.rows as { view_name: string }[]).map((row) => row.view_name));
}

/**
 * Refreshes all continuous aggregates on the sessions hypertable over a time range, by default the
 * last 7 days. refreshLibraryAggregates does those of library_snapshots.
 *
 * A view reads days it has not stored live from sessions. Storing today ends that for the whole
 * day, and hides every play that starts later until the policy refreshes the day once it is over.
 * So a refresh stops at the start of today, unless the view has stored today already: then only a
 * refresh shows what was just written to it.
 *
 * Does not throw when one fails: enqueuePlayHistoryRefillIfNeeded finds the days after the next start.
 */
export async function refreshAggregates(options: RefreshAggregatesOptions = {}): Promise<void> {
  if (!(await isTimescaleInstalled())) return;
  const startTime = coerceRefreshBound(
    options.startTime,
    new Date(Date.now() - 7 * DAY_MS),
    'startTime'
  );
  const endTime = coerceRefreshBound(options.endTime, new Date(Date.now() + DAY_MS), 'endTime');
  const window = alignRefreshWindow(startTime, endTime);
  if (!window) {
    console.log(
      `[TimescaleDB] Refresh window ${startTime.toISOString()} → ${endTime.toISOString()} has no complete UTC-day bucket - skipping, real-time aggregation covers it`
    );
    return;
  }

  const today = floorToUtcDay(new Date());
  const storingToday = window.end > today ? await viewsStoringToday(today) : new Set<string>();
  for (const aggregate of await getContinuousAggregates()) {
    const end = window.end > today && !storingToday.has(aggregate) ? today : window.end;
    if (end <= window.start) continue;
    try {
      await refreshDays(aggregate, window.start, end);
    } catch (error) {
      console.warn(`Failed to refresh aggregate ${aggregate}:`, error);
    }
  }
}

/**
 * Options for safe batched aggregate refresh
 */
export interface SafeRefreshOptions {
  /** Days per batch (default: 30) */
  batchDays?: number;
  /** Longest rest between batches in ms, each as long as its batch took (default: 2000) */
  delayBetweenBatches?: number;
  /** Progress callback */
  onProgress?: (progress: AggregateRefreshProgress) => void;
  /** AbortSignal for cancellation */
  signal?: AbortSignal;
  /** Asked after each batch that leaves more to do; true stops the refresh there */
  pauseWhen?: () => Promise<boolean>;
}

/**
 * Progress information for aggregate refresh
 */
export interface AggregateRefreshProgress {
  aggregate: string;
  totalAggregates: number;
  currentAggregateIndex: number;
  startDate: string;
  endDate: string;
  currentBatchStart: string;
  currentBatchEnd: string;
  percentComplete: number;
  status: 'running' | 'paused' | 'completed' | 'error';
}

/**
 * Earliest is clamped to the library date floor: a stored year 0001 or 1970
 * date would otherwise turn a refresh into decades of empty batches.
 */
async function getDataDateRange(): Promise<{
  earliest: Date | null;
  latest: Date | null;
  /** There is something before the earliest date given */
  clamped: boolean;
}> {
  const result = await db.execute(sql`
    SELECT
      LEAST(
        (SELECT MIN(started_at) FROM sessions),
        (SELECT MIN(created_at) FROM library_items WHERE file_size > 0 AND removed_at IS NULL)
      ) AS earliest,
      GREATEST(
        (SELECT MAX(started_at) FROM sessions),
        NOW()
      ) AS latest
  `);

  const row = result.rows[0] as { earliest: string | null; latest: string | null };

  let earliest: Date | null = row.earliest ? new Date(row.earliest) : null;
  const latest: Date | null = row.latest ? new Date(row.latest) : null;

  const clamped = earliest !== null && !isPlausibleLibraryDate(earliest);
  if (earliest && clamped) {
    const shown = isNaN(earliest.getTime()) ? row.earliest : earliest.toISOString();
    console.warn(
      `[TimescaleDB] Earliest date ${shown} is before ${LIBRARY_DATE_FLOOR_YEAR}, clamping to Jan 1 ${LIBRARY_DATE_FLOOR_YEAR}`
    );
    earliest = new Date(LIBRARY_DATE_FLOOR);
  }

  return { earliest, latest, clamped };
}

/**
 * Get list of active aggregate names (those we actually manage).
 * Exported for use in debug routes and other places that need the list.
 */
export function getActiveAggregateNames(): string[] {
  return getAggregateDefinitions().map((def) => def.name);
}

/** A single batch that failed to refresh, identified by its aggregate and time range. */
export interface FailedRefreshBatch {
  aggregate: string;
  startDate: string;
  endDate: string;
  error: unknown;
}

/**
 * Safely refresh a single aggregate using batched processing.
 * This prevents memory exhaustion by processing in small time windows.
 *
 * A batch failure doesn't stop the loop - it still attempts every remaining
 * batch so a single bad range can't block the rest of history - but every
 * failure is collected and returned so the caller can decide whether the run
 * as a whole succeeded. Returns an empty array when every batch refreshed.
 *
 * Not for the aggregates of library_snapshots, whose days outlive their raw rows: refreshing one of
 * those days empties it unless refreshLibraryAggregates has written it back first.
 *
 * @param aggregateName - Name of the aggregate to refresh
 * @param startDate - Start of date range
 * @param endDate - End of date range
 * @param options - Refresh options
 */
export async function safeFullRefreshAggregate(
  aggregateName: string,
  startDate: Date,
  endDate: Date,
  options: SafeRefreshOptions = {}
): Promise<FailedRefreshBatch[]> {
  if ([...LIBRARY_AGGREGATES, LIBRARY_STATS_NEXT].includes(aggregateName)) {
    throw new Error(`${aggregateName} is refreshed by refreshLibraryAggregates only`);
  }
  return refreshInBatches(aggregateName, startDate, endDate, options);
}

async function refreshInBatches(
  aggregateName: string,
  startDate: Date,
  endDate: Date,
  options: SafeRefreshOptions
): Promise<FailedRefreshBatch[]> {
  const { batchDays = 30, delayBetweenBatches = 2000, onProgress, signal, pauseWhen } = options;

  const window = alignRefreshWindow(startDate, endDate);
  if (!window) {
    console.log(
      `[TimescaleDB] Refresh window ${startDate.toISOString()} → ${endDate.toISOString()} has no complete UTC-day bucket - skipping ${aggregateName}, real-time aggregation covers it`
    );
    return [];
  }
  const { start: alignedStart, end: alignedEnd } = window;

  const totalDays = Math.ceil((alignedEnd.getTime() - alignedStart.getTime()) / DAY_MS);
  // Ensure at least 1 batch to prevent division by zero in progress calculation
  const totalBatches = Math.max(1, Math.ceil(totalDays / batchDays));

  let currentBatch = 0;
  let batchStart = new Date(alignedStart);
  const failedBatches: FailedRefreshBatch[] = [];

  console.log(
    `[TimescaleDB] Safe refresh ${aggregateName}: ${totalDays} days in ${totalBatches} batches`
  );

  while (batchStart < alignedEnd) {
    // Check for cancellation
    if (signal?.aborted) {
      throw new Error('Refresh cancelled');
    }

    const batchEnd = new Date(
      Math.min(batchStart.getTime() + batchDays * DAY_MS, alignedEnd.getTime())
    );

    // Refresh this batch
    const startedAt = Date.now();
    try {
      await refreshDays(aggregateName, batchStart, batchEnd, signal);
    } catch (err) {
      console.warn(`[TimescaleDB] Batch refresh failed for ${aggregateName}:`, err);
      // Continue to next batch rather than failing entirely, but remember it happened.
      failedBatches.push({
        aggregate: aggregateName,
        startDate: batchStart.toISOString(),
        endDate: batchEnd.toISOString(),
        error: err,
      });
    }

    const tookMs = Date.now() - startedAt;
    currentBatch++;

    // Report progress
    onProgress?.({
      aggregate: aggregateName,
      totalAggregates: 1,
      currentAggregateIndex: 0,
      startDate: alignedStart.toISOString(),
      endDate: alignedEnd.toISOString(),
      currentBatchStart: batchStart.toISOString(),
      currentBatchEnd: batchEnd.toISOString(),
      percentComplete: Math.round((currentBatch / totalBatches) * 100),
      status: 'running',
    });

    // Move to next batch
    batchStart = batchEnd;

    if (batchStart < alignedEnd && (await pauseWhen?.())) break;

    // Delay between batches to let system breathe
    if (batchStart < alignedEnd) await paceAfter(Date.now(), Math.min(delayBetweenBatches, tookMs));
  }

  return failedBatches;
}

/** The oldest day in the raw rows or the stored days, whichever goes back further. */
async function oldestLibraryDay(): Promise<Date | null> {
  const result = await db.execute(sql`
    SELECT LEAST(
      (SELECT MIN(snapshot_time) FROM library_snapshots),
      (SELECT MIN(day) FROM library_stats_daily)
    ) AS oldest
  `);
  const oldest = (result.rows[0] as { oldest: string | null } | undefined)?.oldest;
  return oldest ? floorToUtcDay(new Date(oldest)) : null;
}

/**
 * The first day whose raw snapshots nothing drops meanwhile. Refreshing an expired day works it
 * out from raw rows that are gone, which empties it.
 */
function firstUnexpiredDay(): Date {
  return floorToUtcDay(new Date(Date.now() - (LIBRARY_SNAPSHOT_RETENTION_DAYS - 1) * DAY_MS));
}

/** Whether a rebuild of library_stats_daily has yet to put its new view in place. */
export async function libraryStatsRebuildPending(): Promise<boolean> {
  const result = await db.execute(
    sql`SELECT to_regclass(${LIBRARY_STATS_NEXT}) IS NOT NULL AS pending`
  );
  return (result.rows[0] as { pending: boolean } | undefined)?.pending === true;
}

interface AggregateRelations {
  /** The table behind the view: what has been stored, without live rows on top */
  stored: SQL;
  /** The query of the view over the raw rows as they are now: what a refresh would store */
  computed: SQL;
  /** The columns both have, of a view and one of an earlier release alike */
  columns: string[];
}

async function relationsOf(
  view: string,
  executor: Executor = db
): Promise<AggregateRelations | null> {
  const result = await executor.execute(sql`
    SELECT h.schema_name, h.table_name, c.direct_view_schema, c.direct_view_name,
      ARRAY(
        SELECT stored.attname::text FROM pg_attribute stored
        JOIN pg_attribute computed ON computed.attname = stored.attname AND computed.attnum > 0
          AND computed.attrelid = format('%I.%I', c.direct_view_schema, c.direct_view_name)::regclass
        WHERE stored.attrelid = format('%I.%I', h.schema_name, h.table_name)::regclass
          AND stored.attnum > 0 AND NOT stored.attisdropped
        ORDER BY stored.attnum
      ) AS columns
    FROM _timescaledb_catalog.continuous_agg c
    JOIN _timescaledb_catalog.hypertable h ON h.id = c.mat_hypertable_id
    WHERE c.user_view_name = ${view}
  `);
  const row = result.rows[0] as
    | {
        schema_name: string;
        table_name: string;
        direct_view_schema: string;
        direct_view_name: string;
        columns: string[];
      }
    | undefined;
  if (!row) return null;
  return {
    stored: sql`${sql.identifier(row.schema_name)}.${sql.identifier(row.table_name)}`,
    computed: sql`${sql.identifier(row.direct_view_schema)}.${sql.identifier(row.direct_view_name)}`,
    columns: row.columns,
  };
}

const columnList = (columns: string[]): SQL =>
  sql.join(
    columns.map((name) => sql.identifier(name)),
    sql`, `
  );

/** Whether one side has a row between two days that the other lacks or has other values for. */
async function hasRowsMissingFrom(
  executor: Pick<typeof db, 'execute'>,
  columns: string[],
  rows: SQL,
  other: SQL,
  start: Date,
  end: Date
): Promise<boolean> {
  if (end <= start) return false;
  const list = columnList(columns);
  const between = sql`day >= ${start.toISOString()}::timestamptz AND day < ${end.toISOString()}::timestamptz`;
  // Days of a deleted server stay stored, and library_snapshots takes no rows for them
  const result = await executor.execute(sql`
    SELECT EXISTS (
      SELECT ${list} FROM ${rows} WHERE ${between} AND server_id IN (SELECT id FROM servers)
      EXCEPT
      SELECT ${list} FROM ${other} WHERE ${between}
    ) AS missing
  `);
  return (result.rows[0] as { missing: boolean } | undefined)?.missing !== false;
}

/** The first day that expired raw snapshots hold and library_stats_daily never stored. */
async function firstUnstoredDay(): Promise<Date | null> {
  const relations = await relationsOf('library_stats_daily');
  if (!relations) return null;
  const result = await db.execute(sql`
    SELECT MIN(ls.snapshot_time) AS oldest FROM library_snapshots ls
    WHERE ls.snapshot_time >= ${LIBRARY_DATE_FLOOR.toISOString()}::timestamptz
      AND ls.snapshot_time < ${firstUnexpiredDay().toISOString()}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM ${relations.stored} stored
        WHERE stored.server_id = ls.server_id AND stored.library_id = ls.library_id
          AND stored.day = time_bucket('1 day', ls.snapshot_time)
      )
  `);
  const oldest = (result.rows[0] as { oldest: string | null } | undefined)?.oldest;
  return oldest ? new Date(oldest) : null;
}

/**
 * Whether raw snapshots are still needed past their 90 days: a rebuild is unfinished, or a history
 * fill stopped before it refreshed the days it wrote.
 */
export async function hasUnsavedLibraryHistory(): Promise<boolean> {
  return (await libraryStatsRebuildPending()) || (await firstUnstoredDay()) !== null;
}

/**
 * Whether the refresh that startup runs in the background is to finish a rebuild. It writes back
 * and drops expired raw snapshots as it goes, so nothing else may work from those meanwhile.
 */
export async function isStartupRebuildingLibraryStats(): Promise<boolean> {
  return (await libraryStatsRebuildPending()) && (await getBackfillMarker())?.startup === true;
}

/**
 * Someone else holds withExpiredSnapshotsLock, a run of the retention policy goes on for long, or a
 * long reader such as a backup has what is to be dropped
 */
export class LibraryHistoryBusyError extends Error {
  constructor(message = 'Library history is being refreshed elsewhere; try again later') {
    super(message);
  }
}

const IN_USE =
  'Something is reading the library history for long, such as a backup; the rest is done after that';
const LOCK_ATTEMPTS = 300;
const LOCK_RETRY_MS = 1000;

/**
 * A transaction for what locks out readers. One that waits in line for such a lock behind a long
 * reader holds up everyone who comes to read after it, so it is rolled back at once, tried again
 * every second, and ended with a LibraryHistoryBusyError after five minutes.
 */
export async function withoutHoldingUpReaders<T>(
  work: (tx: Executor) => Promise<T>,
  attempts = LOCK_ATTEMPTS
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
        return work(tx);
      });
    } catch (error) {
      if (!isLockTimeout(error)) throw error;
      if (attempt >= attempts) throw new LibraryHistoryBusyError(IN_USE);
      if (attempt === 10) {
        console.log('[TimescaleDB] Waiting for a long read, such as a backup, to finish');
      }
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

const LOCK_WAIT_MS = 30_000;
const LOCK_ANSWER_MS = 5000;
/** Long enough for several heartbeats, one every LOCK_ANSWER_MS */
const LOCK_SILENCE_SECONDS = 20;

/**
 * Runs work with the lock that refreshing expired library days and dropping raw snapshots share, so
 * that no process does one while another does either. Throws a LibraryHistoryBusyError when it is
 * not free within half a minute, for a waiting job not to hold up its queue.
 *
 * The lock lives on a connection of its own, outside the pool, and is gone with it. Postgres ends
 * that connection when nothing was heard for a while, as after a cut network or in a frozen
 * process. `assertHeld` throws once it is gone, and is to be asked before each step relying on it.
 */
export async function withExpiredSnapshotsLock<T>(
  work: (assertHeld: () => Promise<void>) => Promise<T>
): Promise<T> {
  const lock = await holdLibraryLock(
    'pg_try_advisory_lock',
    ADVISORY_LOCKS.expiredLibrarySnapshots
  );
  try {
    return await work(lock.assertHeld);
  } finally {
    await lock.release();
  }
}

/**
 * Switches the cleanup of raw snapshots off for a job that works from them. Whoever else switches
 * it on, it stays off until each such job, in any process, has released it or died.
 */
export async function holdLibrarySnapshotRetentionOff(): Promise<{ release: () => Promise<void> }> {
  const lock = await holdLibraryLock(
    'pg_try_advisory_lock_shared',
    ADVISORY_LOCKS.librarySnapshotCleanupOff
  );
  try {
    await setLibrarySnapshotRetentionScheduled(false);
  } catch (error) {
    await lock.release();
    throw error;
  }
  return lock;
}

async function holdLibraryLock(
  lockFunction: 'pg_try_advisory_lock' | 'pg_try_advisory_lock_shared',
  key: number
): Promise<{ assertHeld: () => Promise<void>; release: () => Promise<void> }> {
  const client = createRawPgClient('library-history-lock');
  const ask = (text: string, values?: unknown[]) =>
    answeredInTime(client.query<Record<string, unknown>>(text, values));
  let heartbeat: NodeJS.Timeout | undefined;
  const release = async () => {
    clearInterval(heartbeat);
    await answeredInTime(client.end()).catch(() => {
      /* ignore cleanup errors */
    });
  };
  try {
    await answeredInTime(client.connect());
    await ask(`SET idle_session_timeout = '${LOCK_SILENCE_SECONDS}s'`);
    for (const giveUpAt = Date.now() + LOCK_WAIT_MS; ;) {
      const { rows } = await ask(`SELECT ${lockFunction}($1) AS acquired`, [key]);
      if (rows[0]?.acquired === true) break;
      if (Date.now() >= giveUpAt) throw new LibraryHistoryBusyError();
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } catch (error) {
    await release();
    throw error;
  }
  heartbeat = setInterval(() => void ask('SELECT 1').catch(() => undefined), LOCK_ANSWER_MS);
  heartbeat.unref();
  return {
    assertHeld: async () => {
      await ask('SELECT 1');
    },
    release,
  };
}

/** A connection that died without a word would leave its query waiting for many minutes. */
async function answeredInTime<T>(answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const silence = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The database did not answer on the lock connection')),
      LOCK_ANSWER_MS
    );
  });
  try {
    return await Promise.race([answer, silence]);
  } finally {
    clearTimeout(timer);
  }
}

export interface LibraryRefreshOptions extends SafeRefreshOptions {
  /** The views to refresh (default: library_stats_daily and content_quality_daily) */
  views?: string[];
  /** Drop the raw snapshots of expired days again once those are refreshed */
  dropExpired?: boolean;
  /** Raw snapshots of expired days hold new values on purpose, which replace the stored ones */
  regenerated?: boolean;
  /** Called before each stretch of days */
  onStretch?: () => Promise<void>;
}

/** The aggregate chunk that spans the date floor starts at most this long before it */
const PRE_FLOOR_MS = 31 * DAY_MS;

/**
 * The only way to refresh library_stats_daily and content_quality_daily. Their days outlive the raw
 * snapshots, and a refresh works a day out from raw rows alone: one without them is emptied, for a
 * deleted library for good. So each stretch of 90 days is done in this order, and the first that
 * fails ends the run:
 *
 * 1. Every stored day of a library without raw rows is written back as one.
 * 2. The raw rows are compared: each stored day is there, and an expired one gives the same values.
 *    Raw rows of an expired day that do not are replaced by the stored one. Later days are not
 *    touched, as their raw rows are the truth.
 * 3. The views are refreshed.
 * 4. With dropExpired, the raw rows of expired days go, once each is stored with the values they
 *    give.
 *
 * Returns the batches that failed, a stretch that could not be written back among them. It throws
 * for what the caller passes in, for a lost database, and when its own lock is lost. When another
 * refresh of expired days has the lock, or a backup the snapshots to drop, for too long, that is a
 * LibraryHistoryBusyError.
 *
 * Expired days are refreshed under withExpiredSnapshotsLock with the cleanup off. If that was on it
 * is switched on again at the end, unless something failed or was left to do: then the raw rows may
 * still be needed, and enqueueLibraryHistoryTrimIfNeeded sees to it.
 *
 * It starts at the oldest day there is, however early `from` is. Days before the date floor are not
 * written back, so a refresh empties them.
 */
export async function refreshLibraryAggregates(
  from: Date,
  to: Date,
  options: LibraryRefreshOptions = {}
): Promise<FailedRefreshBatch[]> {
  if (!(await isTimescaleInstalled())) return [];
  const oldest = await oldestLibraryDay();
  if (!oldest) return [];
  const window = alignRefreshWindow(
    new Date(
      Math.max(from.getTime(), oldest.getTime(), LIBRARY_DATE_FLOOR.getTime() - PRE_FLOOR_MS)
    ),
    to
  );
  if (!window) return [];
  if (window.start >= firstUnexpiredDay()) {
    return (await refreshStretches(window, options, async () => undefined)).failed;
  }

  const { failed, finished, wasOn } = await withExpiredSnapshotsLock(async (assertHeld) => {
    const paused = await isLibrarySnapshotRetentionPaused();
    await setLibrarySnapshotRetentionScheduled(false);
    return { ...(await refreshStretches(window, options, assertHeld)), wasOn: !paused };
  });
  if (wasOn && finished) await setLibrarySnapshotRetentionScheduled(true);
  return failed;
}

async function refreshStretches(
  window: { start: Date; end: Date },
  options: LibraryRefreshOptions,
  assertHeld: () => Promise<void>
): Promise<{ failed: FailedRefreshBatch[]; finished: boolean }> {
  const { views = LIBRARY_AGGREGATES, dropExpired, regenerated, onStretch, ...refresh } = options;
  const { delayBetweenBatches = 2000, onProgress, pauseWhen } = refresh;
  const expiredEnd = floorToUtcDay(new Date(Date.now() - LIBRARY_SNAPSHOT_RETENTION_DAYS * DAY_MS));
  const totalMs = window.end.getTime() - window.start.getTime();
  let paused = false;

  let start = window.start;
  while (start < window.end) {
    const floored = start < LIBRARY_DATE_FLOOR;
    const end = new Date(
      Math.min(
        start.getTime() + RESTORE_WINDOW_DAYS * DAY_MS,
        window.end.getTime(),
        floored ? LIBRARY_DATE_FLOOR.getTime() : Infinity
      )
    );
    const failure = (error: unknown): { failed: FailedRefreshBatch[]; finished: boolean } => {
      const [startDate, endDate] = [start.toISOString(), end.toISOString()];
      console.warn(`[TimescaleDB] Library history ${startDate} → ${endDate} left as it is:`, error);
      return {
        failed: [{ aggregate: 'library_stats_daily', startDate, endDate, error }],
        finished: false,
      };
    };

    await onStretch?.();
    await assertHeld();
    const startedAt = Date.now();
    if (!floored) {
      const problem = await writeBack(start, end, regenerated ? start : expiredEnd).catch(
        (error: unknown) => error ?? new Error('unknown error')
      );
      if (problem) return failure(problem);
    }

    for (const [index, view] of views.entries()) {
      await assertHeld();
      const beforeNextBatch = async () => {
        paused = (await pauseWhen?.()) ?? false;
        if (!paused) await assertHeld();
        return paused;
      };
      const failed = await refreshInBatches(view, start, end, {
        ...refresh,
        onProgress: (progress) => {
          const done = Date.parse(progress.currentBatchEnd) - window.start.getTime();
          onProgress?.({
            ...progress,
            startDate: window.start.toISOString(),
            endDate: window.end.toISOString(),
            totalAggregates: views.length,
            currentAggregateIndex: index,
            percentComplete: Math.round((100 * done) / totalMs),
          });
        },
        pauseWhen: beforeNextBatch,
      });
      if (failed.length > 0) return { failed, finished: false };
      if (paused) return { failed: [], finished: false };
    }

    if (dropExpired) {
      const dropEnd = end < expiredEnd ? end : expiredEnd;
      try {
        await dropLibrarySnapshotChunks({ from: start, end: dropEnd }, assertHeld, {
          check: storedIn(views),
        });
      } catch (error) {
        if (error instanceof LibraryHistoryBusyError) throw error;
        return failure(error);
      }
    }
    start = end;
    if (start >= window.end) break;
    if (await pauseWhen?.()) return { failed: [], finished: false };
    await paceAfter(Date.now(), Math.min(delayBetweenBatches, Date.now() - startedAt));
  }
  return { failed: [], finished: true };
}

/**
 * Writes the stored days back and compares; what is wrong with them, or null. The stored value of
 * a day that expired before `expiredEnd` wins over raw rows that say otherwise, such as the
 * estimates that the history fill of 3.4.0 wrote for recorded days too.
 */
async function writeBack(start: Date, end: Date, expiredEnd: Date): Promise<Error | null> {
  await writeBackStoredDays(start, end);
  const relations = await relationsOf('library_stats_daily');
  if (!relations) return new Error('library_stats_daily is not a continuous aggregate');
  const { columns, stored, computed } = relations;
  if (
    await hasRowsMissingFrom(db, ['server_id', 'library_id', 'day'], stored, computed, start, end)
  ) {
    return new Error('stored days could not be written back as raw snapshots');
  }
  const compareEnd = expiredEnd < end ? expiredEnd : end;
  if (!(await hasRowsMissingFrom(db, columns, stored, computed, start, compareEnd))) return null;

  await replaceContradictingSnapshots(relations, start, compareEnd);
  return null;
}

/** All of it or nothing: a day has its old raw rows or the stored one, at any moment. */
async function replaceContradictingSnapshots(
  { columns, stored, computed }: AggregateRelations,
  start: Date,
  end: Date
): Promise<void> {
  const list = columnList(columns);
  const from = sql`${start.toISOString()}::timestamptz`;
  const to = sql`${end.toISOString()}::timestamptz`;
  await db.transaction(async (tx) => {
    await uncapDecompressionForTx(tx);
    await tx.execute(sql`
      DELETE FROM library_snapshots ls
      USING (
        SELECT ${list} FROM ${stored} WHERE day >= ${from} AND day < ${to}
          AND server_id IN (SELECT id FROM servers)
        EXCEPT
        SELECT ${list} FROM ${computed} WHERE day >= ${from} AND day < ${to}
      ) other
      WHERE ls.snapshot_time >= ${from} AND ls.snapshot_time < ${to}
        AND ls.server_id = other.server_id AND ls.library_id = other.library_id
        AND time_bucket('1 day', ls.snapshot_time) = other.day
    `);
    await writeBackStoredDays(start, end, tx);
    if (await hasRowsMissingFrom(tx, columns, stored, computed, start, end)) {
      throw new Error('raw snapshots of expired days give other values than the stored ones');
    }
  });
}

/**
 * Few at a time, as dropping one locks `servers`, which it refers to, and every page waits
 * meanwhile. A whole stretch can also need more locks than a small install has.
 */
const DROP_CHUNKS = 5;

/**
 * Drops the raw snapshot chunks that lie between two days, or before the second alone, and returns
 * how many. `check` is asked in the same transaction, with no new raw rows until it ends; what it
 * finds wrong is thrown. Only for the holder of withExpiredSnapshotsLock.
 */
export async function dropLibrarySnapshotChunks(
  days: { from?: Date; end: Date },
  assertHeld: () => Promise<void>,
  hooks: {
    check?: (tx: Executor, start: Date, end: Date) => Promise<Error | null>;
    onDropped?: (droppedSoFar: number, end: Date) => Promise<void>;
  } = {}
): Promise<number> {
  const from = days.from ? sql`AND range_start >= ${days.from.toISOString()}::timestamptz` : sql``;
  let dropped = 0;
  for (;;) {
    const next = await db.execute(sql`
      SELECT MIN(range_start) AS start, MAX(range_end) AS end, COUNT(*)::int AS count,
        string_agg(format('%I.%I', chunk_schema, chunk_name), ', ') AS chunks
      FROM (
        SELECT * FROM timescaledb_information.chunks
        WHERE hypertable_name = 'library_snapshots' ${from}
          AND range_end <= ${days.end.toISOString()}::timestamptz
        ORDER BY range_start LIMIT ${DROP_CHUNKS}
      ) oldest
    `);
    const batch = next.rows[0] as
      { start: string; end: string; count: number; chunks: string } | undefined;
    if (!batch?.count) return dropped;
    const [start, end] = [new Date(batch.start), new Date(batch.end)];
    await withoutHoldingUpReaders(async (tx) => {
      await assertHeld();
      await tx.execute(sql`LOCK TABLE ONLY library_snapshots IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      const problem = await hooks.check?.(tx, start, end);
      if (problem) throw problem;
      await tx.execute(sql.raw(`LOCK TABLE ${batch.chunks} IN ACCESS EXCLUSIVE MODE NOWAIT`));
      await tx.execute(sql`LOCK TABLE servers IN ACCESS EXCLUSIVE MODE NOWAIT`);
      const { rows } = await tx.execute(sql`
        SELECT drop_chunks('library_snapshots', older_than => ${end.toISOString()}::timestamptz,
          newer_than => ${start.toISOString()}::timestamptz)
      `);
      if (rows.length === 0) throw new Error(`${batch.chunks} could not be dropped`);
    });
    dropped += batch.count;
    await hooks.onDropped?.(dropped, end);
  }
}

/** Whether every view has stored the raw snapshots of some days as they are now. */
const storedIn =
  (views: string[]) =>
  async (tx: Executor, start: Date, end: Date): Promise<Error | null> => {
    for (const view of views) {
      const relations = await relationsOf(view, tx);
      if (!relations) return new Error(`${view} is not a continuous aggregate`);
      const { columns, stored, computed } = relations;
      if (await hasRowsMissingFrom(tx, columns, computed, stored, start, end)) {
        return new Error(`${view} did not store every raw snapshot`);
      }
    }
    return null;
  };

/**
 * Refreshes the library aggregates over the days the raw snapshots are kept for, and finishes a
 * rebuild that has yet to put its view in place, over every day there is. `complete` is false when
 * a batch failed or the rebuilt view could not take the place of the old one, which then stays.
 *
 * `unstored` first stores the days only expired raw snapshots have. Not for a refresh that can run
 * beside a history fill: those days are what the fill is working on, and storing them drops them.
 */
export async function refreshLibraryHistory(
  options: SafeRefreshOptions & { unstored?: boolean; onStretch?: () => Promise<void> } = {}
): Promise<{ failed: FailedRefreshBatch[]; complete: boolean }> {
  const { unstored = false, ...refresh } = options;
  const rebuilding = await libraryStatsRebuildPending();
  const everything = { ...refresh, dropExpired: true };
  const now = new Date();
  let failed: FailedRefreshBatch[] = [];
  const unstoredFrom = rebuilding || unstored ? await firstUnstoredDay() : null;
  if (unstoredFrom) {
    failed = await refreshLibraryAggregates(unstoredFrom, now, everything);
  } else if (!rebuilding) {
    failed = await refreshLibraryAggregates(firstUnexpiredDay(), now, refresh);
  }
  if (rebuilding && failed.length === 0) {
    const views = LIBRARY_AGGREGATES.map((name) =>
      name === 'library_stats_daily' ? LIBRARY_STATS_NEXT : name
    );
    failed = await refreshLibraryAggregates(LIBRARY_DATE_FLOOR, now, { ...everything, views });
  }
  const complete = failed.length === 0 && (!rebuilding || (await replaceLibraryStats()));
  if (complete && rebuilding) {
    const marker = await getBackfillMarker();
    if (marker?.onlyLibraryLeft) {
      await setStoredSchemaVersion(marker.targetVersion);
      await clearBackfillMarker();
    }
  }
  return { failed, complete };
}

/**
 * Refreshes the views of plays over all there is, in batches. Today is left to the raw plays, as a
 * view that has stored it does not show those that begin later in the day.
 */
async function refreshPlayHistory(options: SafeRefreshOptions = {}): Promise<FailedRefreshBatch[]> {
  const { onProgress, signal } = options;
  const { earliest, latest, clamped } = await getDataDateRange();
  if (!earliest || !latest) return [];
  const aggregates = getActiveAggregateNames().filter((name) => !LIBRARY_AGGREGATES.includes(name));
  const failed: FailedRefreshBatch[] = [];
  for (const [i, aggregate] of aggregates.entries()) {
    if (signal?.aborted) throw new Error('Refresh cancelled');
    console.log(
      `[TimescaleDB] Safe refresh ${i + 1}/${aggregates.length}: ${aggregate} from ${earliest.toISOString()} to ${latest.toISOString()}`
    );
    if (clamped) {
      await refreshDays(aggregate, null, earliest, signal).catch((error: unknown) =>
        failed.push({
          aggregate,
          startDate: 'the first play',
          endDate: earliest.toISOString(),
          error,
        })
      );
    }
    const batches = await safeFullRefreshAggregate(aggregate, earliest, latest, {
      ...options,
      onProgress: (progress) =>
        onProgress?.({
          ...progress,
          totalAggregates: aggregates.length,
          currentAggregateIndex: i,
          percentComplete: Math.round(
            (100 * (i + progress.percentComplete / 100)) / aggregates.length
          ),
        }),
    });
    failed.push(...batches);
  }
  return failed;
}

const failedRanges = (failed: FailedRefreshBatch[]): string =>
  failed.map((f) => `${f.aggregate} [${f.startDate} → ${f.endDate}]`).join(', ');

/**
 * Safely refresh ALL aggregates using batched processing.
 *
 * Features:
 * - Processes one aggregate at a time
 * - Each aggregate is processed in 30-day batches
 * - A rest of up to 2 seconds between batches prevents lock exhaustion
 * - Progress tracking via callback
 * - Cancellable via AbortSignal
 *
 * Every aggregate and every batch is still attempted even if earlier ones
 * failed. But if any batch failed, this throws after processing everything,
 * naming every failed range, instead of resolving successfully - callers
 * (runAggregateBackfill) rely on that to avoid marking a partial backfill as
 * complete.
 *
 * @param options - Refresh options
 */
export async function safeFullRefreshAllAggregates(
  options: SafeRefreshOptions & { sessionsOnly?: boolean } = {}
): Promise<void> {
  const { onProgress, signal, sessionsOnly = false } = options;

  const aggregates = getActiveAggregateNames();
  const plays = aggregates.length - LIBRARY_AGGREGATES.length;
  const reportAs = (first: number, count: number) => (progress: AggregateRefreshProgress) => {
    onProgress?.({
      ...progress,
      totalAggregates: aggregates.length,
      currentAggregateIndex: first + progress.currentAggregateIndex,
      percentComplete: Math.round(
        ((first + (progress.percentComplete / 100) * count) / aggregates.length) * 100
      ),
    });
  };

  const allFailedBatches = await refreshPlayHistory({ ...options, onProgress: reportAs(0, plays) });

  if (signal?.aborted) {
    throw new Error('Refresh cancelled');
  }
  if (allFailedBatches.length === 0) await updateBackfillMarker({ onlyLibraryLeft: true });
  if (!sessionsOnly) {
    const { failed } = await refreshLibraryHistory({
      ...options,
      onProgress: reportAs(plays, LIBRARY_AGGREGATES.length),
    });
    allFailedBatches.push(...failed);
  }

  if (allFailedBatches.length > 0) {
    throw new Error(
      `Aggregate refresh had ${allFailedBatches.length} failed batch(es): ${failedRanges(allFailedBatches)}`
    );
  }

  console.log('[TimescaleDB] Safe full refresh complete');
}

/** Options for runAggregateBackfill */
export interface BackfillRunOptions {
  /** Bounded retry attempts before giving up for this boot (default: 3) */
  maxAttempts?: number;
  /** Delay before the first retry; doubles after each failed attempt (default: 30s) */
  initialDelayMs?: number;
  /** Injectable for tests - avoids waiting on real timers */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests - simulate refresh failures without touching real data */
  refreshFn?: (options?: SafeRefreshOptions) => Promise<void>;
}

/**
 * Try to acquire the session-scoped backfill advisory lock on a dedicated
 * connection. Deliberately not the pooled `db` client: a pooled connection
 * can be returned to the pool and reused by an unrelated query while this
 * code still believes it holds the lock. Returns the holding client on
 * success (caller must release it via releaseBackfillLock when done), or
 * null if another session already holds the lock. Postgres also releases
 * the lock automatically if this connection closes without an explicit
 * unlock (crash, etc.), so a losing or crashing instance can never wedge it.
 */
async function tryAcquireBackfillLock(): Promise<pg.Client | null> {
  // This connection stays open for the whole backfill, including retry sleeps;
  // the factory's error handler is what keeps a postgres restart underneath it
  // from taking the process down. Note the lock dies with the session: after
  // such a restart this run continues unguarded and a peer can acquire it.
  const client = createRawPgClient('backfill-lock');
  await client.connect();
  const result = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [
    ADVISORY_LOCKS.aggregateBackfill,
  ]);
  const acquired = (result.rows[0] as { acquired: boolean } | undefined)?.acquired ?? false;
  if (!acquired) {
    await client.end().catch(() => {
      /* ignore cleanup errors */
    });
    return null;
  }
  return client;
}

async function releaseBackfillLock(client: pg.Client): Promise<void> {
  try {
    // The connection may already be dead (postgres restart during a long
    // backfill). The lock died with the session, so a failed unlock must not
    // replace the backfill's own result with a throw.
    await client
      .query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCKS.aggregateBackfill])
      .catch(() => {
        /* ignore cleanup errors */
      });
  } finally {
    await client.end().catch(() => {
      /* ignore cleanup errors */
    });
  }
}

/**
 * Run the full historical aggregate backfill in the background, after the
 * server has already started listening.
 *
 * Called once a startup version-mismatch DDL rebuild (see initTimescaleDB)
 * has left the aggregates with only a bounded recent window populated. This
 * runs the expensive unbounded refresh (safeFullRefreshAllAggregates) without
 * blocking startup or the deploy platform's startup probe.
 *
 * Guarded by a Postgres session-scoped advisory lock so that in a
 * multi-instance deployment only one replica actually runs the backfill
 * at a time. A replica that fails to acquire the lock returns
 * immediately (`skipped: true`) without touching the marker or the stored
 * schema version - it will re-check the marker on its own next restart, same
 * as today's already-implemented leftover-marker path in initTimescaleDB.
 *
 * On success, clears the backfill marker and stores the new schema version.
 * On failure, retries with backoff up to maxAttempts; if every attempt fails,
 * the marker is left in place (never cleared, never silently dropped) so the
 * next server startup resumes the backfill via initTimescaleDB instead of
 * leaving aggregates with partial history indefinitely.
 *
 * "Success" here means every batch of every aggregate actually refreshed, not
 * just that refreshFn resolved. The default refreshFn (safeFullRefreshAllAggregates
 * -> safeFullRefreshAggregate) still attempts every remaining batch after a
 * failure rather than aborting early, but it now throws (naming every failed
 * range) if any batch failed, so a run that silently lost some batches counts
 * as a failed attempt here - same retry-with-backoff and marker-preservation
 * path as an outright rejection (e.g. a dropped connection).
 */
export async function runAggregateBackfill(
  targetVersion: number,
  options: BackfillRunOptions = {}
): Promise<{ success: boolean; attempts: number; skipped?: boolean }> {
  const {
    maxAttempts = 3,
    initialDelayMs = 30_000,
    sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    refreshFn = safeFullRefreshAllAggregates,
  } = options;

  const lockClient = await tryAcquireBackfillLock();
  if (!lockClient) {
    console.log(
      '[TimescaleDB] Another instance already holds the aggregate backfill lock - ' +
        `skipping for this boot (schema v${targetVersion}). The marker is left in place; ` +
        'this instance will re-check it on its own next restart.'
    );
    return { success: true, attempts: 0, skipped: true };
  }

  try {
    let delay = initialDelayMs;
    let lastLoggedBucket = -1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(
          `[TimescaleDB] Starting historical aggregate backfill (attempt ${attempt}/${maxAttempts}) for schema v${targetVersion}...`
        );
        await refreshFn({
          onProgress: (progress) => {
            const bucket = Math.floor(progress.percentComplete / 20) * 20;
            if (bucket !== lastLoggedBucket) {
              lastLoggedBucket = bucket;
              console.log(
                `[TimescaleDB] Backfill progress: ${bucket}% (${progress.aggregate}, ` +
                  `${progress.currentAggregateIndex + 1}/${progress.totalAggregates})`
              );
            }
          },
        });
        await clearBackfillMarker();
        await setStoredSchemaVersion(targetVersion);
        console.log(
          `[TimescaleDB] Historical aggregate backfill complete - schema version set to ${targetVersion}`
        );
        return { success: true, attempts: attempt };
      } catch (err) {
        const willRetry = attempt < maxAttempts;
        console.error(
          `[TimescaleDB] ERROR: Aggregate backfill attempt ${attempt}/${maxAttempts} failed. ` +
            'Dashboards continue to show recent data only until this completes. ' +
            (willRetry
              ? `Retrying in ${Math.round(delay / 1000)}s.`
              : 'Giving up for this boot - the pending marker is left in place and the ' +
                'next server restart will resume the backfill automatically.'),
          err
        );
        if (willRetry) {
          await sleep(delay);
          delay *= 2;
        }
      }
    }

    // The maintenance queue may finish the library part now; the rest waits for the next start
    await updateBackfillMarker({ startup: false }).catch(() => undefined);
    return { success: false, attempts: maxAttempts };
  } finally {
    await releaseBackfillLock(lockClient);
  }
}

const GAPS_LEFT_KEY = 'play_history_gaps_left';

export interface PlayHistoryGap {
  aggregate: string;
  /** Bounds as TimescaleDB lists them, in microseconds since 1970 */
  from: string;
  to: string;
}

/**
 * Days with plays that a view of plays has not stored and its policy no longer comes to, so that no
 * statistic shows them: TimescaleDB lists what each view has yet to work out. Without those that a
 * refill could not take off that list. The list is internal to TimescaleDB, so an error is no gap.
 */
export async function playHistoryGaps(): Promise<PlayHistoryGap[]> {
  try {
    const gaps = await listPlayHistoryGaps();
    if (gaps.length === 0) return [];
    const { rows } = await db.execute(
      sql`SELECT value FROM timescale_metadata WHERE key = ${GAPS_LEFT_KEY}`
    );
    const { value } = (rows[0] ?? {}) as { value?: string };
    const left = new Set(value ? (JSON.parse(value) as PlayHistoryGap[]).map(gapKey) : []);
    return gaps.filter((gap) => !left.has(gapKey(gap)));
  } catch (error) {
    console.warn('[TimescaleDB] Could not check the views of plays for missing days:', error);
    return [];
  }
}

const gapKey = ({ aggregate, from, to }: PlayHistoryGap) => `${aggregate} ${from} ${to}`;

/** After a refill without a failure: what is still listed is not tried again. Returns how many. */
export async function acceptPlayHistoryGaps(): Promise<number> {
  const gaps = await listPlayHistoryGaps();
  await writeMetadata(GAPS_LEFT_KEY, JSON.stringify(gaps));
  return gaps.length;
}

async function listPlayHistoryGaps(): Promise<PlayHistoryGap[]> {
  const plays = sql.join(
    getAggregateDefinitions()
      .filter(({ name }) => !LIBRARY_AGGREGATES.includes(name))
      .map(({ name }) => sql`${name}`),
    sql`, `
  );
  const result = await db.execute(sql`
    WITH listed AS (
      SELECT a.view_name AS aggregate, l.lowest_modified_value AS low, l.greatest_modified_value AS high,
        extract(epoch FROM date_trunc('day', now() - INTERVAL '7 days', 'UTC'))::bigint * 1000000 AS policy_from,
        extract(epoch FROM (SELECT MIN(started_at) FROM sessions))::bigint * 1000000 AS first_play
      FROM _timescaledb_catalog.continuous_aggs_materialization_invalidation_log l
      JOIN _timescaledb_catalog.hypertable h ON h.id = l.materialization_id
      JOIN timescaledb_information.continuous_aggregates a
        ON a.materialization_hypertable_schema = h.schema_name
        AND a.materialization_hypertable_name = h.table_name
      WHERE a.view_name IN (${plays})
    )
    SELECT aggregate, low::text AS "from", high::text AS "to" FROM listed
    WHERE low < policy_from AND high >= first_play AND EXISTS (
      SELECT 1 FROM sessions
      WHERE started_at >= to_timestamp(GREATEST(low, first_play) / 1000000)
        AND started_at < to_timestamp(LEAST(high, policy_from) / 1000000)
    )
  `);
  return result.rows as unknown as PlayHistoryGap[];
}

/**
 * Check if aggregates need a full rebuild (for fresh installs after import)
 * Returns true if aggregates are missing significant historical data
 */
export async function checkAggregateNeedsRebuild(): Promise<{
  needsRebuild: boolean;
  reason?: string;
}> {
  try {
    const result = await db.execute(sql`
      SELECT
        (SELECT MIN(started_at) FROM sessions) AS earliest_session,
        (SELECT MIN(day) FROM daily_content_engagement) AS earliest_aggregate,
        (SELECT COUNT(*) FROM sessions) AS session_count
    `);

    const row = result.rows[0] as {
      earliest_session: string | null;
      earliest_aggregate: string | null;
      session_count: string;
    };

    const sessionCount = parseInt(row.session_count, 10);

    // No sessions = nothing to rebuild
    if (sessionCount === 0 || !row.earliest_session) {
      return { needsRebuild: false };
    }

    // No aggregate data yet = definitely needs rebuild
    if (!row.earliest_aggregate) {
      return { needsRebuild: true, reason: 'No aggregate data exists' };
    }

    const sessionDate = new Date(row.earliest_session);
    const aggregateDate = new Date(row.earliest_aggregate);
    const daysDiff = (aggregateDate.getTime() - sessionDate.getTime()) / (24 * 60 * 60 * 1000);

    // If aggregates are missing more than 7 days of history, trigger rebuild
    if (daysDiff > 7) {
      return {
        needsRebuild: true,
        reason: `Aggregates missing ${Math.round(daysDiff)} days of historical data`,
      };
    }

    return { needsRebuild: false };
  } catch (err) {
    console.warn('[TimescaleDB] Error checking aggregate status:', err);
    return { needsRebuild: false };
  }
}

// The DB health interval calls getTimescaleStatus every 10s; without a cache
// that fans out into four timescaledb_information catalog scans per tick. These
// values only drift on chunk/aggregate topology changes (init, rebuild), which
// invalidate the cache explicitly, so a 5-minute TTL is safe.
const TIMESCALE_STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
let timescaleStatusCache: { value: TimescaleStatus; expiresAt: number } | null = null;

/**
 * Drop the cached TimescaleDB status and the cached compression horizon. Call
 * after DDL that changes topology or compresses/decompresses chunks.
 */
export function invalidateTimescaleStatusCache(): void {
  timescaleStatusCache = null;
  horizonCache = null;
}

async function computeTimescaleStatus(): Promise<TimescaleStatus> {
  const extensionInstalled = await isTimescaleInstalled();

  if (!extensionInstalled) {
    return {
      extensionInstalled: false,
      sessionsIsHypertable: false,
      compressionEnabled: false,
      continuousAggregates: [],
      chunkCount: 0,
    };
  }

  return {
    extensionInstalled: true,
    sessionsIsHypertable: await isSessionsHypertable(),
    compressionEnabled: await isCompressionEnabled(),
    continuousAggregates: await getContinuousAggregates(),
    chunkCount: await getChunkCount(),
  };
}

/**
 * Names of the sessions continuous aggregates whose defining query reads any of these sessions
 * columns, from the catalog's dependency entries on the aggregate's direct view. A whole-row
 * reference (refobjsubid = 0) is not detected, so an aggregate reading the whole row must not rely on this.
 */
export async function aggregatesReadingSessionColumns(columns: string[]): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT DISTINCT c.user_view_name AS name
    FROM _timescaledb_catalog.continuous_agg c
    JOIN pg_rewrite r ON r.ev_class = format('%I.%I', c.direct_view_schema, c.direct_view_name)::regclass
    JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
      AND d.refclassid = 'pg_class'::regclass AND d.refobjid = 'sessions'::regclass
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE a.attname = ANY(${sql.param(columns)}::text[])
  `);
  return (result.rows as { name: string }[]).map((row) => row.name);
}

/**
 * Get current TimescaleDB status. Cached in-process for 5 minutes; the catalog
 * queries behind it are otherwise re-run on every DB health tick.
 */
export async function getTimescaleStatus(): Promise<TimescaleStatus> {
  const now = Date.now();
  if (timescaleStatusCache && timescaleStatusCache.expiresAt > now) {
    return timescaleStatusCache.value;
  }

  const value = await computeTimescaleStatus();
  timescaleStatusCache = { value, expiresAt: now + TIMESCALE_STATUS_CACHE_TTL_MS };
  return value;
}

/**
 * Warn when the database image ships a newer extension than the one the
 * database is running. Swapping the image alone never updates the extension,
 * so without this the drift is invisible until something breaks.
 */
export async function warnOnTimescaleVersionDrift(log: {
  warn: (msg: string) => void;
}): Promise<void> {
  const result = await db.execute(sql`
    SELECT name, installed_version, default_version
    FROM pg_available_extensions
    WHERE name IN ('timescaledb', 'timescaledb_toolkit')
      AND installed_version IS NOT NULL
      AND installed_version != default_version
  `);

  for (const row of result.rows as {
    name: string;
    installed_version: string;
    default_version: string;
  }[]) {
    log.warn(
      `TimescaleDB extension "${row.name}" is at ${row.installed_version} but the database ` +
        `image ships ${row.default_version}. Set TIMESCALEDB_AUTO_UPDATE=true to let Tracearr ` +
        `update it at boot, or run as the extension owner: ` +
        `psql -X -d <database> -c 'ALTER EXTENSION ${row.name} UPDATE'`
    );
  }
}

/**
 * Update TimescaleDB extensions to the latest version available on the system.
 *
 * MUST run before migrations or any queries that touch timescaledb objects
 * (e.g. timescaledb_information.*), because once the old extension version is
 * loaded into a PostgreSQL backend session it cannot be updated in that session.
 */
export async function updateTimescaleExtensions(): Promise<void> {
  // Check which extensions need updating (fine to use the pool for this read)
  const result = await db.execute(sql`
    SELECT name, installed_version, default_version
    FROM pg_available_extensions
    WHERE name IN ('timescaledb', 'timescaledb_toolkit')
      AND installed_version IS NOT NULL
      AND installed_version != default_version
  `);

  const extensions = result.rows as {
    name: string;
    installed_version: string;
    default_version: string;
  }[];
  if (extensions.length === 0) return;

  // ALTER EXTENSION must be the FIRST statement in a PostgreSQL session. TimescaleDB's
  // hooks fire on any prior query (even SELECT 1), marking the old version as "loaded"
  // in the backend, which blocks the update. A fresh connection avoids this.
  const client = createRawPgClient('extension-update');
  try {
    await client.connect();
    for (const row of extensions) {
      console.info(
        `[TimescaleDB] Updating extension ${row.name} from ${row.installed_version} to ${row.default_version}`
      );
      await client.query(`ALTER EXTENSION "${row.name}" UPDATE`);
    }
  } finally {
    await client.end().catch(() => {
      /* ignore cleanup errors */
    });
  }

  // Recreate the pool so new connections pick up the updated extension.
  // Prepared statements are rebuilt by initPreparedStatements() later in the
  // startup sequence (after migrations), so no need to do it here.
  // If updateTimescaleExtensions() is ever called outside of initializeServices(),
  // you will need to call initPreparedStatements() immediately after.
  await recreatePool();
}

/**
 * Initialize TimescaleDB for the sessions table
 *
 * This function is idempotent and safe to run on:
 * - Fresh installs (sets everything up)
 * - Existing installs with TimescaleDB already configured (no-op)
 * - Partially configured installs (completes setup)
 * - Installs without TimescaleDB extension (graceful skip)
 */
export async function initTimescaleDB(): Promise<{
  success: boolean;
  status: TimescaleStatus;
  actions: string[];
  /**
   * Set when a historical aggregate backfill still needs to run. The caller
   * (index.ts) should invoke runAggregateBackfill(targetVersion) in the
   * background after the server starts listening.
   */
  backfillPending?: AggregateBackfillMarker;
}> {
  const actions: string[] = [];

  // Check if TimescaleDB extension is available
  const hasExtension = await isTimescaleInstalled();
  if (!hasExtension) {
    return {
      success: true, // Not a failure - just no TimescaleDB
      status: {
        extensionInstalled: false,
        sessionsIsHypertable: false,
        compressionEnabled: false,
        continuousAggregates: [],
        chunkCount: 0,
      },
      actions: ['TimescaleDB extension not installed - skipping setup'],
    };
  }

  actions.push('TimescaleDB extension found');

  // Ensure Community Edition (timescaledb.license = 'timescale') is active.
  // Compression, continuous aggregates, and retention policies all require it.
  // The Timescale License is free for self-hosted use — the only restriction is
  // offering TimescaleDB itself as a managed database service.
  // TimescaleDB's check hook only accepts PGC_S_FILE and PGC_S_ARGV sources,
  // so ALTER SYSTEM + reload is the only programmatic way to set this.
  try {
    const licenseResult = await db.execute(sql`SHOW timescaledb.license`);
    const license = (licenseResult.rows[0] as { timescaledb_license?: string } | undefined)
      ?.timescaledb_license;
    if (license === 'apache') {
      console.warn(
        '[TimescaleDB] Apache license detected — switching to Community Edition (free for self-hosted use)'
      );
      await db.execute(sql`ALTER SYSTEM SET timescaledb.license = 'timescale'`);
      await db.execute(sql`SELECT pg_reload_conf()`);
      actions.push('Switched to Community Edition license');
    }
  } catch (err) {
    console.warn(
      '[TimescaleDB] Could not verify or set license. If you see compression errors, ' +
        "add timescaledb.license = 'timescale' to your PostgreSQL configuration. " +
        'See: https://docs.timescale.com/about/latest/timescaledb-editions/',
      err
    );
  }

  // Enable Toolkit if available - not using any hyperfunctions yet but might later
  const toolkitAvailable = await isToolkitAvailableOnSystem();
  if (toolkitAvailable) {
    const toolkitInstalled = await isToolkitInstalled();
    if (!toolkitInstalled) {
      await db.execute(sql`CREATE EXTENSION IF NOT EXISTS timescaledb_toolkit`);
      actions.push('TimescaleDB Toolkit extension enabled');
    } else {
      actions.push('TimescaleDB Toolkit extension already enabled');
    }
  } else {
    actions.push('TimescaleDB Toolkit not available (optional - using standard aggregates)');
  }

  // Check if sessions is already a hypertable
  const isHypertable = await isSessionsHypertable();
  if (!isHypertable) {
    await convertToHypertable();
    actions.push('Converted sessions table to hypertable');
  } else {
    actions.push('Sessions already a hypertable');
  }

  // Widen the chunk interval for existing hypertables. Idempotent and applies
  // only to chunks created after this point; existing chunks keep their size.
  try {
    await db.execute(sql`SELECT set_chunk_time_interval('sessions', INTERVAL '30 days')`);
    actions.push('Set sessions chunk_time_interval to 30 days');
  } catch (err) {
    console.warn('[TimescaleDB] Failed to set sessions chunk_time_interval:', err);
    actions.push('Chunk interval: could not set (non-fatal)');
  }

  // Check and create continuous aggregates
  // getContinuousAggregates() only covers the sessions hypertable; library_stats_daily
  // and content_quality_daily live on library_snapshots, so include both here or they'd
  // always show as "missing" below regardless of whether they actually exist.
  const existingAggregates = [
    ...(await getContinuousAggregates()),
    ...(await getLibrarySnapshotAggregates()),
  ];

  // IMPORTANT: Only include aggregates that are actively used
  // Old aggregates that are no longer needed are handled separately below
  const expectedAggregates = [
    'daily_content_engagement', // Engagement tracking system
    'user_media_plays_daily', // Identity-aware plays aggregate
    'daily_bandwidth_by_user', // Bandwidth analytics
    'library_stats_daily', // Library statistics aggregate
    'content_quality_daily', // Quality/codec evolution tracking
  ];

  // Remove deprecated aggregates if they still exist (cleanup from v1.4.x)
  // These caused FD exhaustion and lock contention with large histories
  const deprecatedAggregates = [
    'daily_plays_by_user',
    'daily_plays_by_server',
    'daily_stats_summary',
    'hourly_concurrent_streams',
  ];

  for (const deprecated of deprecatedAggregates) {
    if (existingAggregates.includes(deprecated)) {
      try {
        // Remove refresh policy first (prevents "policy not found" errors)
        await db.execute(
          sql.raw(`SELECT remove_continuous_aggregate_policy('${deprecated}', if_exists => true)`)
        );
        // Drop the aggregate itself
        await db.execute(sql.raw(`DROP MATERIALIZED VIEW IF EXISTS ${deprecated} CASCADE`));
        actions.push(`Removed deprecated aggregate: ${deprecated}`);
      } catch (dropErr) {
        console.warn(`[TimescaleDB] Failed to drop deprecated aggregate ${deprecated}:`, dropErr);
      }
    }
  }

  const missingAggregates = expectedAggregates.filter((agg) => !existingAggregates.includes(agg));

  // Check if any "missing" aggregates exist as regular materialized views
  // (e.g., created by migrations for non-TimescaleDB compatibility)
  // If so, drop them so we can recreate as continuous aggregates
  for (const agg of missingAggregates) {
    const dropped = await dropRegularMaterializedViewIfExists(agg, existingAggregates);
    if (dropped) {
      actions.push(
        `Dropped regular materialized view ${agg} (will recreate as continuous aggregate)`
      );
    }
  }

  // Check schema version - auto-rebuild if definitions have changed
  const storedVersion = await getStoredSchemaVersion();
  // Rebuild if: version changed AND this isn't a fresh install (storedVersion > 0)
  // Note: We check storedVersion > 0 instead of existingAggregates.length > 0 because
  // aggregates might have been dropped but we still need to do a full rebuild to
  // recreate the dependent views (content_engagement_summary, etc.)
  const needsRebuild = storedVersion !== AGGREGATE_SCHEMA_VERSION && storedVersion > 0;

  let backfillPending: AggregateBackfillMarker | undefined;

  if (needsRebuild) {
    const leftoverMarker = await getBackfillMarker();
    const canResumeInsteadOfRebuild = shouldResumeBackfillInsteadOfRebuild(
      leftoverMarker,
      AGGREGATE_SCHEMA_VERSION,
      missingAggregates.length
    );

    if (canResumeInsteadOfRebuild && leftoverMarker) {
      // Definitions were already rebuilt for this version; don't throw that materialized work away with another DROP CASCADE.
      await setBackfillMarker(leftoverMarker.targetVersion, true);
      backfillPending = leftoverMarker;
      actions.push(
        `Schema version changed (${storedVersion} → ${AGGREGATE_SCHEMA_VERSION}) but definitions were already rebuilt for this version - resuming pending backfill instead of recreating`
      );
    } else {
      // Only the cheap DDL runs synchronously here (drop/recreate aggregate + view
      // definitions, re-add refresh policies) plus a bounded refresh of the recent
      // window - never the unbounded full-history rescan, which can take long enough
      // to exceed a deploy platform's startup probe budget on large installs. The
      // schema version is intentionally not stored until the background historical
      // backfill (safeFullRefreshAllAggregates, via runAggregateBackfill in index.ts)
      // actually completes, so a crash mid-backfill resumes on the next boot instead
      // of leaving aggregates permanently short of history. Until backfill finishes,
      // aggregate-backed stats show partial (recent) data only.
      actions.push(
        `Schema version changed (${storedVersion} → ${AGGREGATE_SCHEMA_VERSION}) - recreating aggregate definitions`
      );
      const ddlStart = Date.now();
      try {
        // Nobody reads from a server that is starting, and it needs the new definitions
        await rebuildAggregateDefinitions({ attempts: Infinity });
        // Bounded refresh (~7 day window) so recently-viewed dashboards aren't empty
        // while the background historical backfill runs. endTime is capped at the
        // start of today (UTC, matching the aggregates' own `time_bucket('1 day', ...)`
        // grouping) rather than "now" or "tomorrow": these aggregates use
        // materialized_only=false, so real-time aggregation keeps today live by
        // unioning raw sessions newer than the materialization watermark - but
        // refreshing today's bucket at all, even partially, advances that watermark
        // through it, hiding every session recorded afterward until the next
        // scheduled policy tick. Stopping at yesterday's close leaves today on the
        // real-time path and still materializes the rest of the window. The
        // library_snapshots aggregates bucket daily the same way and also use
        // materialized_only=false, so the same cap applies to them - otherwise
        // library_stats_daily/content_quality_daily stay empty until the
        // background backfill finishes even though the log below says recent
        // data is available.
        const startOfTodayUtc = floorToUtcDay(new Date());
        await refreshAggregates({ endTime: startOfTodayUtc });
        await refreshLibraryAggregates(
          new Date(startOfTodayUtc.getTime() - 7 * DAY_MS),
          startOfTodayUtc,
          { delayBetweenBatches: 0 }
        );
        const ddlMs = Date.now() - ddlStart;
        await setBackfillMarker(AGGREGATE_SCHEMA_VERSION, true);
        backfillPending = {
          targetVersion: AGGREGATE_SCHEMA_VERSION,
          startedAt: new Date().toISOString(),
        };
        actions.push(
          `Recreated aggregate definitions in ${ddlMs}ms with recent data available now; ` +
            'full historical backfill scheduled in the background after startup'
        );
      } catch (err) {
        console.error(
          '[TimescaleDB] Failed to recreate aggregate definitions on schema version change:',
          err
        );
        actions.push(
          `Warning: Failed to recreate aggregate definitions: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  } else if (missingAggregates.length > 0) {
    await createContinuousAggregates();
    await setupRefreshPolicies();
    await setStoredSchemaVersion(AGGREGATE_SCHEMA_VERSION);
    actions.push(`Created continuous aggregates: ${missingAggregates.join(', ')}`);
  } else {
    // Ensure version is stored even if aggregates already exist
    if (storedVersion === 0) {
      await setStoredSchemaVersion(AGGREGATE_SCHEMA_VERSION);
    }
    actions.push('All continuous aggregates exist and up-to-date');
  }

  if (!needsRebuild) {
    // A previous boot may have completed the DDL rebuild above but crashed or
    // restarted before the background backfill finished, or the rebuild job may
    // have died between dropping views and refreshing them - resume it instead
    // of silently leaving aggregates with only partial history forever.
    const existingMarker = await getBackfillMarker();
    if (existingMarker) {
      await setBackfillMarker(existingMarker.targetVersion, true);
      backfillPending = existingMarker;
      actions.push(
        `Found pending aggregate backfill from a previous startup (target v${existingMarker.targetVersion}) - resuming in background`
      );
    }
  }

  // Check and enable compression
  const hasCompression = await isCompressionEnabled();
  if (!hasCompression) {
    await enableCompression();
    actions.push('Enabled compression on sessions');
  } else {
    // Check if compression settings need to be fixed (orderby column limit issue)
    const orderbyCorrect = await isCompressionOrderbyCorrect();
    if (!orderbyCorrect) {
      await fixCompressionSettings();
      actions.push('Fixed compression settings (orderby column limit)');
    } else {
      actions.push('Compression already enabled with correct settings');
    }
    // withSessionsCompressionPaused removes the policy for the length of an import or walk
    // and only a clean finish puts it back. compression_enabled stays true without it, so a
    // kill mid-run would otherwise leave old chunks uncompressed until someone noticed.
    await addSessionsCompressionPolicy();
  }

  // Create partial indexes for optimized filtered queries
  try {
    await createPartialIndexes();
    actions.push('Created partial indexes (geo, violations, open-session, transcode)');
  } catch (err) {
    console.warn('Failed to create some partial indexes:', err);
    actions.push('Partial indexes: some may already exist');
  }

  // Create content and device tracking indexes
  try {
    await createContentIndexes();
    actions.push('Created content and device tracking indexes');
  } catch (err) {
    console.warn('Failed to create some content indexes:', err);
    actions.push('Content indexes: some may already exist');
  }

  // Must run unconditionally: the ensureEngagementViews call below is skipped when views exist
  try {
    if (await continuousAggregateExists('user_media_plays_daily')) {
      await ensureUserMediaPlaysIndex();
      actions.push('Ensured user media plays index');
    }
  } catch (err) {
    console.warn('Failed to create user media plays index:', err);
    actions.push('User media plays index: may already exist');
  }

  // Ensure engagement views exist (fixes broken installs and fresh installs)
  // These views depend on daily_content_engagement continuous aggregate
  // Skip if all views already exist to avoid unnecessary DDL on every startup
  try {
    const aggregatesExist = await continuousAggregateExists('daily_content_engagement');
    if (aggregatesExist) {
      const viewsExist = await engagementViewsExist();
      if (!viewsExist) {
        await ensureEngagementViews();
        actions.push('Created missing engagement views');
      } else {
        actions.push('Engagement views already exist');
      }
    }
  } catch (err) {
    console.warn('Failed to create engagement views:', err);
    actions.push('Engagement views: creation skipped (may need manual rebuild)');
  }

  // Topology just changed (hypertable, chunk interval, aggregates, compression) -
  // drop any stale cached status so the returned value reflects this run.
  invalidateTimescaleStatusCache();
  const status = await getTimescaleStatus();

  return {
    success: true,
    status,
    actions,
    backfillPending,
  };
}

/** List of engagement views created by ensureEngagementViews() */
const ENGAGEMENT_VIEWS = [
  'content_engagement_summary',
  'media_plays_daily',
  'episode_continuity_stats',
  'daily_show_intensity',
  'show_engagement_summary',
  'top_content_by_plays',
  'top_shows_by_engagement',
  'user_engagement_profile',
];

/**
 * Check if all engagement views already exist
 */
async function engagementViewsExist(): Promise<boolean> {
  try {
    const viewNames = sql.join(
      ENGAGEMENT_VIEWS.map((v) => sql`${v}`),
      sql`, `
    );
    const result = await db.execute(sql`
      SELECT COUNT(*)::int as count FROM information_schema.views
      WHERE table_schema = 'public'
        AND table_name IN (${viewNames})
    `);
    return (result.rows[0] as { count: number })?.count === ENGAGEMENT_VIEWS.length;
  } catch {
    return false;
  }
}

// media_id-leading composite for per-item watched probes; the cagg's default (media_id, day) can't serve it
async function ensureUserMediaPlaysIndex(executor: Executor = db): Promise<void> {
  await executor.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_user_media_plays_media_user_chain
    ON user_media_plays_daily (media_id, server_user_id, chain_id)
  `);
  await executor.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_user_media_plays_show_user_chain
    ON user_media_plays_daily (show_media_id, server_user_id, chain_id)
    WHERE show_media_id IS NOT NULL
  `);
}

/**
 * Ensure all engagement views exist
 *
 * Creates or replaces all dependent views that sit on top of continuous aggregates.
 * Uses CREATE OR REPLACE VIEW which is idempotent - safe to run every startup.
 *
 * This is called:
 * 1. After rebuildTimescaleViews() recreates aggregates
 * 2. At the end of initTimescaleDB() to fix broken installs and ensure fresh installs have views
 */
async function ensureEngagementViews(executor: Executor = db): Promise<void> {
  // Create content_engagement_summary view
  await executor.execute(sql`
    CREATE OR REPLACE VIEW content_engagement_summary AS
    SELECT
      server_user_id,
      rating_key,
      MAX(media_title) AS media_title,
      MAX(show_title) AS show_title,
      MAX(media_type) AS media_type,
      MAX(content_duration_ms) AS content_duration_ms,
      MAX(thumb_path) AS thumb_path,
      MAX(server_id::text)::uuid AS server_id,
      MAX(media_id::text)::uuid AS media_id,
      MAX(show_media_id::text)::uuid AS show_media_id,
      MAX(season_number) AS season_number,
      MAX(episode_number) AS episode_number,
      MAX(year) AS year,
      SUM(watched_ms) AS cumulative_watched_ms,
      MAX(max_progress_ms) AS max_progress_ms,
      SUM(valid_session_count) AS valid_sessions,
      SUM(total_session_count) AS total_sessions,
      MIN(day) AS first_watched_at,
      MAX(day) AS last_watched_at,
      BOOL_OR(any_marked_watched) AS ever_marked_watched,
      CASE
        WHEN MAX(content_duration_ms) > 0 THEN
          ROUND(100.0 * GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) / MAX(content_duration_ms), 1)
        ELSE 0
      END AS completion_pct,
      CASE
        WHEN MAX(content_duration_ms) > 0 THEN
          GREATEST(
            CASE WHEN COALESCE(MAX(max_progress_ms), 0) >= MAX(content_duration_ms) * 0.85 THEN 1
                 WHEN SUM(watched_ms) >= MAX(content_duration_ms) * 0.85 THEN 1
                 ELSE 0 END,
            FLOOR(SUM(watched_ms)::float / MAX(content_duration_ms))
          )::int
        ELSE 0
      END AS plays,
      CASE
        WHEN MAX(content_duration_ms) > 0 THEN
          CASE
            WHEN SUM(watched_ms) >= MAX(content_duration_ms) * 2.0 THEN 'rewatched'
            WHEN COALESCE(MAX(max_progress_ms), 0) >= MAX(content_duration_ms) * 0.85 THEN 'watched'
            WHEN SUM(watched_ms) >= MAX(content_duration_ms) * 0.85 THEN 'watched'
            WHEN GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) >= MAX(content_duration_ms) * 0.5 THEN 'engaged'
            WHEN GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) >= MAX(content_duration_ms) * 0.2 THEN 'sampled'
            ELSE 'abandoned'
          END
        ELSE 'unknown'
      END AS engagement_tier
    FROM daily_content_engagement
    GROUP BY server_user_id, rating_key
  `);

  await ensureUserMediaPlaysIndex(executor);

  // Per-media-day rollup of user_media_plays_daily with a distinct-user count
  await executor.execute(sql`
    CREATE OR REPLACE VIEW media_plays_daily AS
    SELECT
      day,
      server_id,
      media_id,
      MAX(show_media_id::text)::uuid AS show_media_id,
      MAX(media_type) AS media_type,
      COUNT(DISTINCT chain_id) FILTER (WHERE counted) AS plays,
      SUM(watched_ms) AS watched_ms,
      COUNT(DISTINCT server_user_id) AS unique_users
    FROM user_media_plays_daily
    GROUP BY day, server_id, media_id
  `);

  // Create episode_continuity_stats view (for consecutive episode detection)
  await executor.execute(sql`
    CREATE OR REPLACE VIEW episode_continuity_stats AS
    WITH episode_timeline AS (
      SELECT
        server_user_id,
        grandparent_title AS show_title,
        rating_key,
        started_at,
        stopped_at,
        EXTRACT(EPOCH FROM (
          started_at - LAG(stopped_at) OVER (
            PARTITION BY server_user_id, grandparent_title
            ORDER BY started_at
          )
        )) / 60 AS gap_minutes
      FROM sessions
      WHERE media_type = 'episode'
        AND grandparent_title IS NOT NULL
        AND ${countedSessionSql()}
        AND stopped_at IS NOT NULL
    )
    SELECT
      server_user_id,
      show_title,
      COUNT(*) AS total_episode_watches,
      COUNT(*) FILTER (WHERE gap_minutes IS NOT NULL AND gap_minutes <= 30) AS consecutive_episodes,
      ROUND(100.0 * COUNT(*) FILTER (WHERE gap_minutes IS NOT NULL AND gap_minutes <= 30)
            / NULLIF(COUNT(*) - 1, 0), 1) AS consecutive_pct,
      ROUND(AVG(gap_minutes) FILTER (WHERE gap_minutes IS NOT NULL AND gap_minutes <= 480), 1) AS avg_gap_minutes
    FROM episode_timeline
    GROUP BY server_user_id, show_title
    HAVING COUNT(*) >= 2
  `);

  // Create daily_show_intensity view
  await executor.execute(sql`
    CREATE OR REPLACE VIEW daily_show_intensity AS
    SELECT
      server_user_id,
      show_title,
      day,
      COUNT(DISTINCT rating_key) AS episodes_watched_this_day
    FROM daily_content_engagement
    WHERE media_type = 'episode'
      AND show_title IS NOT NULL
      AND valid_session_count > 0
    GROUP BY server_user_id, show_title, day
  `);

  // Create show_engagement_summary view with intensity metrics
  await executor.execute(sql`
    CREATE OR REPLACE VIEW show_engagement_summary AS
    WITH intensity_stats AS (
      SELECT
        server_user_id,
        show_title,
        COUNT(DISTINCT day) AS total_viewing_days,
        MAX(episodes_watched_this_day) AS max_episodes_in_one_day,
        ROUND(AVG(episodes_watched_this_day), 1) AS avg_episodes_per_viewing_day
      FROM daily_show_intensity
      GROUP BY server_user_id, show_title
    )
    SELECT
      ces.server_user_id,
      ces.show_title,
      MAX(ces.server_id::text)::uuid AS server_id,
      MAX(ces.thumb_path) AS thumb_path,
      MAX(ces.year) AS year,
      COUNT(DISTINCT ces.rating_key) AS unique_episodes_watched,
      COUNT(DISTINCT CONCAT(ces.season_number, '-', ces.episode_number)) AS unique_episode_numbers,
      SUM(ces.plays) AS total_episode_plays,
      SUM(ces.cumulative_watched_ms) AS total_watched_ms,
      ROUND(SUM(ces.cumulative_watched_ms) / 1000.0 / 60 / 60, 1) AS total_watch_hours,
      SUM(ces.valid_sessions) AS total_valid_sessions,
      SUM(ces.total_sessions) AS total_all_sessions,
      MIN(ces.first_watched_at) AS first_watched_at,
      MAX(ces.last_watched_at) AS last_watched_at,
      EXTRACT(DAYS FROM (MAX(ces.last_watched_at) - MIN(ces.first_watched_at)))::int AS viewing_span_days,
      COALESCE(ist.total_viewing_days, 1) AS total_viewing_days,
      COALESCE(ist.max_episodes_in_one_day, 1) AS max_episodes_in_one_day,
      COALESCE(ist.avg_episodes_per_viewing_day, 1.0) AS avg_episodes_per_viewing_day,
      COUNT(*) FILTER (WHERE ces.engagement_tier IN ('watched', 'rewatched')) AS completed_episodes,
      COUNT(*) FILTER (WHERE ces.engagement_tier = 'abandoned') AS abandoned_episodes,
      ROUND(100.0 * COUNT(*) FILTER (WHERE ces.engagement_tier IN ('watched', 'rewatched'))
            / NULLIF(COUNT(*), 0), 1) AS episode_completion_rate
    FROM content_engagement_summary ces
    LEFT JOIN intensity_stats ist ON ces.server_user_id = ist.server_user_id AND ces.show_title = ist.show_title
    WHERE ces.media_type = 'episode' AND ces.show_title IS NOT NULL
    GROUP BY ces.server_user_id, ces.show_title, ist.total_viewing_days, ist.max_episodes_in_one_day, ist.avg_episodes_per_viewing_day
  `);

  // Create top_content_by_plays view
  await executor.execute(sql`
    CREATE OR REPLACE VIEW top_content_by_plays AS
    SELECT
      rating_key,
      media_title,
      show_title,
      media_type,
      content_duration_ms,
      thumb_path,
      server_id,
      year,
      SUM(plays) AS total_plays,
      SUM(cumulative_watched_ms) AS total_watched_ms,
      ROUND(SUM(cumulative_watched_ms) / 1000.0 / 60 / 60, 1) AS total_watch_hours,
      COUNT(DISTINCT server_user_id) AS unique_viewers,
      SUM(valid_sessions) AS total_valid_sessions,
      SUM(total_sessions) AS total_all_sessions,
      COUNT(*) FILTER (WHERE engagement_tier IN ('watched', 'rewatched')) AS completions,
      COUNT(*) FILTER (WHERE engagement_tier = 'rewatched') AS rewatches,
      COUNT(*) FILTER (WHERE engagement_tier = 'abandoned') AS abandonments,
      COUNT(*) FILTER (WHERE engagement_tier = 'sampled') AS samples,
      ROUND(100.0 * COUNT(*) FILTER (WHERE engagement_tier IN ('watched', 'rewatched'))
            / NULLIF(COUNT(*), 0), 1) AS completion_rate,
      ROUND(100.0 * COUNT(*) FILTER (WHERE engagement_tier = 'abandoned')
            / NULLIF(COUNT(*), 0), 1) AS abandonment_rate
    FROM content_engagement_summary
    GROUP BY rating_key, media_title, show_title, media_type, content_duration_ms, thumb_path, server_id, year
  `);

  // Create top_shows_by_engagement with enhanced binge score
  await executor.execute(sql`
    CREATE OR REPLACE VIEW top_shows_by_engagement AS
    SELECT
      ses.show_title,
      MAX(ses.server_id::text)::uuid AS server_id,
      MAX(ses.thumb_path) AS thumb_path,
      MAX(ses.year) AS year,
      SUM(ses.unique_episodes_watched) AS total_episode_views,
      SUM(ses.total_watch_hours) AS total_watch_hours,
      -- Count distinct people, not distinct accounts: a merged identity watching
      -- from two server accounts is one viewer.
      COUNT(DISTINCT su.user_id) AS unique_viewers,
      SUM(ses.total_valid_sessions) AS total_valid_sessions,
      SUM(ses.total_all_sessions) AS total_all_sessions,
      ROUND(AVG(ses.unique_episodes_watched), 1) AS avg_episodes_per_viewer,
      ROUND(AVG(ses.episode_completion_rate), 1) AS avg_completion_rate,
      ROUND(AVG(ses.avg_episodes_per_viewing_day), 1) AS avg_daily_intensity,
      ROUND(AVG(ses.max_episodes_in_one_day), 1) AS avg_max_daily_episodes,
      ROUND(AVG(COALESCE(ecs.consecutive_pct, 0)), 1) AS avg_consecutive_pct,
      ROUND(AVG(
        CASE
          WHEN ses.viewing_span_days > 0 THEN ses.unique_episodes_watched / (ses.viewing_span_days / 7.0)
          ELSE ses.unique_episodes_watched * 7
        END
      ), 1) AS avg_velocity,
      -- Enhanced Binge Score (0-100 scale):
      -- 40% Volume×Quality + 30% Daily Intensity + 20% Continuity + 10% Velocity
      ROUND(
        (
          LEAST(AVG(ses.unique_episodes_watched) * AVG(ses.episode_completion_rate) / 100, 40) * 1.0
          + LEAST(AVG(ses.avg_episodes_per_viewing_day) * 6, 30)
          + AVG(COALESCE(ecs.consecutive_pct, 0)) * 0.2
          + LEAST(AVG(
              CASE
                WHEN ses.viewing_span_days > 0 THEN ses.unique_episodes_watched / (ses.viewing_span_days / 7.0)
                ELSE ses.unique_episodes_watched * 7
              END
            ), 20) * 0.5
        ),
      1) AS binge_score
    FROM show_engagement_summary ses
    JOIN server_users su ON su.id = ses.server_user_id
    LEFT JOIN episode_continuity_stats ecs
      ON ses.server_user_id = ecs.server_user_id AND ses.show_title = ecs.show_title
    GROUP BY ses.show_title
  `);

  // Create user_engagement_profile view
  await executor.execute(sql`
    CREATE OR REPLACE VIEW user_engagement_profile AS
    SELECT
      server_user_id,
      COUNT(DISTINCT rating_key) AS content_started,
      SUM(plays) AS total_plays,
      SUM(cumulative_watched_ms)::bigint AS total_watched_ms,
      ROUND(SUM(cumulative_watched_ms) / 1000.0 / 60 / 60, 1) AS total_watch_hours,
      SUM(valid_sessions) AS valid_session_count,
      SUM(total_sessions) AS total_session_count,
      COUNT(*) FILTER (WHERE engagement_tier = 'abandoned') AS abandoned_count,
      COUNT(*) FILTER (WHERE engagement_tier = 'sampled') AS sampled_count,
      COUNT(*) FILTER (WHERE engagement_tier = 'engaged') AS engaged_count,
      COUNT(*) FILTER (WHERE engagement_tier = 'watched') AS watched_count,
      COUNT(*) FILTER (WHERE engagement_tier = 'rewatched') AS rewatched_count,
      ROUND(100.0 * COUNT(*) FILTER (WHERE engagement_tier IN ('watched', 'rewatched'))
            / NULLIF(COUNT(*), 0), 1) AS completion_rate,
      CASE
        WHEN COUNT(*) = 0 THEN 'inactive'
        WHEN COUNT(*) FILTER (WHERE engagement_tier = 'rewatched') > COUNT(*) * 0.2 THEN 'rewatcher'
        WHEN COUNT(*) FILTER (WHERE engagement_tier IN ('watched', 'rewatched')) > COUNT(*) * 0.7 THEN 'completionist'
        WHEN COUNT(*) FILTER (WHERE engagement_tier = 'abandoned') > COUNT(*) * 0.5 THEN 'sampler'
        ELSE 'casual'
      END AS behavior_type,
      MODE() WITHIN GROUP (ORDER BY media_type) AS favorite_media_type
    FROM content_engagement_summary
    GROUP BY server_user_id
  `);
}

/**
 * Creates the empty view a rebuild fills beside library_stats_daily, in place of one an earlier
 * rebuild left unfinished. Columns the old view lacks read as null from it until it is replaced,
 * so that pages asking for them keep working and show the whole history meanwhile.
 */
async function startLibraryStats(def: AggregateDefinition): Promise<void> {
  await withoutHoldingUpReaders(async (tx) => {
    await switchLibrarySnapshotRetention(tx, false);
    await tx.execute(sql.raw(`DROP MATERIALIZED VIEW IF EXISTS ${LIBRARY_STATS_NEXT} CASCADE`));
    await tx.execute(sql.raw(def.sql.replace(def.name, LIBRARY_STATS_NEXT)));
    const result = await tx.execute(sql`
      SELECT string_agg(
          format(', NULL::%s AS %I', format_type(new.atttypid, new.atttypmod), new.attname),
          '' ORDER BY new.attnum
        ) AS columns,
        rtrim(pg_get_viewdef('library_stats_daily'::regclass), ';') AS definition
      FROM pg_attribute new
      WHERE new.attrelid = ${LIBRARY_STATS_NEXT}::regclass AND new.attnum > 0
        AND NOT EXISTS (
          SELECT 1 FROM pg_attribute old
          WHERE old.attrelid = 'library_stats_daily'::regclass AND old.attname = new.attname
        )
    `);
    const missing = result.rows[0] as { columns: string | null; definition: string } | undefined;
    if (missing?.columns) {
      await tx.execute(
        sql.raw(
          `CREATE OR REPLACE VIEW library_stats_daily AS SELECT old.*${missing.columns} FROM (${missing.definition}) old`
        )
      );
    }
  }, Infinity);
}

let differenceReported = false;
const SWAP_ATTEMPTS = 10;

/**
 * Puts the view a rebuild filled in the place of library_stats_daily, if it has every day the old
 * one stored for each library, with the same value in each column both have. Left out of that are
 * days before the date floor, which no view should have, and those of deleted servers, for which
 * library_snapshots takes no rows. False when it does not, and then the old view stays.
 */
async function replaceLibraryStats(): Promise<boolean> {
  const def = getAggregateDefinitions().find(({ name }) => name === 'library_stats_daily');
  if (!def) return false;
  let outcome: 'replaced' | 'differs' | 'in use' = 'in use';
  for (let attempt = 1; attempt <= SWAP_ATTEMPTS && outcome === 'in use'; attempt++) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 10_000));
    outcome = await db
      .transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCKS.librarySnapshotCleanupSwitch})`
        );
        const next = await relationsOf(LIBRARY_STATS_NEXT, tx);
        const old = await relationsOf('library_stats_daily', tx);
        if (!next || !old) return next ? 'differs' : 'replaced';
        const columns = old.columns.filter((name) => next.columns.includes(name));
        const today = floorToUtcDay(new Date());
        if (
          await hasRowsMissingFrom(tx, columns, old.stored, next.stored, LIBRARY_DATE_FLOOR, today)
        ) {
          return 'differs';
        }
        // Behind a long reader, such as a backup, every page that reads the view would queue too
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx.execute(sql`DROP MATERIALIZED VIEW library_stats_daily CASCADE`);
        await tx.execute(
          sql.raw(`ALTER MATERIALIZED VIEW ${LIBRARY_STATS_NEXT} RENAME TO library_stats_daily`)
        );
        await addRefreshPolicy(def, tx);
        return 'replaced';
      })
      .catch((error: unknown) => {
        if (isLockTimeout(error)) return 'in use';
        throw error;
      });
  }

  if (outcome === 'in use') {
    console.warn('[TimescaleDB] library_stats_daily was in use throughout; replacing it later');
  } else if (outcome === 'differs' && !differenceReported) {
    differenceReported = true;
    console.error(
      '[TimescaleDB] The rebuilt library_stats_daily differs from the one in use, which stays. ' +
        'Old library snapshots are kept until a later try matches.'
    );
  }
  return outcome === 'replaced';
}

function isLockTimeout(error: unknown): boolean {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return (cause as { code?: string }).code === '55P03';
}

/**
 * Drop and recreate all continuous aggregate definitions plus dependent
 * engagement views (steps 1-4 of a full rebuild). This is DDL-only - no
 * historical data is refreshed - so it completes in seconds even on large
 * installs. Shared by rebuildTimescaleViews() and the startup version-mismatch
 * path in initTimescaleDB(), which schedules the (potentially slow) historical
 * refresh separately via runAggregateBackfill() after the server is listening.
 *
 * A view goes together with `onFirstDrop` or not at all. While a long reader such as a backup has
 * the first one, nothing has changed, and `attempts` says when to give up with a
 * LibraryHistoryBusyError. From then on it waits for as long as it takes, as the engagement views
 * are missing until the end.
 */
async function rebuildAggregateDefinitions(
  options: {
    report?: (step: number, message: string) => void;
    attempts?: number;
    onFirstDrop?: (tx: Executor) => Promise<void>;
  } = {}
): Promise<void> {
  const { report, attempts, onFirstDrop } = options;
  const definitions = getAggregateDefinitions();

  // Step 1: Replace the existing continuous aggregates (CASCADE will drop dependent views)
  report?.(1, 'Replacing existing continuous aggregates...');
  let dropped = false;
  let libraryStats: AggregateDefinition | undefined;
  for (const def of definitions) {
    if (!(await continuousAggregateExists(def.name))) continue;
    if (def.name === 'library_stats_daily') {
      libraryStats = def;
      continue;
    }
    await withoutHoldingUpReaders(
      async (tx) => {
        if (!dropped) await onFirstDrop?.(tx);
        await tx.execute(sql.raw(`DROP MATERIALIZED VIEW ${def.name} CASCADE`));
        await tx.execute(sql.raw(def.sql));
      },
      dropped ? Infinity : attempts
    ).catch((error: unknown) => {
      if (!(error instanceof LibraryHistoryBusyError)) throw error;
      throw new LibraryHistoryBusyError(
        'Something is reading the views for long, such as a backup, so nothing was rebuilt. Try again after that.'
      );
    });
    dropped = true;
  }
  if (!dropped) await onFirstDrop?.(db);
  // library_stats_daily stays in use until the view started beside it can replace it
  if (libraryStats) await startLibraryStats(libraryStats);

  // Step 2: Create those that were missing
  report?.(2, 'Creating missing continuous aggregates...');
  for (const def of definitions) {
    await createAggregate(def);
  }
  await initLibrarySnapshotsHypertable();

  // Step 3: Add refresh policies for all aggregates
  report?.(3, 'Setting up refresh policies...');
  for (const def of definitions) {
    await addRefreshPolicy(def);
  }

  // Step 4: Create all engagement views
  report?.(4, 'Creating engagement views...');
  await withoutHoldingUpReaders(ensureEngagementViews, Infinity);
}

/** Options for rebuildTimescaleViews */
export interface RebuildTimescaleViewsOptions {
  /** Refresh all historical data after the rebuild (can take minutes/hours), or at the next start */
  fullRefresh?: boolean;
  /** Optional callback for progress updates */
  progressCallback?: (step: number, total: number, message: string) => void;
}

/**
 * Rebuild TimescaleDB views and continuous aggregates
 *
 * Drops and recreates all continuous aggregates.
 * Called automatically when schema version changes, or manually to recover from broken views.
 *
 * @param options - Rebuild options including fullRefresh and progressCallback
 */
export async function rebuildTimescaleViews(
  options?: RebuildTimescaleViewsOptions | ((step: number, total: number, message: string) => void)
): Promise<{ success: boolean; message: string }> {
  // Handle legacy signature (just progressCallback) for backwards compatibility
  const opts: RebuildTimescaleViewsOptions =
    typeof options === 'function' ? { progressCallback: options } : (options ?? {});
  const { fullRefresh = false, progressCallback } = opts;
  const hasExtension = await isTimescaleInstalled();
  if (!hasExtension) {
    return {
      success: false,
      message: 'TimescaleDB extension not installed',
    };
  }

  const totalSteps = fullRefresh ? 6 : 5;
  const report = (step: number, msg: string) => {
    progressCallback?.(step, totalSteps, msg);
  };

  const lock = await tryAcquireBackfillLock();
  if (!lock) {
    return {
      success: false,
      message:
        'The views are still being filled after the last start. Try again when that is done.',
    };
  }
  try {
    // The next startup refreshes everything if this process dies halfway. With an older version
    // stored it recreates the definitions anyway, which a marker would keep it from doing.
    const marks = (await getStoredSchemaVersion()) === AGGREGATE_SCHEMA_VERSION;
    await rebuildAggregateDefinitions({
      report,
      onFirstDrop: async (tx) => {
        if (marks) await setBackfillMarker(AGGREGATE_SCHEMA_VERSION, false, tx);
        else await updateBackfillMarker({ onlyLibraryLeft: false }, tx);
      },
    });

    // Step 5: Optionally refresh historical data
    if (fullRefresh) {
      report(5, 'Refreshing historical data (this may take a while)...');
      const failed = await refreshPlayHistory({
        onProgress: ({ percentComplete }) => report(5, `Refreshing plays: ${percentComplete}%`),
      });
      if (failed.length > 0) {
        throw new Error(`${failedRanges(failed)} could not be refreshed`);
      }
      await updateBackfillMarker({ onlyLibraryLeft: true });
    } else {
      report(5, 'Skipping historical refresh - the next start does it');
    }
    const { failed } = await refreshLibraryHistory({
      onProgress: ({ percentComplete }) =>
        report(5, `Refreshing library history: ${percentComplete}%`),
    });
    if (failed.length > 0) {
      throw new Error(`${failed.length} batch(es) of library history could not be refreshed`);
    }
    if (marks && fullRefresh) await clearBackfillMarker();
    if (fullRefresh) report(6, 'Historical data refresh complete');

    invalidateTimescaleStatusCache();

    return {
      success: true,
      message: fullRefresh
        ? 'Successfully rebuilt all TimescaleDB views with full data refresh'
        : 'Successfully rebuilt all TimescaleDB views',
    };
  } catch (error) {
    if (error instanceof LibraryHistoryBusyError) throw error;
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[TimescaleDB] Failed to rebuild views:', error);
    return {
      success: false,
      message: `Failed to rebuild views: ${message}`,
    };
  } finally {
    await releaseBackfillLock(lock);
  }
}

// ============================================================================
// Library Snapshots Hypertable
// ============================================================================

/**
 * Check if library_snapshots table is already a hypertable
 */
async function isLibrarySnapshotsHypertable(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM timescaledb_information.hypertables
        WHERE hypertable_name = 'library_snapshots'
      ) as is_hypertable
    `);
    return (result.rows[0] as { is_hypertable: boolean })?.is_hypertable ?? false;
  } catch {
    return false;
  }
}

/**
 * Convert library_snapshots table to a TimescaleDB hypertable
 *
 * Uses 1-day chunk intervals to match daily snapshot cadence.
 * Primary key modified to composite (id, snapshot_time) for hypertable requirements.
 */
async function convertLibrarySnapshotsToHypertable(): Promise<void> {
  // Check if snapshot_time already in primary key
  const pkResult = await db.execute(sql`
    SELECT constraint_name
    FROM information_schema.table_constraints
    WHERE table_name = 'library_snapshots'
    AND constraint_type = 'PRIMARY KEY'
  `);

  const pkName = (pkResult.rows[0] as { constraint_name: string })?.constraint_name;

  if (pkName) {
    const pkColsResult = await db.execute(sql`
      SELECT column_name
      FROM information_schema.key_column_usage
      WHERE table_name = 'library_snapshots'
      AND constraint_name = ${pkName}
    `);

    const pkColumns = (pkColsResult.rows as { column_name: string }[]).map((r) => r.column_name);

    if (!pkColumns.includes('snapshot_time')) {
      // Drop existing primary key
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(pkName)) {
        await db.execute(
          sql`ALTER TABLE "library_snapshots" DROP CONSTRAINT IF EXISTS ${sql.identifier(pkName)}`
        );
      }

      // Add composite primary key including time dimension
      await db.execute(sql`
        ALTER TABLE "library_snapshots" ADD PRIMARY KEY ("id", "snapshot_time")
      `);
    }
  }

  // Convert to hypertable with 1-day chunks (matches daily snapshot cadence)
  await db.execute(sql`
    SELECT create_hypertable('library_snapshots', 'snapshot_time',
      chunk_time_interval => INTERVAL '1 day',
      migrate_data => true,
      if_not_exists => true
    )
  `);
}

/**
 * Enable compression on library_snapshots hypertable
 *
 * Compression activates after 3 days to allow enrichment jobs to complete.
 * Segmentby uses server_id and library_id (low cardinality) to prevent explosion.
 */
async function enableLibrarySnapshotsCompression(): Promise<void> {
  // Enable compression settings with segmentby for efficient queries
  await db.execute(sql`
    ALTER TABLE library_snapshots SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'server_id, library_id'
    )
  `);

  // Compress chunks older than 3 days (allows enrichment to complete)
  await db.execute(sql`
    SELECT add_compression_policy('library_snapshots', INTERVAL '3 days', if_not_exists => true)
  `);
}

const POLICY_START_MS = 1000;
const POLICY_WAIT_MS = 60_000;

/**
 * alter_job fails when another session changes the same job at that moment, so every switch waits
 * its turn. The policy stays off while a rebuild of library_stats_daily is unfinished, expired days
 * are refreshed, or a job holds it off.
 */
async function switchLibrarySnapshotRetention(
  tx: Pick<typeof db, 'execute'>,
  scheduled: boolean
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCKS.librarySnapshotCleanupSwitch})`
  );
  await tx.execute(sql`
    SELECT alter_job(job_id, scheduled => ${scheduled})
    FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
      ${
        scheduled
          ? sql`AND to_regclass(${LIBRARY_STATS_NEXT}) IS NULL
              AND pg_try_advisory_xact_lock(${ADVISORY_LOCKS.expiredLibrarySnapshots})
              AND pg_try_advisory_xact_lock(${ADVISORY_LOCKS.librarySnapshotCleanupOff})`
          : sql``
      }
  `);
}

/**
 * Switches the cleanup of raw snapshots on or off. Off returns once no run of the policy is going,
 * as that would go on dropping. On does nothing while expired days are refreshed anywhere or a
 * rebuild is unfinished.
 */
export async function setLibrarySnapshotRetentionScheduled(scheduled: boolean): Promise<void> {
  const wasScheduled = await db.transaction(async (tx) => {
    const paused = await isLibrarySnapshotRetentionPaused(tx);
    await switchLibrarySnapshotRetention(tx, scheduled);
    return !paused;
  });
  if (scheduled) return;
  // The scheduler may be starting a run it picked up right before the switch
  if (wasScheduled) await new Promise((resolve) => setTimeout(resolve, POLICY_START_MS));
  for (let waited = 0; await isLibrarySnapshotRetentionRunning(); waited += POLICY_START_MS) {
    if (waited >= POLICY_WAIT_MS) throw new LibraryHistoryBusyError();
    await new Promise((resolve) => setTimeout(resolve, POLICY_START_MS));
  }
}

/** By its process: job_stats goes on saying a run is going when the database died during it. */
async function isLibrarySnapshotRetentionRunning(): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM timescaledb_information.jobs j
      JOIN pg_stat_activity a ON a.application_name = j.application_name
      WHERE j.proc_name = 'policy_retention' AND j.hypertable_name = 'library_snapshots'
        AND a.datname = current_database()
    ) AS running
  `);
  return (result.rows[0] as { running: boolean } | undefined)?.running === true;
}

export async function isLibrarySnapshotRetentionPaused(
  executor: Pick<typeof db, 'execute'> = db
): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM timescaledb_information.jobs
      WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
        AND NOT scheduled
    ) AS paused
  `);
  return (result.rows[0] as { paused: boolean } | undefined)?.paused === true;
}

/**
 * Add retention policy to library_snapshots hypertable
 *
 * Drops chunks older than 90 days automatically. Aggregates (library_stats_daily)
 * preserve summarized history indefinitely, so raw data only needs short retention.
 * Matches manual cleanup_old_chunks job retention period.
 */
async function addLibrarySnapshotsRetention(): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${ADVISORY_LOCKS.librarySnapshotCleanupSwitch})`
    );
    const paused = await isLibrarySnapshotRetentionPaused(tx);
    // Remove any existing policy first to ensure we update the interval
    // (add_retention_policy with if_not_exists won't change existing policies)
    await tx.execute(sql`SELECT remove_retention_policy('library_snapshots', if_exists => true)`);
    await tx.execute(sql`
      SELECT add_retention_policy(
        'library_snapshots',
        make_interval(days => ${LIBRARY_SNAPSHOT_RETENTION_DAYS}),
        if_not_exists => true
      )
    `);
    // Whatever switched it off still needs the raw snapshots, and a new policy runs right away
    if (paused) await switchLibrarySnapshotRetention(tx, false);
  });
}

/**
 * Check if compression is enabled on library_snapshots
 */
async function isLibrarySnapshotsCompressionEnabled(): Promise<boolean> {
  try {
    const result = await db.execute(sql`
      SELECT compression_enabled
      FROM timescaledb_information.hypertables
      WHERE hypertable_name = 'library_snapshots'
    `);
    return (result.rows[0] as { compression_enabled: boolean })?.compression_enabled ?? false;
  } catch {
    return false;
  }
}

/**
 * Initialize library_snapshots as a TimescaleDB hypertable
 *
 * This function is idempotent and safe to run multiple times:
 * - Converts table to hypertable with 1-day chunks
 * - Enables compression after 3-day window (allows enrichment to complete)
 * - Adds 90-day retention policy, switched off if the one before it was
 *
 * Runs only when a library aggregate has to be created: on a fresh install, when one is missing,
 * and in a rebuild. An ordinary startup does not come here, so a policy left switched off is
 * switched on again by enqueueLibraryHistoryTrimIfNeeded instead.
 */
export async function initLibrarySnapshotsHypertable(): Promise<{
  success: boolean;
  actions: string[];
}> {
  const actions: string[] = [];

  // Check if TimescaleDB extension is available
  const hasExtension = await isTimescaleInstalled();
  if (!hasExtension) {
    return {
      success: true, // Not a failure - just no TimescaleDB
      actions: ['TimescaleDB extension not installed - skipping library_snapshots setup'],
    };
  }

  // Check if table exists (might not if migration hasn't run)
  const tableExists = await db.execute(sql`
    SELECT EXISTS(
      SELECT 1 FROM information_schema.tables
      WHERE table_name = 'library_snapshots'
    ) as exists
  `);

  if (!(tableExists.rows[0] as { exists: boolean })?.exists) {
    return {
      success: true,
      actions: ['library_snapshots table does not exist yet - skipping hypertable setup'],
    };
  }

  // Convert to hypertable if not already
  const isHypertable = await isLibrarySnapshotsHypertable();
  if (!isHypertable) {
    await convertLibrarySnapshotsToHypertable();
    actions.push('Converted library_snapshots to hypertable with 1-day chunks');
  } else {
    actions.push('library_snapshots already a hypertable');
  }

  // Enable compression (idempotent)
  const hasCompression = await isLibrarySnapshotsCompressionEnabled();
  if (!hasCompression) {
    await enableLibrarySnapshotsCompression();
    actions.push('Enabled compression on library_snapshots (3-day window)');
  } else {
    actions.push('Compression already enabled on library_snapshots');
  }

  // Add retention policy (idempotent via if_not_exists)
  await addLibrarySnapshotsRetention();
  actions.push('Ensured 90-day retention policy on library_snapshots');

  // Check and create library continuous aggregates
  const existingLibraryAggregates = await getLibrarySnapshotAggregates();
  const expectedLibraryAggregates = ['library_stats_daily', 'content_quality_daily'];
  const missingLibraryAggregates = expectedLibraryAggregates.filter(
    (agg) => !existingLibraryAggregates.includes(agg)
  );

  if (missingLibraryAggregates.length > 0) {
    await createLibraryAggregates();
    // Setup refresh policies for library aggregates
    const definitions = getAggregateDefinitions();
    for (const def of definitions.filter(
      (d) => d.name === 'library_stats_daily' || d.name === 'content_quality_daily'
    )) {
      await addRefreshPolicy(def);
    }
    actions.push(`Created library aggregates: ${missingLibraryAggregates.join(', ')}`);
  } else {
    actions.push('All library continuous aggregates exist');
  }

  // Verify aggregates were created by querying system catalog
  const verifiedAggregates = await getLibrarySnapshotAggregates();
  if (verifiedAggregates.length > 0) {
    console.log(`[TimescaleDB] Library aggregates verified: ${verifiedAggregates.join(', ')}`);
  } else {
    console.warn(
      '[TimescaleDB] Warning: No library aggregates found in timescaledb_information.continuous_aggregates'
    );
  }

  return { success: true, actions };
}
