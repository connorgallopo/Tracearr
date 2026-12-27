/**
 * Library Watch Patterns Route
 *
 * GET /patterns - Binge behavior, peak times and the viewing trend within the selected window.
 *
 * Reads raw sessions, since hour of day and gaps between episodes need timestamps. A session
 * belongs to its media identity, not the library row it was played from, so plays of a
 * re-added or removed title still count. Binge shows are keyed by show identity (a merged
 * alias folds into its winner), so one show on two servers is one row and two shows that
 * share a title stay apart, and plays are counted per person across their accounts.
 * `primaryServerId` is the server with the most of the binge plays.
 */

import type { FastifyPluginAsync } from 'fastify';
import { sql, type SQL } from 'drizzle-orm';
import {
  REDIS_KEYS,
  CACHE_TTL,
  libraryPatternsQuerySchema,
  type BingeShow,
  type HourlyDistribution,
  type LibraryPatternsQueryInput,
  type PatternsResponse,
  type SeriesMeta,
  type TrendBucket,
  type TrendPoint,
} from '@tracearr/shared';
import { countedSessionSql, playCountSql } from '../../db/sessions/rules.js';
import { db } from '../../db/client.js';
import { resolveServerIds, buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { buildLibraryCacheKey, resolveLocalLibraryWindow } from './utils.js';
import { serverCacheSegment } from '../../lib/scope.js';
import { queryBucketEdges } from '../stats/queries.js';
import { bucketForDays, databaseZone, dayInRangeSql } from '../stats/utils.js';

interface RawBingeRow {
  show_media_id: string;
  show_title: string;
  primary_server_id: string;
  thumb_path: string | null;
  total_episode_watches: string;
  consecutive_episodes: string;
  consecutive_pct: string;
  max_episodes_in_one_day: string;
  people: string;
  server_ids: string[];
}

interface RawHourlyRow {
  hour: string;
  watch_count: string;
  total_watch_ms: string;
  pct_of_total: string;
}

interface RawTrendRow {
  start: string;
  watch_count: string;
  total_watch_hours: string;
}

type RawBingeQueryRow = { consecutive_plays_pct: string } & (RawBingeRow | { show_media_id: null });

type Window = ReturnType<typeof resolveLocalLibraryWindow>;

// Sessions with a media identity, counted or not, started within the window, on the selected
// servers and, when one is given, in a library that holds that title. Sessions are aliased sess.
function sessionScopeSql(
  window: Window,
  serverIds: string[] | undefined,
  libraryId: string | undefined
): SQL {
  const lower = window.startDate
    ? sql`AND sess.started_at >= ${window.startDate}::timestamptz`
    : sql``;
  const library = libraryId
    ? sql`AND EXISTS (
        SELECT 1 FROM library_items li
        WHERE li.media_id = sess.media_id AND li.library_id = ${libraryId}
          AND li.server_id = sess.server_id
      )`
    : sql``;
  return sql`sess.media_id IS NOT NULL
    ${lower} AND sess.started_at < ${window.endDate}::timestamptz
    ${buildMultiServerFragment(serverIds, 'sess.server_id')}
    ${library}`;
}

// One row per counted episode play (resume chain) in scope, keyed by person and show identity.
// A play is consecutive when it is a different episode starting 30 minutes or less after the
// same person's previous play of the show ended. A play ends when its last segment stops, so a
// chain reads every segment in scope, counted or not, and is kept when any segment counts.
// Gaps only see plays inside the window, so a binge that began before it starts fresh.
// Every row carries the share of all plays that were consecutive, with no threshold; with no
// binge shows it comes back alone in one row with no show. Servers and art are read only for
// the shows that make the list.
function buildBingeQuery(
  segments: SQL,
  bingeThreshold: number,
  limit: number,
  localDate: (ts: SQL) => SQL
): SQL {
  const show = sql`COALESCE(sh.merged_into_id, sess.show_media_id)`;
  const episode = sql`COALESCE(em.merged_into_id, sess.media_id)`;
  return sql`
    WITH chains AS (
      SELECT su.user_id, ${show} AS show_id, COALESCE(sess.reference_id, sess.id) AS chain_id,
        ${episode} AS episode,
        MIN(sess.started_at) AS started_at,
        MAX(sess.stopped_at) AS stopped_at,
        (array_agg(sess.server_id ORDER BY sess.started_at))[1] AS server_id,
        (array_agg(sess.thumb_path ORDER BY sess.started_at))[1] AS thumb_path
      FROM sessions sess
      JOIN server_users su ON su.id = sess.server_user_id
      LEFT JOIN media sh ON sh.id = sess.show_media_id AND sh.merged_into_id IS NOT NULL
      LEFT JOIN media em ON em.id = sess.media_id AND em.merged_into_id IS NOT NULL
      WHERE ${segments}
        AND sess.media_type = 'episode'
        AND sess.show_media_id IS NOT NULL
        AND sess.stopped_at IS NOT NULL
      GROUP BY 1, 2, 3, 4
      HAVING BOOL_OR(${countedSessionSql('sess')})
    ),
    plays AS (
      SELECT c.*,
        COALESCE(
          c.started_at - LAG(c.stopped_at) OVER w <= INTERVAL '30 minutes'
            AND c.episode <> LAG(c.episode) OVER w,
          false
        ) AS consecutive
      FROM chains c
      WINDOW w AS (PARTITION BY c.user_id, c.show_id ORDER BY c.started_at, c.episode, c.chain_id)
    ),
    person_days AS (
      SELECT user_id, show_id, COUNT(*) AS plays,
        COUNT(*) FILTER (WHERE consecutive) AS consecutive,
        COUNT(DISTINCT episode) AS episodes
      FROM plays
      GROUP BY user_id, show_id, ${localDate(sql`started_at`)}
    ),
    per_person AS (
      SELECT user_id, show_id, SUM(plays) AS plays, SUM(consecutive) AS consecutive,
        MAX(episodes) AS max_per_day
      FROM person_days
      GROUP BY user_id, show_id
      HAVING SUM(consecutive) >= ${bingeThreshold}
    ),
    ranked AS (
      SELECT s.show_id, shm.title, SUM(s.plays) AS plays, SUM(s.consecutive) AS consecutive,
        MAX(s.max_per_day) AS max_per_day, COUNT(*) AS people,
        ROW_NUMBER() OVER (
          ORDER BY SUM(s.consecutive) DESC, MAX(s.max_per_day) DESC, shm.title, s.show_id
        ) AS rank
      FROM per_person s
      JOIN media shm ON shm.id = s.show_id
      GROUP BY s.show_id, shm.title
      ORDER BY rank
      LIMIT ${limit}
    ),
    ranked_plays AS (
      SELECT p.show_id, p.server_id, p.thumb_path, p.started_at
      FROM plays p
      JOIN per_person USING (user_id, show_id)
      WHERE p.show_id IN (SELECT show_id FROM ranked)
    ),
    server_counts AS (
      SELECT show_id, server_id, COUNT(*) AS plays FROM ranked_plays GROUP BY show_id, server_id
    ),
    share AS (
      SELECT COALESCE(
        ROUND(100.0 * COUNT(*) FILTER (WHERE consecutive) / NULLIF(COUNT(*), 0), 1), 0
      )::text AS consecutive_plays_pct
      FROM plays
    )
    SELECT
      share.consecutive_plays_pct,
      r.show_id::text AS show_media_id,
      r.title AS show_title,
      (SELECT sc.server_id::text FROM server_counts sc WHERE sc.show_id = r.show_id
        ORDER BY sc.plays DESC, sc.server_id LIMIT 1) AS primary_server_id,
      (SELECT rp.thumb_path FROM ranked_plays rp WHERE rp.show_id = r.show_id
        ORDER BY rp.thumb_path IS NULL, rp.started_at DESC LIMIT 1) AS thumb_path,
      r.plays::text AS total_episode_watches,
      r.consecutive::text AS consecutive_episodes,
      ROUND(100.0 * r.consecutive / r.plays, 1)::text AS consecutive_pct,
      r.max_per_day::text AS max_episodes_in_one_day,
      r.people::text AS people,
      (SELECT array_agg(sc.server_id::text ORDER BY sc.server_id::text) FROM server_counts sc
        WHERE sc.show_id = r.show_id) AS server_ids
    FROM share
    LEFT JOIN ranked r ON true
    ORDER BY r.rank`;
}

// One point per bucket from the window's start (or the first session for all time) to its
// last day, zero-filled, with buckets cut in the request timezone.
function buildTrendQuery(
  scope: SQL,
  window: Window,
  bucket: TrendBucket,
  localDate: (ts: SQL) => SQL
): SQL {
  const unit = sql.raw(`'${bucket}'`);
  const local = (ts: SQL) => sql`date_trunc(${unit}, ${localDate(ts)}::timestamp)`;
  const first = window.startDate
    ? local(sql`${window.startDate}::timestamptz`)
    : sql`(SELECT MIN(bucket) FROM buckets)`;
  return sql`
    WITH buckets AS (
      SELECT ${local(sql`sess.started_at`)} AS bucket,
        ${playCountSql('sess')} AS watch_count,
        SUM(sess.duration_ms) AS watch_ms
      FROM sessions sess
      WHERE ${scope}
      GROUP BY 1
    ),
    series AS (
      SELECT generate_series(
        ${first},
        ${local(sql`${window.lastDay}::timestamptz`)},
        ${sql.raw(`INTERVAL '1 ${bucket}'`)}
      ) AS bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS start,
      COALESCE(b.watch_count, 0)::text AS watch_count,
      ROUND(COALESCE(b.watch_ms, 0) / 3600000.0, 2)::text AS total_watch_hours
    FROM series s
    LEFT JOIN buckets b ON b.bucket = s.bucket
    ORDER BY s.bucket`;
}

/**
 * The earliest bucket with the most plays and the earliest with the fewest; null with no plays.
 * A bucket the window covers only part of, such as today, can already be the busiest, but not the
 * quietest.
 */
function busiestAndQuietest(
  trend: TrendPoint[],
  partial: SeriesMeta['partial']
): {
  busiest: string | null;
  quietest: string | null;
} {
  if (trend.every((point) => point.watchCount === 0)) return { busiest: null, quietest: null };
  const whole = trend.slice(partial.first ? 1 : 0, partial.last ? -1 : undefined);
  const busiest = trend.reduce((a, b) => (b.watchCount > a.watchCount ? b : a));
  const quietest = whole.reduce<TrendPoint | null>(
    (a, b) => (a && b.watchCount >= a.watchCount ? a : b),
    null
  );
  return { busiest: busiest.start, quietest: quietest?.start ?? null };
}

export const libraryPatternsRoute: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: LibraryPatternsQueryInput }>(
    '/patterns',
    { preHandler: [app.requirePermission('insights', 'read')] },
    async (request, reply) => {
      const query = libraryPatternsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.badRequest('Invalid query parameters');
      }

      const {
        serverId,
        serverIds: rawServerIds,
        libraryId,
        includeBinge,
        includePeakTimes,
        includeSeasonalTrends,
        bingeThreshold,
        limit,
        timezone,
      } = query.data;
      const tz = timezone ?? 'UTC';
      const window = resolveLocalLibraryWindow(query.data, timezone);
      const bucket = bucketForDays(window.days);

      const resolvedIds = resolveServerIds(request.user, serverId, rawServerIds);
      const segments = sessionScopeSql(window, resolvedIds, libraryId);
      const scope = sql`${countedSessionSql('sess')} AND ${segments}`;

      const serverCacheKey = serverCacheSegment(resolvedIds);
      // v2: the window and Max/Day moved from UTC days to the request timezone's
      const cacheKey = buildLibraryCacheKey(
        `${REDIS_KEYS.LIBRARY_PATTERNS}:v2`,
        serverCacheKey,
        `${libraryId ?? 'all'}-${window.cacheSegment}-${bingeThreshold}-${limit}-${includeBinge}-${includePeakTimes}-${includeSeasonalTrends}-${tz}`
      );

      const cached = await app.redis.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as PatternsResponse;
        } catch {
          // Fall through to compute
        }
      }

      const zone = await databaseZone(tz);
      const localDate = (ts: SQL) =>
        dayInRangeSql(sql`(${ts} AT TIME ZONE ${zone})::date`, tz, {
          start: window.startDate,
          end: window.lastDay,
        });

      let bingeShows: BingeShow[] = [];
      let hourlyDistribution: HourlyDistribution[] = [];
      let peakHour = 0;
      let peakDayOfWeek = 0;
      let points: TrendPoint[] = [];
      let partial: SeriesMeta['partial'] = { first: false, last: false };
      let consecutivePlaysPct = 0;

      const queries: Promise<void>[] = [];

      queries.push(
        (async () => {
          const result = await db.execute(
            buildBingeQuery(segments, bingeThreshold, includeBinge ? limit : 0, localDate)
          );
          const rows = result.rows as unknown as RawBingeQueryRow[];
          consecutivePlaysPct = parseFloat(rows[0]?.consecutive_plays_pct ?? '0');
          bingeShows = rows.flatMap((row) =>
            row.show_media_id === null
              ? []
              : [
                  {
                    showMediaId: row.show_media_id,
                    showTitle: row.show_title,
                    primaryServerId: row.primary_server_id,
                    thumbPath: row.thumb_path,
                    totalEpisodeWatches: parseInt(row.total_episode_watches, 10),
                    consecutiveEpisodes: parseInt(row.consecutive_episodes, 10),
                    consecutivePct: parseFloat(row.consecutive_pct),
                    maxEpisodesInOneDay: parseInt(row.max_episodes_in_one_day, 10),
                    people: parseInt(row.people, 10),
                    serverIds: row.server_ids,
                  },
                ]
          );
        })()
      );

      if (includePeakTimes) {
        queries.push(
          (async () => {
            const hourlyResult = await db.execute(sql`
              WITH hourly AS (
                SELECT
                  EXTRACT(HOUR FROM sess.started_at AT TIME ZONE ${zone})::int AS hour,
                  ${playCountSql('sess')} AS watch_count,
                  SUM(sess.duration_ms) AS total_watch_ms
                FROM sessions sess
                WHERE ${scope}
                GROUP BY 1
              ),
              total AS (
                SELECT SUM(watch_count) AS total FROM hourly
              )
              SELECT
                h.hour::text AS hour,
                h.watch_count::text AS watch_count,
                h.total_watch_ms::text AS total_watch_ms,
                ROUND((100.0 * h.watch_count / NULLIF(t.total, 0))::numeric, 1)::text AS pct_of_total
              FROM hourly h
              CROSS JOIN total t
              ORDER BY h.hour
            `);

            hourlyDistribution = (hourlyResult.rows as unknown as RawHourlyRow[]).map((row) => ({
              hour: parseInt(row.hour, 10),
              watchCount: parseInt(row.watch_count, 10),
              totalWatchMs: parseInt(row.total_watch_ms, 10),
              pctOfTotal: parseFloat(row.pct_of_total || '0'),
            }));

            if (hourlyDistribution.length > 0) {
              peakHour = hourlyDistribution.reduce((max, h) =>
                h.watchCount > max.watchCount ? h : max
              ).hour;
            }

            const peakResult = await db.execute(sql`
              SELECT
                (SELECT EXTRACT(DOW FROM sess.started_at AT TIME ZONE ${zone})::int AS day_of_week
                 FROM sessions sess
                 WHERE ${scope}
                 GROUP BY 1
                 ORDER BY ${playCountSql('sess')} DESC
                 LIMIT 1
                )::text AS peak_day_of_week
            `);

            const peakRow = peakResult.rows[0] as unknown as { peak_day_of_week: string | null };
            peakDayOfWeek = parseInt(peakRow?.peak_day_of_week || '0', 10);
          })()
        );
      }

      if (includeSeasonalTrends) {
        queries.push(
          (async () => {
            const [trendResult, edges] = await Promise.all([
              db.execute(buildTrendQuery(scope, window, bucket, localDate)),
              queryBucketEdges({
                bucketInterval: `1 ${bucket}`,
                timezone: zone,
                rangeStart: window.startDate,
                rangeEnd: window.endDate,
              }),
            ]);
            partial = edges;
            points = (trendResult.rows as unknown as RawTrendRow[]).map((row) => ({
              start: row.start,
              watchCount: parseInt(row.watch_count, 10),
              totalWatchHours: parseFloat(row.total_watch_hours),
            }));
          })()
        );
      }

      await Promise.all(queries);

      const response: PatternsResponse = {
        bingeShows,
        peakTimes: {
          hourlyDistribution,
          peakHour,
          peakDayOfWeek,
        },
        trend: { bucket, points, partial, ...busiestAndQuietest(points, partial) },
        summary: { consecutivePlaysPct },
      };

      await app.redis.setex(cacheKey, CACHE_TTL.LIBRARY_PATTERNS, JSON.stringify(response));
      return response;
    }
  );
};
