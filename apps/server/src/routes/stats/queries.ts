/**
 * Shared Activity Query Functions
 *
 * Extracted SQL queries used by both the internal stats routes and the public API.
 * Each function executes a single query against the sessions table and returns
 * typed rows. Auth, validation, and response shaping remain in the route handlers.
 *
 * All play-counting queries use engagement-based filtering (>= 2 min sessions)
 * and deduplicate via COALESCE(reference_id, id) to avoid counting resume chains
 * as separate plays.
 */

import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import {
  PLAYS_MEDIA_GROUPS,
  TIME_MS,
  type BandwidthPeakResponse,
  type ConcurrentStreamsPoint,
  type DayOfWeekStats,
  type HoursByBitrate,
  type HourOfDayStats,
  type PlayStats,
  type PeakBitratePoint,
  type PlaysMediaGroup,
  type QualityStats,
  type SeriesMeta,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { MEDIA_TYPE_SQL_FILTER, PLAYS_MEDIA_TYPE_SQL_FILTER } from '../../constants/index.js';
import { activeSessionFloor } from '../../db/sessions/row.js';
import { countedSessionSql, localSessionSql } from '../../db/sessions/rules.js';
import { playbackDecisionSql } from '../../utils/playbackDecisionSql.js';
import { bandStepKbps, localBucketSql, seriesBucketOf, type DateRange } from './utils.js';

/** Movies and episodes only, unless the caller counts every media type like the plays aggregate. */
function primaryMediaFilter(allMediaTypes: boolean | undefined): SQL {
  return allMediaTypes ? sql`` : MEDIA_TYPE_SQL_FILTER;
}

/** Movies and episodes, with music when asked, like the series groupBy=mediaType returns. */
function musicFilter(includeMusic: boolean | undefined): SQL {
  return includeMusic ? PLAYS_MEDIA_TYPE_SQL_FILTER : MEDIA_TYPE_SQL_FILTER;
}

/**
 * The pieces groupBy=mediaType adds to an Activity query: a media_group column, the filter
 * widened to music, and media_group as the last GROUP BY and ORDER BY key. Without it the
 * column and key are empty and the filter is the usual one, so that SQL is unchanged.
 */
function mediaGroupFragments(
  groupByMediaType: boolean | undefined,
  allMediaTypes: boolean | undefined
): { column: SQL; filter: SQL; key: SQL } {
  if (!groupByMediaType) {
    return { column: sql``, filter: primaryMediaFilter(allMediaTypes), key: sql`` };
  }
  return {
    column: sql`,
      CASE media_type WHEN 'movie' THEN 'movie' WHEN 'episode' THEN 'show' ELSE 'music' END AS media_group`,
    filter: PLAYS_MEDIA_TYPE_SQL_FILTER,
    key: sql`, media_group`,
  };
}

interface MediaGroupCount {
  count: number;
  media_group?: PlaysMediaGroup;
}

interface PlaysInRange {
  rangeStart: Date | null;
  timezone: string;
  serverFilter: SQL;
  endDate?: Date;
  allMediaTypes?: boolean;
  groupByMediaType?: boolean;
  /** A relation with the sessions columns to read instead of the table. */
  from?: SQL;
}

const ALL_SESSIONS = sql`sessions`;

/** One zero-filled set of slots, or one set per media group when the rows are grouped. */
function fillSlots<R extends MediaGroupCount, T extends object>(
  rows: R[],
  slotOf: (row: R) => number,
  groupByMediaType: boolean | undefined,
  slots: (countAt: (slot: number) => number) => T[]
): (T & { mediaType?: PlaysMediaGroup })[] {
  const groups = groupByMediaType ? PLAYS_MEDIA_GROUPS : [undefined];
  return groups.flatMap((mediaType) => {
    const counts = new Map(
      rows.filter((row) => row.media_group === mediaType).map((row) => [slotOf(row), row.count])
    );
    const filled = slots((slot) => counts.get(slot) ?? 0);
    return mediaType ? filled.map((row) => ({ ...row, mediaType })) : filled;
  });
}

// ============================================================================
// Plays Over Time
// ============================================================================

interface PlaysOverTimeParams extends PlaysInRange {
  bucketInterval: string;
  mediaTypeFilter?: SQL;
  withDuration?: boolean;
  /** Leave out an hour bucket the clocks skip, which would share its instant with the next. */
  omitSkippedHours?: boolean;
  /** The buckets the caller draws, when no play may fall outside them. */
  labels?: string[] | null;
}

/**
 * Play counts bucketed over time with timezone-aware grouping, broken out per server.
 * Queries sessions directly so server_id is always available in the GROUP BY.
 * The daily_content_engagement view only exposes server_id at the aggregate level,
 * so querying sessions directly avoids a more complex join while keeping the same
 * >= 2 min engagement threshold and COALESCE(reference_id, id) deduplication.
 */
export async function queryPlaysOverTime(params: PlaysOverTimeParams): Promise<PlayStats[]> {
  const result = await db.execute(playsOverTimeSql(params));

  const raw = result.rows as unknown as (PlayStats & MediaGroupCount)[];
  // pg returns bigint as a string
  const rows = params.withDuration
    ? raw.map((row) => ({ ...row, durationMs: Number(row.durationMs) }))
    : raw;
  if (!params.groupByMediaType) return rows;
  return rows.map(({ media_group, ...row }) => ({ ...row, mediaType: media_group }));
}

export function playsOverTimeSql(params: PlaysOverTimeParams): SQL {
  const { rangeStart, timezone, bucketInterval, serverFilter, endDate, mediaTypeFilter } = params;
  const bucketOf = (instant: SQL) =>
    localBucketSql(instant, bucketInterval, timezone, params.labels);
  const group = mediaGroupFragments(params.groupByMediaType, params.allMediaTypes);
  const duration = params.withDuration
    ? {
        column: sql`,
        COALESCE(SUM(duration_ms), 0)::bigint AS duration_ms`,
        output: sql`,
      COALESCE(duration_ms, 0)::bigint AS "durationMs"`,
      }
    : { column: sql``, output: sql`` };

  const baseWhere = rangeStart
    ? sql`WHERE started_at >= ${rangeStart} AND ${countedSessionSql()}`
    : sql`WHERE ${countedSessionSql()}`;

  const interval = sql`${bucketInterval}::interval`;
  const firstBucket = rangeStart
    ? bucketOf(sql`${rangeStart}::timestamptz`)
    : sql`(SELECT MIN(bucket) FROM counted)`;
  const lastInstant = endDate
    ? sql`(${endDate}::timestamptz - interval '1 microsecond')`
    : sql`now()`;

  // Every bucket in the range gets a row for each server and media group that has plays, so a
  // chart draws a day without plays as zero instead of joining its neighbors across it.
  return sql`
    WITH counted AS (
      SELECT
        ${bucketOf(sql`started_at`)} AS bucket,
        server_id,
        COUNT(DISTINCT COALESCE(reference_id, id))::int AS count${duration.column}${group.column}
      FROM ${params.from ?? ALL_SESSIONS}
      ${baseWhere}
      ${group.filter}
      ${mediaTypeFilter ?? sql``}
      ${endDate ? sql`AND started_at < ${endDate}` : sql``}
      ${serverFilter}
      GROUP BY 1, 2${group.key}
    )
    SELECT
      bucket::text AS date,
      server_id::text AS "serverId",
      COALESCE(count, 0)::int AS count${duration.output}${group.key}
    FROM generate_series(
      ${firstBucket},
      ${bucketOf(lastInstant)},
      ${interval}
    ) AS bucket
    CROSS JOIN (SELECT DISTINCT server_id${group.key} FROM counted) AS series
    LEFT JOIN counted USING (bucket, server_id${group.key})
    ${
      params.omitSkippedHours
        ? sql`WHERE bucket AT TIME ZONE ${timezone} < (bucket + ${interval}) AT TIME ZONE ${timezone}`
        : sql``
    }
    ORDER BY 1, 2${group.key}
  `;
}

/**
 * Whether the first and last buckets of a range are ones it covers only part of, in the
 * request timezone. The range is cut off at now. An all-time range starts at its first bucket.
 */
export async function queryBucketEdges(params: {
  bucketInterval: string;
  timezone: string;
  rangeStart: Date | null;
  rangeEnd: Date;
}): Promise<{ first: boolean; last: boolean }> {
  const { bucketInterval, timezone, rangeStart, rangeEnd } = params;
  const interval = sql`${bucketInterval}::interval`;
  const offEdge = (instant: SQL) =>
    sql`time_bucket(${interval}, ${instant} AT TIME ZONE ${timezone}) <> ${instant} AT TIME ZONE ${timezone}`;
  const first = rangeStart ? offEdge(sql`${rangeStart}::timestamptz`) : sql`false`;
  const last = offEdge(sql`LEAST(${rangeEnd}::timestamptz, now())`);

  const result = await db.execute(sql`SELECT ${first} AS first, ${last} AS last`);
  const row = result.rows[0] as { first: boolean; last: boolean } | undefined;
  return { first: row?.first ?? false, last: row?.last ?? false };
}

/**
 * The bucket details a series returns beside its rows: the bucket, the range cut off at now,
 * the end buckets it covers only part of and whether its last bucket is still filling.
 */
export async function seriesMeta(params: {
  bucketInterval: string;
  timezone: string;
  dateRange: DateRange;
  now: Date;
}): Promise<SeriesMeta> {
  const { bucketInterval, timezone, dateRange, now } = params;
  const rangeEnd = new Date(Math.min(dateRange.end.getTime(), now.getTime()));
  const partial = await queryBucketEdges({
    bucketInterval,
    timezone,
    rangeStart: dateRange.start,
    rangeEnd,
  });
  return {
    bucket: seriesBucketOf(bucketInterval),
    rangeStart: dateRange.start?.toISOString() ?? null,
    rangeEnd: rangeEnd.toISOString(),
    partial,
    inProgress: dateRange.end.getTime() >= now.getTime(),
  };
}

// ============================================================================
// Plays By Day of Week
// ============================================================================

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/**
 * Play counts grouped by day of week (0 = Sunday, 6 = Saturday).
 * Returns all 7 days, filling missing days with count 0.
 */
export async function queryPlaysByDayOfWeek(params: PlaysInRange): Promise<DayOfWeekStats[]> {
  const result = await db.execute(playsByDayOfWeekSql(params));
  return fillDaysOfWeek(
    result.rows as unknown as (MediaGroupCount & { day: number })[],
    params.groupByMediaType
  );
}

export function playsByDayOfWeekSql(params: PlaysInRange): SQL {
  const { rangeStart, timezone, serverFilter, endDate } = params;
  const group = mediaGroupFragments(params.groupByMediaType, params.allMediaTypes);

  const baseWhere = rangeStart
    ? sql`WHERE started_at >= ${rangeStart} AND ${countedSessionSql()}`
    : sql`WHERE ${countedSessionSql()}`;

  return sql`
    SELECT
      EXTRACT(DOW FROM started_at AT TIME ZONE ${timezone})::int AS day,
      COUNT(DISTINCT COALESCE(reference_id, id))::int AS count${group.column}
    FROM ${params.from ?? ALL_SESSIONS}
    ${baseWhere}
    ${group.filter}
    ${endDate ? sql`AND started_at < ${endDate}` : sql``}
    ${serverFilter}
    GROUP BY 1${group.key}
    ORDER BY 1${group.key}
  `;
}

export function fillDaysOfWeek(
  rows: (MediaGroupCount & { day: number })[],
  groupByMediaType?: boolean
): DayOfWeekStats[] {
  return fillSlots(
    rows,
    (row) => row.day,
    groupByMediaType,
    (countAt) => DAY_NAMES.map((name, day) => ({ day, name, count: countAt(day) }))
  );
}

// ============================================================================
// Plays By Hour of Day
// ============================================================================

/**
 * Play counts grouped by hour of day (0-23).
 * Returns all 24 hours, filling missing hours with count 0.
 */
export async function queryPlaysByHourOfDay(params: PlaysInRange): Promise<HourOfDayStats[]> {
  const result = await db.execute(playsByHourOfDaySql(params));
  return fillHoursOfDay(
    result.rows as unknown as (MediaGroupCount & { hour: number })[],
    params.groupByMediaType
  );
}

export function playsByHourOfDaySql(params: PlaysInRange): SQL {
  const { rangeStart, timezone, serverFilter, endDate } = params;
  const group = mediaGroupFragments(params.groupByMediaType, params.allMediaTypes);

  const baseWhere = rangeStart
    ? sql`WHERE started_at >= ${rangeStart} AND ${countedSessionSql()}`
    : sql`WHERE ${countedSessionSql()}`;

  return sql`
    SELECT
      EXTRACT(HOUR FROM started_at AT TIME ZONE ${timezone})::int AS hour,
      COUNT(DISTINCT COALESCE(reference_id, id))::int AS count${group.column}
    FROM ${params.from ?? ALL_SESSIONS}
    ${baseWhere}
    ${group.filter}
    ${endDate ? sql`AND started_at < ${endDate}` : sql``}
    ${serverFilter}
    GROUP BY 1${group.key}
    ORDER BY 1${group.key}
  `;
}

export function fillHoursOfDay(
  rows: (MediaGroupCount & { hour: number })[],
  groupByMediaType?: boolean
): HourOfDayStats[] {
  return fillSlots(
    rows,
    (row) => row.hour,
    groupByMediaType,
    (countAt) => Array.from({ length: 24 }, (_, hour) => ({ hour, count: countAt(hour) }))
  );
}

// ============================================================================
// Stream Sweep
// ============================================================================

interface SweepWeight {
  /** Column name in the sweep, a plain identifier */
  name: string;
  value: SQL;
}

/**
 * No row runs as a stream for longer than this from its start: rows longer than a day are
 * long pauses, stuck sessions or bad imports. Since no row reaches further, a row that started
 * this long before the range start cannot reach the range, so that floor on started_at is
 * exact, and it is what lets the planner skip older chunks.
 */
const MAX_STREAM_SPAN_MS = 24 * TIME_MS.HOUR;
const MAX_STREAM_SPAN = sql.raw(`interval '${MAX_STREAM_SPAN_MS} milliseconds'`);

/** Open from start to stop, or to now while playing: a paused session is still a stream. */
const OPEN_STREAM_END = sql`LEAST(COALESCE(stopped_at, now()), started_at + ${MAX_STREAM_SPAN})`;

/**
 * Time played so far on a row still open: SQL twin of calculateStopDuration in
 * jobs/poller/stateTracker.ts as if the row stopped now; the two must agree. The poller keeps
 * paused_duration_ms, last_paused_at and progress_ms current on a live row, not duration_ms.
 */
const LIVE_WATCHED_MS = sql`LEAST(
  GREATEST(
    0,
    EXTRACT(EPOCH FROM now() - started_at) * 1000
      - COALESCE(paused_duration_ms, 0)
      - COALESCE(EXTRACT(EPOCH FROM now() - last_paused_at) * 1000, 0)
  ),
  CASE WHEN progress_ms > 0 THEN progress_ms + 60000 END,
  CASE WHEN progress_ms > 0 AND total_duration_ms > 0 THEN total_duration_ms + 60000 END
)`;

/**
 * Playing from the start for the time watched, paused time left out: pauses cannot be placed on
 * the clock, only their total is stored. A stopped row with no watch time plays for none.
 */
const PLAYING_STREAM_END = sql`started_at + LEAST(
  CASE WHEN stopped_at IS NULL THEN ${LIVE_WATCHED_MS} ELSE COALESCE(duration_ms, 0) END
    * interval '1 millisecond',
  ${MAX_STREAM_SPAN}
)`;

interface SweepParams {
  /** null for all time, which starts at the first stream */
  rangeStart: Date | null;
  rangeEnd: Date;
  filter: SQL;
  weights: SweepWeight[];
  /** Where a row stops counting, from the sessions columns */
  streamEnd: SQL;
  perServer?: boolean;
}

/**
 * The range a sweep covers, cut off at now. All time starts at the first stream in `s`. Written
 * inline rather than as a CTE: joining a one-row CTE to every event cost more than the lookup.
 */
function sweepBounds(params: Pick<SweepParams, 'rangeStart' | 'rangeEnd'>): { lo: SQL; hi: SQL } {
  return {
    lo: params.rangeStart
      ? sql`${params.rangeStart}::timestamptz`
      : sql`(SELECT MIN(started_at) FROM s)`,
    hi: sql`LEAST(${params.rangeEnd}::timestamptz, now())`,
  };
}

/**
 * CTEs through `run`: every stream start and stop as +weight and -weight, with the running
 * level per part after each. The window has no frame, so every event at one instant gets the
 * net level after all of them and a stop and a start at the same instant never overlap.
 *
 * A stream runs from started_at to `streamEnd`, and only a row that runs for some time and
 * reaches the range is in it. A row never stopped is open only if it started after the
 * active-session floor. The combined part is NULL; perServer adds one part per server.
 * Without it the windows leave part out, which spares a sort key.
 *
 * With buckets, each bucket start in the range, in the timezone, gets a zero-weight row, so a
 * bucket a stream runs straight through still carries its level. That row also carries the
 * local bucket start, and its running maximum is every later event's bucket: one window pass
 * instead of a timezone conversion per event.
 */
function streamSweepSql(
  params: SweepParams & { buckets?: { interval: string; timezone: string } }
): SQL {
  const { rangeStart, rangeEnd, filter, weights, streamEnd, perServer, buckets } = params;
  const names = weights.map((weight) => sql.raw(weight.name));
  const each = (column: (name: SQL) => SQL) => sql.join(names.map(column), sql`, `);
  const earliestStart = rangeStart
    ? sql`AND started_at >= ${new Date(rangeStart.getTime() - MAX_STREAM_SPAN_MS)}`
    : sql``;
  const reachesRange = rangeStart ? sql`AND ended_at >= ${rangeStart}` : sql``;
  const { lo, hi } = sweepBounds(params);
  const parts = perServer ? sql`(NULL::uuid), (s.server_id)` : sql`(NULL::uuid)`;

  let noBucket = sql``;
  let edges = sql``;
  let bucket = sql``;
  if (buckets) {
    const interval = sql`${buckets.interval}::interval`;
    const tz = buckets.timezone;
    const partsWithStreams = perServer
      ? sql`(SELECT DISTINCT part FROM sp)`
      : sql`(SELECT NULL::uuid AS part WHERE EXISTS (SELECT 1 FROM s))`;
    noBucket = sql`, NULL::timestamp AS bucket`;
    edges = sql`
      UNION ALL
      SELECT parts.part, GREATEST(edge AT TIME ZONE ${tz}, ${lo}), ${each(() => sql`0`)}, edge
      FROM ${partsWithStreams} AS parts, generate_series(
        time_bucket(${interval}, ${lo} AT TIME ZONE ${tz}),
        time_bucket(${interval}, ${hi} AT TIME ZONE ${tz}),
        ${interval}
      ) AS edge`;
    bucket = sql`, MAX(bucket) OVER w AS bucket`;
  }

  return sql`
    WITH s AS (
      SELECT * FROM (
        SELECT server_id, started_at, ${streamEnd} AS ended_at,
          ${sql.join(
            weights.map((weight) => sql`${weight.value} AS ${sql.raw(weight.name)}`),
            sql`, `
          )}
        FROM sessions
        WHERE started_at < ${rangeEnd}
          ${earliestStart}
          AND (stopped_at IS NOT NULL OR started_at >= ${activeSessionFloor()})
          ${filter}
      ) AS bounded
      WHERE ended_at > started_at ${reachesRange}
    ),
    sp AS (
      SELECT p.part, s.* FROM s CROSS JOIN LATERAL (VALUES ${parts}) AS p(part)
    ),
    ev AS (
      SELECT part, started_at AS t, ${each((name) => name)}${noBucket} FROM sp
      UNION ALL
      SELECT part, ended_at, ${each((name) => sql`-${name}`)}${noBucket} FROM sp${edges}
    ),
    run AS (
      SELECT part, t, ${each((name) => sql`SUM(${name}) OVER w AS ${name}`)}${bucket}
      FROM ev
      WINDOW w AS (${perServer ? sql`PARTITION BY part ` : sql``}ORDER BY t)
    )`;
}

/**
 * The sweep through a `peaks` CTE: per part and bucket, the event row ranked first by `rank`,
 * earliest on ties. `bucket` is the bucket start, local to the timezone.
 */
function bucketPeaksSql(
  params: SweepParams & { bucketInterval: string; timezone: string; rank: SQL }
): SQL {
  const { bucketInterval, timezone, rank, perServer } = params;
  const { lo, hi } = sweepBounds(params);
  return sql`
    ${streamSweepSql({ ...params, buckets: { interval: bucketInterval, timezone } })},
    peaks AS (
      SELECT * FROM (
        SELECT run.*,
          ROW_NUMBER() OVER (
            PARTITION BY ${perServer ? sql`part, ` : sql``}bucket ORDER BY ${rank}, t
          ) AS rn
        FROM run
        WHERE run.t >= ${lo} AND run.t < ${hi}
      ) AS ranked
      WHERE rn = 1
    )`;
}

// ============================================================================
// Concurrent Streams
// ============================================================================

function tierWeight(name: string, tiers: string[]): SweepWeight {
  return {
    name,
    value: sql`CASE WHEN ${playbackDecisionSql()} IN (${sql.join(
      tiers.map((tier) => sql`${tier}`),
      sql`, `
    )}) THEN 1 ELSE 0 END`,
  };
}

const CONCURRENT_WEIGHTS = [
  tierWeight('direct', ['directplay']),
  tierWeight('copy', ['copy']),
  tierWeight('transcode', ['transcode', 'audio_transcode']),
  tierWeight('audio_transcode', ['audio_transcode']),
];

/**
 * The most streams running at once in each bucket of the range, movies and episodes only, with
 * that moment's split by playback decision. Buckets are cut in the timezone; `hour` is the
 * bucket start as an instant.
 */
export async function queryConcurrentStreams(params: {
  rangeStart: Date | null;
  rangeEnd: Date;
  bucketInterval: string;
  timezone: string;
  serverFilter: SQL;
}): Promise<ConcurrentStreamsPoint[]> {
  const { rangeStart, rangeEnd, bucketInterval, timezone, serverFilter } = params;

  const result = await db.execute(sql`
    ${bucketPeaksSql({
      rangeStart,
      rangeEnd,
      bucketInterval,
      timezone,
      filter: sql`${MEDIA_TYPE_SQL_FILTER} ${serverFilter}`,
      weights: CONCURRENT_WEIGHTS,
      streamEnd: OPEN_STREAM_END,
      rank: sql`direct + copy + transcode DESC`,
    })}
    SELECT
      (bucket AT TIME ZONE ${timezone})::text AS hour,
      (direct + copy + transcode)::int AS total,
      direct::int,
      copy::int AS direct_stream,
      transcode::int,
      audio_transcode::int
    FROM peaks
    ORDER BY bucket
  `);

  return (
    result.rows as unknown as {
      hour: string;
      total: number;
      direct: number;
      direct_stream: number;
      transcode: number;
      audio_transcode: number;
    }[]
  ).map((r) => ({
    hour: r.hour,
    total: r.total,
    direct: r.direct,
    directStream: r.direct_stream,
    transcode: r.transcode,
    audioTranscode: r.audio_transcode,
  }));
}

// ============================================================================
// Peak Combined Bitrate
// ============================================================================

const BITRATE_WEIGHTS: SweepWeight[] = [
  { name: 'kbps', value: sql`COALESCE(bitrate, 0)::bigint` },
  { name: 'streams', value: sql`1` },
];

/** Every media type, as on the rest of the Bandwidth page; remote only leaves local streams out. */
function bitrateFilter(serverFilter: SQL, remoteOnly: boolean): SQL {
  return remoteOnly ? sql`AND NOT ${localSessionSql('sessions')} ${serverFilter}` : serverFilter;
}

/**
 * The highest total of the bitrates of streams playing at one moment, per bucket, for the
 * selected servers together and, when more than one server has streams, for each server.
 * Ties go to the moment with more streams, then the earliest.
 */
export async function queryPeakBitrate(params: {
  rangeStart: Date | null;
  rangeEnd: Date;
  bucketInterval: string;
  timezone: string;
  serverFilter: SQL;
  remoteOnly: boolean;
}): Promise<Pick<BandwidthPeakResponse, 'combined' | 'byServer'>> {
  const { rangeStart, rangeEnd, bucketInterval, timezone, serverFilter, remoteOnly } = params;

  const result = await db.execute(sql`
    ${bucketPeaksSql({
      rangeStart,
      rangeEnd,
      bucketInterval,
      timezone,
      filter: bitrateFilter(serverFilter, remoteOnly),
      weights: BITRATE_WEIGHTS,
      streamEnd: PLAYING_STREAM_END,
      perServer: true,
      rank: sql`kbps DESC, streams DESC`,
    })}
    SELECT
      part::text AS server_id,
      bucket::text AS date,
      kbps::bigint AS peak_kbps,
      to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS peak_at,
      streams::int
    FROM peaks
    ORDER BY part NULLS FIRST, bucket
  `);

  const rows = result.rows as unknown as {
    server_id: string | null;
    date: string;
    peak_kbps: string;
    peak_at: string;
    streams: number;
  }[];

  const combined: PeakBitratePoint[] = [];
  const perServer = new Map<string, PeakBitratePoint[]>();
  for (const row of rows) {
    const point = {
      date: row.date,
      // pg returns bigint as a string
      peakKbps: Number(row.peak_kbps),
      peakAt: row.peak_at,
      streams: row.streams,
    };
    if (row.server_id === null) {
      combined.push(point);
      continue;
    }
    const points = perServer.get(row.server_id) ?? [];
    points.push(point);
    perServer.set(row.server_id, points);
  }

  const byServer =
    perServer.size > 1 ? [...perServer].map(([serverId, points]) => ({ serverId, points })) : [];
  return { combined, byServer };
}

/**
 * How long the combined bitrate of the selected servers sat in each band over the range, cut
 * off at now. The span from one start or stop to the next is spent at one total. A stream with
 * no bitrate counts toward the lowest band, and when no stream has one there are no bands.
 */
export async function queryHoursByBitrate(params: {
  rangeStart: Date | null;
  rangeEnd: Date;
  serverFilter: SQL;
  remoteOnly: boolean;
}): Promise<HoursByBitrate> {
  const { rangeStart, rangeEnd, serverFilter, remoteOnly } = params;
  const { lo, hi } = sweepBounds(params);

  const result = await db.execute(sql`
    ${streamSweepSql({
      rangeStart,
      rangeEnd,
      filter: bitrateFilter(serverFilter, remoteOnly),
      weights: BITRATE_WEIGHTS,
      streamEnd: PLAYING_STREAM_END,
    })},
    spans AS (
      SELECT run.kbps, run.streams,
        GREATEST(run.t, ${lo}) AS span_start,
        LEAST(LEAD(run.t) OVER (ORDER BY run.t), ${hi}) AS span_end
      FROM run
    )
    SELECT
      floor(kbps / 1000)::int AS mbps,
      MAX(kbps)::float8 AS max_kbps,
      SUM(EXTRACT(EPOCH FROM span_end - span_start))::float8 AS seconds
    FROM spans
    WHERE span_end > span_start AND streams > 0
    GROUP BY 1
  `);

  const perMbps = (
    result.rows as unknown as { mbps: number; max_kbps: number; seconds: number }[]
  ).map((row) => ({ kbps: row.mbps * 1000, maxKbps: row.max_kbps, seconds: row.seconds }));
  const maxKbps = Math.max(0, ...perMbps.map((row) => row.maxKbps));
  const stepKbps = bandStepKbps(maxKbps);
  const bandCount = Math.ceil(maxKbps / stepKbps);
  const bands = Array.from({ length: bandCount }, (_, index) => ({
    fromKbps: index * stepKbps,
    seconds: 0,
  }));
  // The highest total can sit on the top edge of the last band
  for (const row of perMbps) {
    const band = bands[Math.min(Math.floor(row.kbps / stepKbps), bandCount - 1)];
    if (band) band.seconds += row.seconds;
  }

  return {
    stepKbps,
    bands,
    streamingSeconds: perMbps.reduce((sum, row) => sum + row.seconds, 0),
  };
}

// ============================================================================
// Platforms
// ============================================================================

export interface PlatformRow {
  platform: string | null;
  count: number;
}

/** Play counts grouped by client platform, sorted by count descending. */
export async function queryPlatforms(params: {
  rangeStart: Date | null;
  rangeEnd?: Date;
  serverFilter: SQL;
  includeMusic?: boolean;
}): Promise<PlatformRow[]> {
  const { rangeStart, rangeEnd, serverFilter, includeMusic } = params;

  const result = await db.execute(sql`
    SELECT
      platform,
      COUNT(DISTINCT COALESCE(reference_id, id))::int AS count
    FROM sessions
    WHERE ${countedSessionSql()}
    ${musicFilter(includeMusic)}
    ${serverFilter}
    ${rangeStart ? sql`AND started_at >= ${rangeStart}` : sql``}
    ${rangeEnd ? sql`AND started_at < ${rangeEnd}` : sql``}
    GROUP BY platform
    ORDER BY count DESC
  `);

  return result.rows as unknown as PlatformRow[];
}

// ============================================================================
// Quality Breakdown
// ============================================================================

interface QualityRow {
  tier: string;
  count: number;
}

function computeQualityBreakdown(qualityRows: QualityRow[]): QualityStats {
  const directPlay = qualityRows.find((q) => q.tier === 'directplay')?.count ?? 0;
  const directStream = qualityRows.find((q) => q.tier === 'copy')?.count ?? 0;
  const audioTranscode = qualityRows.find((q) => q.tier === 'audio_transcode')?.count ?? 0;
  const transcode = (qualityRows.find((q) => q.tier === 'transcode')?.count ?? 0) + audioTranscode;
  const total = directPlay + directStream + transcode;
  const percent = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

  return {
    directPlay,
    directStream,
    transcode,
    audioTranscode,
    total,
    directPlayPercent: percent(directPlay),
    directStreamPercent: percent(directStream),
    transcodePercent: percent(transcode),
    audioTranscodePercent: percent(audioTranscode),
  };
}

/** Direct play / direct stream / transcode split of the plays. */
export async function queryQualityBreakdown(params: {
  rangeStart: Date | null;
  rangeEnd?: Date;
  serverFilter: SQL;
  includeMusic?: boolean;
}): Promise<QualityStats> {
  const { rangeStart, rangeEnd, serverFilter, includeMusic } = params;

  const result = await db.execute(sql`
    SELECT
      ${playbackDecisionSql()} AS tier,
      COUNT(DISTINCT COALESCE(reference_id, id))::int AS count
    FROM sessions
    WHERE ${countedSessionSql()}
    ${musicFilter(includeMusic)}
    ${serverFilter}
    ${rangeStart ? sql`AND started_at >= ${rangeStart}` : sql``}
    ${rangeEnd ? sql`AND started_at < ${rangeEnd}` : sql``}
    GROUP BY tier
  `);

  return computeQualityBreakdown(result.rows as unknown as QualityRow[]);
}
