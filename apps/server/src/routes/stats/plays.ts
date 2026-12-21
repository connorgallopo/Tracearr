/**
 * Play Statistics Routes
 *
 * GET /plays - Plays over time (engagement-based, >= 2 min sessions).
 *   Accepts an optional mediaType filter (movie|episode); omitting it keeps
 *   the response identical to before the filter existed. buckets=range sizes
 *   the buckets to the range, adds durationMs to each row and returns a meta
 *   block naming the bucket, the end buckets the range covers only part of and
 *   whether the last bucket is still filling.
 * GET /plays-by-dayofweek - Plays grouped by day of week
 * GET /plays-by-hourofday - Plays grouped by hour of day
 *
 * All three take groupBy=mediaType, which adds music and returns one series
 * per media group (movie, show, music), each row tagged with mediaType.
 *
 * All endpoints use engagement-based counting which filters out
 * sessions shorter than 2 minutes (Netflix-style "intent" threshold).
 */

import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'drizzle-orm';
import { playsBreakdownQuerySchema, playsQuerySchema, type SeriesMeta } from '@tracearr/shared';
import {
  SERIES_BUCKET_INTERVAL,
  getBucketInterval,
  rangeBucket,
  resolveDateRange,
} from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment, viewScope } from '../../lib/scope.js';
import {
  queryBucketEdges,
  queryPlaysOverTime,
  queryPlaysByDayOfWeek,
  queryPlaysByHourOfDay,
} from './queries.js';

export const playsRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /**
   * GET /plays - Plays over time (engagement-based)
   *
   * Returns validated plays (sessions >= 2 min) in buckets sized by the period, or by the
   * range with buckets=range, in the request timezone.
   */
  app.get('/plays', readStats, async (request, reply) => {
    const query = playsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const {
      period,
      startDate,
      endDate,
      serverId,
      serverIds,
      timezone,
      mediaType,
      groupBy,
      buckets,
    } = query.data;
    const authUser = request.user;
    const now = new Date();
    const dateRange = resolveDateRange(period, startDate, endDate, now);
    // Default to UTC for backwards compatibility
    const tz = timezone ?? 'UTC';

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const customEnd = period === 'custom' && dateRange.end ? dateRange.end : undefined;
    const mediaTypeFilter = mediaType ? sql`AND media_type = ${mediaType}` : undefined;
    const playsParams = {
      rangeStart: dateRange.start,
      timezone: tz,
      serverFilter,
      endDate: customEnd,
      mediaTypeFilter,
      groupByMediaType: groupBy === 'mediaType',
    };

    if (buckets !== 'range') {
      const data = await queryPlaysOverTime({
        ...playsParams,
        bucketInterval: getBucketInterval(period),
      });
      return { data };
    }

    const bucket = rangeBucket(period, dateRange);
    const bucketInterval = SERIES_BUCKET_INTERVAL[bucket];
    const rangeEnd = new Date(Math.min(dateRange.end.getTime(), now.getTime()));
    const [data, partial] = await Promise.all([
      queryPlaysOverTime({ ...playsParams, bucketInterval, withDuration: true }),
      queryBucketEdges({ bucketInterval, timezone: tz, rangeStart: dateRange.start, rangeEnd }),
    ]);
    const meta: SeriesMeta = {
      bucket,
      rangeStart: dateRange.start?.toISOString() ?? null,
      rangeEnd: rangeEnd.toISOString(),
      partial,
      inProgress: dateRange.end.getTime() >= now.getTime(),
    };

    return { data, meta };
  });

  /**
   * GET /plays-by-dayofweek - Plays grouped by day of week (engagement-based)
   *
   * Returns validated plays (sessions >= 2 min) grouped by day of week.
   */
  app.get('/plays-by-dayofweek', readStats, async (request, reply) => {
    const query = playsBreakdownQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, timezone, groupBy } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);
    // Default to UTC for backwards compatibility
    const tz = timezone ?? 'UTC';

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, await viewScope(request));
    const customEnd = period === 'custom' ? dateRange.end : undefined;

    const data = await queryPlaysByDayOfWeek({
      rangeStart: dateRange.start,
      timezone: tz,
      serverFilter,
      endDate: customEnd,
      groupByMediaType: groupBy === 'mediaType',
    });

    return { data };
  });

  /**
   * GET /plays-by-hourofday - Plays grouped by hour of day (engagement-based)
   *
   * Returns validated plays (sessions >= 2 min) grouped by hour of day.
   * Queries sessions table directly with duration filter since engagement
   * view only has daily granularity.
   */
  app.get('/plays-by-hourofday', readStats, async (request, reply) => {
    const query = playsBreakdownQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, timezone, groupBy } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);
    // Default to UTC for backwards compatibility
    const tz = timezone ?? 'UTC';

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, await viewScope(request));
    const customEnd = period === 'custom' ? dateRange.end : undefined;

    const data = await queryPlaysByHourOfDay({
      rangeStart: dateRange.start,
      timezone: tz,
      serverFilter,
      endDate: customEnd,
      groupByMediaType: groupBy === 'mediaType',
    });

    return { data };
  });
};
