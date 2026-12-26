/**
 * Concurrent Streams Statistics Route
 *
 * GET /concurrent - Concurrent stream history
 */

import type { FastifyPluginAsync } from 'fastify';
import { statsQuerySchema } from '@tracearr/shared';
import { databaseZone, getBucketInterval, peakBucketInterval, resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryConcurrentStreams, seriesMeta } from './queries.js';

export const concurrentRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /**
   * GET /concurrent - The most streams running at once in each bucket, cut in the request
   * timezone, with a meta block like /plays?buckets=range. The rows keep the shape the
   * released mobile app reads.
   */
  app.get('/concurrent', readStats, async (request, reply) => {
    const query = statsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, timezone } = query.data;
    const now = new Date();
    const dateRange = resolveDateRange(period, startDate, endDate, now);
    const tz = await databaseZone(timezone ?? 'UTC');

    const resolvedIds = resolveServerIds(request.user, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const bucketInterval =
      period === 'custom' ? peakBucketInterval(dateRange) : getBucketInterval(period);

    const [data, meta] = await Promise.all([
      queryConcurrentStreams({
        rangeStart: dateRange.start,
        rangeEnd: dateRange.end,
        bucketInterval,
        timezone: tz,
        serverFilter,
      }),
      seriesMeta({ bucketInterval, timezone: tz, dateRange, now }),
    ]);

    return { data, meta };
  });
};
