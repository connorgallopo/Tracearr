import { sql, type SQL } from 'drizzle-orm';
import { LOCAL_NETWORK_COUNTRY, TIME_MS } from '@tracearr/shared';
import { MEDIA_TYPE_SQL_FILTER } from '../../constants/index.js';

/** geo_country on a session whose client reached tofa through its relay, which hides the address */
export const RELAYED_COUNTRY = 'Tofa Relay';

/**
 * A relayed session has no address of its own, nor does one its server listed without one, so
 * rules that read an address skip both.
 */
export function hasNoAddress(row: { ipAddress: string; geoCountry: string | null }): boolean {
  return !row.ipAddress || row.geoCountry === RELAYED_COUNTRY;
}

export interface LocalSessionFields {
  isLocal?: boolean | null;
  geoCountry: string | null;
  geoCity: string | null;
  geoLat: number | null;
}

/**
 * The flag decides once set. Before the location sync has classified a row its label does:
 * the Local Network sentinel, or the pre-2025-12-22 'Local' city, which never had coordinates.
 */
export function isLocalSession(row: LocalSessionFields): boolean {
  if (row.isLocal != null) return row.isLocal;
  return (
    row.geoCountry === LOCAL_NETWORK_COUNTRY ||
    (row.geoCity?.toLowerCase() === 'local' && row.geoLat === null)
  );
}

// Inlined, not bound: GROUP BY only matches a SELECT expression whose text is identical.
const LOCAL_LABEL = sql.raw(`'${LOCAL_NETWORK_COUNTRY}'`);

/** isLocalSession in SQL. Never NULL, so NOT (...) selects every remote row. */
export function localSessionSql(alias: string): SQL {
  const a = sql.raw(alias);
  return sql`(${a}.is_local IS TRUE OR (${a}.is_local IS NULL AND (${a}.geo_country IS NOT DISTINCT FROM ${LOCAL_LABEL} OR (lower(${a}.geo_city) IS NOT DISTINCT FROM 'local' AND ${a}.geo_lat IS NULL))))`;
}

/**
 * The play's profile_id and profile_name over s. Only servers with profiles store either, so
 * when none in the read's scope has them both are null and never read from compressed chunks.
 */
export function profileColumnsSql(hasProfiles: boolean): SQL {
  return hasProfiles
    ? sql`s.profile_id, s.profile_name`
    : sql`NULL::uuid AS profile_id, NULL::text AS profile_name`;
}

/**
 * What makes two plays the same device's: its id or, when the server sent none, its name and app
 * together.
 */
export function deviceKeySql(alias: string): SQL {
  const a = sql.raw(alias);
  return sql`COALESCE(NULLIF(${a}.device_id, ''), jsonb_build_array(NULLIF(${a}.player_name, ''), NULLIF(${a}.product, ''))::text)`;
}

// Count unique plays: COALESCE(reference_id, id) collapses pause/resume chains into one play
export function playCountSql(alias = ''): SQL {
  const col = alias ? `${alias}.` : '';
  return sql.raw(`count(distinct coalesce(${col}reference_id, ${col}id))`);
}

export const PLAY_COUNT = sql<number>`${playCountSql()}::int`;

// A session counts toward plays and watch time once it runs 2 minutes or passes the
// watched threshold for its media type, so a track or short film played to the end counts.
// Gates on duration, not short_session: the flag is unset on some imported history
export function countedSession(alias = ''): string {
  const col = alias ? `${alias}.` : '';
  return `(COALESCE(${col}duration_ms, 0) >= 120000 OR ${col}watched)`;
}

export const countedSessionSql = (alias?: string): SQL => sql.raw(countedSession(alias));

/**
 * Whether a session makes its person active: it counts, or is still running, since its duration is
 * only stored when it stops. One its server never closed runs until the stale session sweep stops
 * it, five minutes after it was last seen.
 */
export const activeSessionSql = (alias: string): SQL =>
  sql.raw(`(${countedSession(alias)} OR ${alias}.stopped_at IS NULL)`);

