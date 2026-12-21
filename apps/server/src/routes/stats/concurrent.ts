/**
 * Concurrent Streams Statistics Route
 *
 * GET /concurrent - Concurrent stream history
 */

import type { FastifyPluginAsync } from 'fastify';
import { statsQuerySchema } from '@tracearr/shared';
import { getBucketInterval, resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryConcurrentStreams } from './queries.js';

export const concurrentRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /**
   * GET /concurrent - Concurrent stream history (true concurrency)
   *
   * Uses an event-based algorithm: treats each session start as +1 and stop as -1,
   * calculates running totals, then finds peak per time bucket.
   * This scans the sessions table once instead of per-sample-point.
   */
  app.get('/concurrent', readStats, async (request, reply) => {
    const query = statsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const bucketInterval = getBucketInterval(period);
    const rangeStart = dateRange.start ?? new Date(0);
    const rangeEnd = dateRange.end ?? new Date();

    const data = await queryConcurrentStreams({
      rangeStart,
      rangeEnd,
      bucketInterval,
      serverFilter,
    });

    return { data };
  });
};
