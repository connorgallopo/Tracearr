/**
 * Bandwidth Statistics Routes
 *
 * GET /bandwidth/daily - Daily bandwidth usage over time
 * GET /bandwidth/top-users - Top bandwidth consumers
 * GET /bandwidth/summary - Overall bandwidth summary
 * GET /bandwidth/peak - Peak combined bitrate over time and hours at each bitrate
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import {
  bandwidthPeakQuerySchema,
  statsQuerySchema,
  type BandwidthPeakResponse,
  type BandwidthSummaryServerKpis,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { getTimescaleStatus } from '../../db/timescale.js';
import '../../db/schema.js';
import { databaseZone, dayInRangeSql, peakBucketInterval, resolveDateRange } from './utils.js';
import { queryHoursByBitrate, queryPeakBitrate, seriesMeta } from './queries.js';
import { resolveServerIds, buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { representativeAccountOrderSql } from '../../utils/representativeAccount.js';

// Extended schema with optional serverUserId filter
const bandwidthQuerySchema = statsQuerySchema.safeExtend({
  serverUserId: z.uuid().optional(),
});

/**
 * Check if the daily_bandwidth_by_user aggregate exists
 */
async function hasBandwidthAggregate(): Promise<boolean> {
  try {
    return (await getTimescaleStatus()).continuousAggregates.includes('daily_bandwidth_by_user');
  } catch {
    return false;
  }
}

interface SummaryRow {
  server_id: string | null;
  total_sessions: number;
  total_bytes: string | null;
  avg_bitrate: string | null;
  peak_bitrate: number | null;
  min_bitrate: number | null;
  median_bitrate: string | null;
  total_duration_ms: string | null;
  unique_users: number;
}

function toSummaryKpis(row: SummaryRow | undefined): BandwidthSummaryServerKpis {
  const totalBytes = Number(row?.total_bytes ?? 0);
  const avgBitrate = Number(row?.avg_bitrate ?? 0);
  const peakBitrate = row?.peak_bitrate ?? 0;
  const totalDurationMs = Number(row?.total_duration_ms ?? 0);
  return {
    totalSessions: row?.total_sessions ?? 0,
    totalBytes,
    totalGb: Math.round((totalBytes / 1e9) * 100) / 100,
    avgBitrate,
    peakBitrate,
    minBitrate: row?.min_bitrate ?? 0,
    medianBitrate: Number(row?.median_bitrate ?? 0),
    totalDurationMs,
    uniqueUsers: row?.unique_users ?? 0,
    avgBitrateMbps: Math.round((avgBitrate / 1000) * 100) / 100,
    peakBitrateMbps: Math.round((peakBitrate / 1000) * 100) / 100,
    totalHours: Math.round((totalDurationMs / 3600000) * 10) / 10,
  };
}