/**
 * Viewers of a title, show, genre or library: distinct identities with at least one counted
 * play, so viewers never exceed plays. `counted` is the row shape's counted test:
 * countedSessionSql(alias) on sessions, `p.counted` on user_media_plays_daily.
 */
export function countedViewersSql(counted: SQL, userCol: SQL = sql`su.user_id`): SQL {
  return sql`COUNT(DISTINCT ${userCol}) FILTER (WHERE ${counted})`;
}

/** History's default media filter when no type is asked for: everything but trailers. */
export function historyMediaTypeDefault(alias = 's'): SQL {
  return sql.raw(`${alias}.media_type <> 'trailer'`);
}

/** Raw watch time over every row, uncounted ones included: the users pages' total. */
export const RAW_WATCH_TIME = sql<number>`coalesce(sum(duration_ms), 0)::bigint`;

export function floorToUtcDay(date: Date): Date {
  return new Date(Math.floor(date.getTime() / TIME_MS.DAY) * TIME_MS.DAY);
}

/** The first UTC midnight at or after a date; a date already on a midnight is unchanged. */
export function ceilToUtcDay(date: Date): Date {
  return new Date(Math.ceil(date.getTime() / TIME_MS.DAY) * TIME_MS.DAY);
}

/**
 * A window over a UTC day column. `day` is a UTC bucket, so a preset's start rounds up to the
 * next UTC midnight: N days cover exactly N UTC days ending today, like the show page. A
 * custom start is already a midnight and is exact. Compares the column itself so the bound
 * stays sargable and can exclude chunks.
 */
export function rollupDayWindowSql(
  window: { startDate: Date | null; endDate: Date },
  dayCol: SQL
): SQL {
  const lower = window.startDate
    ? sql` AND ${dayCol} >= ${ceilToUtcDay(window.startDate)}::timestamptz`
    : sql``;
  return sql`${lower} AND ${dayCol} < ${window.endDate}::timestamptz`;
}

/** A window over plays. With `partialDays` its ends need not fall on UTC midnights. */
export interface PlayWindow {
  startDate: Date | null;
  endDate: Date;
  partialDays?: boolean;
}

// The select list of user_media_plays_daily, for rows it does not hold
const playsOfPartialDaySql = (from: Date, to: Date): SQL => sql`
  SELECT
    time_bucket('1 day', started_at) AS day,
    server_user_id,
    server_id,
    media_id,
    COALESCE(reference_id, id) AS chain_id,
    MAX(show_media_id::text)::uuid AS show_media_id,
    MAX(media_type) AS media_type,
    BOOL_OR(${countedSessionSql()}) AS counted,
    SUM(CASE WHEN ${countedSessionSql()} THEN duration_ms ELSE 0 END) AS watched_ms,
    MAX(progress_ms) AS max_progress_ms,
    MAX(total_duration_ms) AS content_duration_ms,
    BOOL_OR(watched) AS any_watched
  FROM sessions
  WHERE media_id IS NOT NULL
    AND started_at >= ${from}::timestamptz AND started_at < ${to}::timestamptz
  GROUP BY 1, 2, 3, 4, 5`;

// What engagement reads of daily_content_engagement, and the same for rows it does not hold
const ENGAGEMENT_DAY_COLUMNS = sql.raw(
  `day, server_user_id, server_id, rating_key, media_type, watched_ms, max_progress_ms,
    content_duration_ms, valid_session_count, total_session_count, any_marked_watched`
);
const engagementOfPartialDaySql = (from: Date, to: Date): SQL => sql`
  SELECT
    time_bucket('1 day', started_at) AS day,
    server_user_id,
    MAX(server_id::text)::uuid AS server_id,
    rating_key,
    MAX(media_type) AS media_type,
    SUM(CASE WHEN ${countedSessionSql()} THEN duration_ms ELSE 0 END) AS watched_ms,
    MAX(CASE WHEN ${countedSessionSql()} THEN progress_ms ELSE NULL END) AS max_progress_ms,
    MAX(total_duration_ms) AS content_duration_ms,
    COUNT(*) FILTER (WHERE ${countedSessionSql()}) AS valid_session_count,
    COUNT(*) AS total_session_count,
    BOOL_OR(watched) AS any_marked_watched
  FROM sessions
  WHERE rating_key IS NOT NULL
    AND total_duration_ms > 0
    ${MEDIA_TYPE_SQL_FILTER}
    AND started_at >= ${from}::timestamptz AND started_at < ${to}::timestamptz
  GROUP BY day, server_user_id, rating_key`;

/**
 * A daily table over a window, as a subquery to select from. Local days start and end inside
 * UTC days, which a daily table cannot split, so those two part days are built from the plays
 * in the same row shape. What runs over the seam is two rows, as at any UTC midnight.
 */
function dailyRowsSql(
  window: PlayWindow,
  table: { select: SQL; partOfDay: (from: Date, to: Date) => SQL }
): SQL {
  const { startDate, endDate } = window;
  const wholeDays = (from: Date | null, to: Date) => sql`
    ${table.select} d
    WHERE true ${rollupDayWindowSql({ startDate: from, endDate: to }, sql`d.day`)}`;
  if (!window.partialDays) return sql`(${wholeDays(startDate, endDate)})`;

  const firstMidnight = startDate && ceilToUtcDay(startDate);
  const lastMidnight = floorToUtcDay(endDate);
  if (startDate && firstMidnight && firstMidnight > lastMidnight) {
    return sql`(${table.partOfDay(startDate, endDate)})`;
  }
  const parts = [wholeDays(firstMidnight, lastMidnight)];
  if (startDate && firstMidnight && startDate < firstMidnight) {
    parts.push(table.partOfDay(startDate, firstMidnight));
  }
  if (lastMidnight < endDate) parts.push(table.partOfDay(lastMidnight, endDate));
  return sql`(${sql.join(parts, sql` UNION ALL `)})`;
}

/** user_media_plays_daily over a window. A chain over a seam keeps its chain_id: count it once. */
export function dailyPlaysSql(window: PlayWindow): SQL {
  return dailyRowsSql(window, {
    select: sql`SELECT * FROM user_media_plays_daily`,
    partOfDay: playsOfPartialDaySql,
  });
}

/** daily_content_engagement over a window. */
export function dailyEngagementSql(window: PlayWindow): SQL {
  return dailyRowsSql(window, {
    select: sql`SELECT ${ENGAGEMENT_DAY_COLUMNS} FROM daily_content_engagement`,
    partOfDay: engagementOfPartialDaySql,
  });
}

/**
 * How far one person got with one title, over daily_content_engagement rows grouped by both.
 * Watched is the stored flag, which follows the owner's threshold and the server's own rule; the
 * other tiers are shares of the title's length.
 */
export const ENGAGEMENT_COLUMNS_SQL = sql`
  CASE
    WHEN MAX(content_duration_ms) > 0 THEN
      ROUND(100.0 * GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) / MAX(content_duration_ms), 1)
    ELSE 0
  END AS completion_pct,
  CASE
    WHEN MAX(content_duration_ms) > 0 THEN
      GREATEST(
        BOOL_OR(any_marked_watched)::int,
        FLOOR(SUM(watched_ms)::float / MAX(content_duration_ms))
      )::int
    ELSE 0
  END AS plays,
  CASE
    WHEN MAX(content_duration_ms) > 0 THEN
      CASE
        WHEN SUM(watched_ms) >= MAX(content_duration_ms) * 2.0 THEN 'rewatched'
        WHEN BOOL_OR(any_marked_watched) THEN 'watched'
        WHEN GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) >= MAX(content_duration_ms) * 0.5 THEN 'engaged'
        WHEN GREATEST(COALESCE(MAX(max_progress_ms), 0), SUM(watched_ms)) >= MAX(content_duration_ms) * 0.2 THEN 'sampled'
        ELSE 'abandoned'
      END
    ELSE 'unknown'
  END AS engagement_tier`;

/** The last `days` UTC days ending today, for rollupDayWindowSql; null is all time. */
export function lastDaysWindow(
  days: number | null,
  now = new Date()
): { startDate: Date | null; endDate: Date } {
  return {
    startDate: days === null ? null : new Date(now.getTime() - days * TIME_MS.DAY),
    endDate: now,
  };
}