export const bandwidthRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('bandwidth', 'read')] };
  /**
   * GET /bandwidth/daily - Daily bandwidth usage over time
   *
   * Reads the plays themselves: a day is the viewer's, and a daily total kept in UTC cannot be
   * split into local days.
   *
   * Groups by (day, server_id) so each row carries a serverId discriminator.
   * Single-server requests return one row per day; multi-server returns one per server per day.
   */
  app.get('/bandwidth/daily', readStats, async (request, reply) => {
    const query = bandwidthQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, serverUserId, timezone } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const userFilter = serverUserId ? sql`AND server_user_id = ${serverUserId}` : sql``;

    const tz = timezone ?? 'UTC';
    const zone = await databaseZone(tz);
    // started_at::date is the day in the transaction's timezone, which costs less per play than
    // AT TIME ZONE and never stays on the pooled connection. The rows are sorted here, since an
    // ORDER BY makes the planner sort every play instead of hashing them.
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('TimeZone', ${zone}, true)`);
      return tx.execute(sql`
        SELECT
          day::text AS date,
          server_id,
          COUNT(*)::int AS sessions,
          -- Session-weighted, like the summary: sum(bitrate) / session count
          (COALESCE(SUM(bitrate), 0)::numeric / COUNT(*))::bigint AS avg_bitrate,
          -- Calculate actual data transferred in bytes: kbps * ms / 8 = bytes
          (SUM(bitrate * duration_ms) / 8)::bigint AS total_bytes,
          MAX(bitrate) AS peak_bitrate,
          SUM(duration_ms)::bigint AS total_duration_ms
        FROM (
          SELECT
            ${dayInRangeSql(sql`started_at::date`, tz, dateRange)} AS day,
            server_id, bitrate, duration_ms
          FROM sessions
          WHERE true
          ${dateRange.start ? sql`AND started_at >= ${dateRange.start}` : sql``}
          ${period === 'custom' ? sql`AND started_at < ${dateRange.end}` : sql``}
          ${serverFilter}
          ${userFilter}
        ) plays
        GROUP BY day, server_id
      `);
    });

    const rows = result.rows as {
      date: string;
      server_id: string;
      sessions: number;
      total_bytes: string | null;
      avg_bitrate: string;
      peak_bitrate: number | null;
      total_duration_ms: string | null;
    }[];
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    rows.sort((a, b) => order(a.date, b.date) || order(a.server_id, b.server_id));

    return {
      data: rows.map((r) => {
        const totalBytes = Number(r.total_bytes ?? 0);
        const avgBitrate = Number(r.avg_bitrate);
        const totalDurationMs = Number(r.total_duration_ms ?? 0);
        return {
          date: r.date,
          serverId: r.server_id,
          sessions: r.sessions,
          totalBytes,
          totalGb: Math.round((totalBytes / 1e9) * 100) / 100,
          avgBitrate,
          peakBitrate: r.peak_bitrate ?? 0,
          totalDurationMs,
          avgBitrateMbps: Math.round((avgBitrate / 1000) * 100) / 100,
          totalHours: Math.round((totalDurationMs / 3600000) * 10) / 10,
        };
      }),
    };
  });

  /**
   * GET /bandwidth/top-users - Top bandwidth consumers
   *
   * Returns identities ranked by total bandwidth consumption across selected
   * servers. A merged person is one row: bytes/sessions summed across every
   * account they have on the resolved servers, with a representative account
   * (deterministic tiebreak) carrying the serverId/serverUserId for the row.
   */
  app.get('/bandwidth/top-users', readStats, async (request, reply) => {
    const query = statsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    if (resolvedIds?.length === 0) {
      return { data: [] };
    }
    const useAggregate = await hasBandwidthAggregate();

    let result;

    if (useAggregate) {
      const serverFilter = scopedServerFragment(
        resolvedIds,
        request.scope,
        'dbu.server_id',
        sql`dbu.server_user_id`
      );
      const serverFilterSu2 = buildMultiServerFragment(resolvedIds, 'su2.server_id');
      const baseWhere = dateRange.start
        ? sql`WHERE dbu.day >= ${dateRange.start}`
        : sql`WHERE true`;

      result = await db.execute(sql`
        SELECT
          u.username AS username,
          COALESCE(u.name, u.username) AS identity_name,
          rep.thumb_url AS thumb_url,
          rep.id AS server_user_id,
          rep.server_id AS server_id,
          -- Calculate actual data transferred in bytes: kbps * ms / 8 = bytes
          (SUM(dbu.total_bits_ms) / 8)::bigint AS total_bytes,
          SUM(dbu.session_count)::int AS sessions,
          (SUM(dbu.avg_bitrate * dbu.session_count) / NULLIF(SUM(dbu.session_count), 0))::bigint AS avg_bitrate,
          SUM(dbu.total_duration_ms)::bigint AS total_duration_ms
        FROM daily_bandwidth_by_user dbu
        JOIN server_users su ON dbu.server_user_id = su.id
        JOIN users u ON su.user_id = u.id
        INNER JOIN LATERAL (
          SELECT su2.id, su2.thumb_url, su2.server_id
          FROM server_users su2
          WHERE su2.user_id = u.id ${serverFilterSu2}
          ORDER BY ${representativeAccountOrderSql('su2')}
          LIMIT 1
        ) rep ON true
        ${baseWhere}
        ${period === 'custom' ? sql`AND dbu.day < ${dateRange.end}` : sql``}
        ${serverFilter}
        GROUP BY u.id, u.name, rep.id, rep.thumb_url, rep.server_id
        ORDER BY total_bytes DESC
        LIMIT 10
      `);
    } else {
      const serverFilter = scopedServerFragment(
        resolvedIds,
        request.scope,
        's.server_id',
        sql`s.server_user_id`
      );
      const serverFilterSu2 = buildMultiServerFragment(resolvedIds, 'su2.server_id');
      const baseWhere = dateRange.start
        ? sql`WHERE s.started_at >= ${dateRange.start}`
        : sql`WHERE true`;

      result = await db.execute(sql`
        SELECT
          u.username AS username,
          COALESCE(u.name, u.username) AS identity_name,
          rep.thumb_url AS thumb_url,
          rep.id AS server_user_id,
          rep.server_id AS server_id,
          -- Calculate actual data transferred in bytes: kbps * ms / 8 = bytes
          (SUM(COALESCE(s.bitrate, 0)::bigint * COALESCE(s.duration_ms, 0)::bigint) / 8)::bigint AS total_bytes,
          COUNT(*)::int AS sessions,
          (SUM(COALESCE(s.bitrate, 0)::bigint) / NULLIF(COUNT(*), 0))::bigint AS avg_bitrate,
          SUM(COALESCE(s.duration_ms, 0))::bigint AS total_duration_ms
        FROM sessions s
        JOIN server_users su ON s.server_user_id = su.id
        JOIN users u ON su.user_id = u.id
        INNER JOIN LATERAL (
          SELECT su2.id, su2.thumb_url, su2.server_id
          FROM server_users su2
          WHERE su2.user_id = u.id ${serverFilterSu2}
          ORDER BY ${representativeAccountOrderSql('su2')}
          LIMIT 1
        ) rep ON true
        ${baseWhere}
        ${period === 'custom' ? sql`AND s.started_at < ${dateRange.end}` : sql``}
        ${serverFilter}
        GROUP BY u.id, u.name, rep.id, rep.thumb_url, rep.server_id
        ORDER BY total_bytes DESC
        LIMIT 10
      `);
    }

    const rows = result.rows as {
      username: string;
      identity_name: string | null;
      thumb_url: string | null;
      server_user_id: string;
      server_id: string;
      total_bytes: string | null;
      sessions: number;
      avg_bitrate: string | null;
      total_duration_ms: string | null;
    }[];

    return {
      data: rows.map((r) => {
        const totalBytes = Number(r.total_bytes ?? 0);
        return {
          username: r.username,
          identityName: r.identity_name,
          thumbUrl: r.thumb_url,
          serverUserId: r.server_user_id,
          serverId: r.server_id,
          totalBytes,
          totalGb: Math.round((totalBytes / 1e9) * 100) / 100,
          sessions: r.sessions,
          avgBitrate: Number(r.avg_bitrate ?? 0),
          totalDurationMs: Number(r.total_duration_ms ?? 0),
          avgBitrateMbps: Math.round((Number(r.avg_bitrate ?? 0) / 1000) * 100) / 100,
          totalHours: Math.round((Number(r.total_duration_ms ?? 0) / 3600000) * 10) / 10,
        };
      }),
    };
  });

  /**
   * GET /bandwidth/summary - Overall bandwidth summary
   *
   * Returns aggregate KPIs spanning all selected servers.
   * Also returns a byServer breakdown keyed by server ID when more than one server is in scope.
   */
  app.get('/bandwidth/summary', readStats, async (request, reply) => {
    const query = statsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(
      resolvedIds,
      request.scope,
      's.server_id',
      sql`s.server_user_id`
    );

    // One read of the plays feeds the sums and the medians. The sums go per account first, so
    // counting people reads a few accounts instead of every play. The row with no server is all
    // of them together, where unique_users counts identities (server_users.user_id): a person
    // merged across two selected servers counts once. A server's own row counts its accounts.
    const result = await db.execute(sql`
        WITH plays AS MATERIALIZED (
          SELECT s.server_id, s.server_user_id, s.bitrate, s.duration_ms
          FROM sessions s
          WHERE true
          ${dateRange.start ? sql`AND s.started_at >= ${dateRange.start}` : sql``}
          ${period === 'custom' ? sql`AND s.started_at < ${dateRange.end}` : sql``}
          ${serverFilter}
        ),
        accounts AS (
          SELECT
            server_id,
            server_user_id,
            COUNT(*) AS sessions,
            SUM(bitrate * duration_ms) AS bits,
            SUM(bitrate) AS bitrates,
            MAX(bitrate) AS peak_bitrate,
            MIN(bitrate) FILTER (WHERE bitrate > 0) AS min_bitrate,
            SUM(duration_ms) AS duration_ms
          FROM plays
          GROUP BY server_id, server_user_id
        ),
        totals AS (
          SELECT
            a.server_id,
            COALESCE(SUM(a.sessions), 0)::int AS total_sessions,
            -- Calculate actual data transferred in bytes: kbps * ms / 8 = bytes
            (SUM(a.bits) / 8)::bigint AS total_bytes,
            -- Session-weighted: sum(bitrate) / session count, matching the daily chart and
            -- top-users formula so this KPI never disagrees with the chart it summarizes.
            (COALESCE(SUM(a.bitrates), 0) / NULLIF(SUM(a.sessions), 0))::bigint AS avg_bitrate,
            MAX(a.peak_bitrate) AS peak_bitrate,
            MIN(a.min_bitrate) AS min_bitrate,
            SUM(a.duration_ms)::bigint AS total_duration_ms,
            (CASE GROUPING(a.server_id)
              WHEN 1 THEN COUNT(DISTINCT su.user_id)
              ELSE COUNT(*)
            END)::int AS unique_users
          FROM accounts a
          JOIN server_users su ON su.id = a.server_user_id
          GROUP BY GROUPING SETS ((a.server_id), ())
        ),
        medians AS (
          SELECT
            server_id,
            PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY COALESCE(bitrate, 0))::bigint AS median_bitrate
          FROM plays
          GROUP BY GROUPING SETS ((server_id), ())
        )
        SELECT totals.*, medians.median_bitrate
        FROM totals
        LEFT JOIN medians ON medians.server_id IS NOT DISTINCT FROM totals.server_id
      `);

    const rows = result.rows as unknown as SummaryRow[];
    const byServer: Record<string, BandwidthSummaryServerKpis> = {};
    for (const row of rows) {
      if (row.server_id) byServer[row.server_id] = toSummaryKpis(row);
    }

    return { ...toSummaryKpis(rows.find((row) => row.server_id === null)), byServer };
  });

  /**
   * GET /bandwidth/peak - For each bucket, the highest total of the bitrates of streams running
   * at once across the selected servers, one series per server when more than one has streams,
   * and how long that total sat in each band over the range. Remote streams by default.
   */
  app.get('/bandwidth/peak', readStats, async (request, reply) => {
    const query = bandwidthPeakQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, timezone, streams } = query.data;
    const now = new Date();
    const dateRange = resolveDateRange(period, startDate, endDate, now);
    const tz = await databaseZone(timezone ?? 'UTC');

    const resolvedIds = resolveServerIds(request.user, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const bucketInterval = peakBucketInterval(dateRange);
    const sweep = {
      rangeStart: dateRange.start,
      rangeEnd: dateRange.end,
      serverFilter,
      remoteOnly: streams === 'remote',
    };

    const [series, hoursByBitrate, meta] = await Promise.all([
      queryPeakBitrate({ ...sweep, bucketInterval, timezone: tz }),
      queryHoursByBitrate(sweep),
      seriesMeta({ bucketInterval, timezone: tz, dateRange, now }),
    ]);
    const data: BandwidthPeakResponse = { ...series, hoursByBitrate, meta };

    return { data };
  });
};
