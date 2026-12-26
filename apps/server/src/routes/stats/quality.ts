/**
 * Quality Statistics Route
 *
 * GET /quality - Direct play / direct stream / transcode breakdown
 * Uses prepared statement for 10-30% query plan reuse speedup (when no server filter)
 */

import type { FastifyPluginAsync } from 'fastify';
import { statsQuerySchema } from '@tracearr/shared';
import { qualityStatsSince } from '../../db/prepared.js';
import { resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryQualityBreakdown, computeQualityBreakdown } from './queries.js';

export const qualityRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /**
   * GET /quality - Direct play / direct stream / transcode breakdown
   * Uses prepared statement for better performance when no server filter
   */
  app.get('/quality', readStats, async (request, reply) => {
    const query = statsQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);
    const needsServerFilter = resolvedIds !== undefined;

    // The prepared statement takes a start only: no end, no server filter
    if (!dateRange.start || period === 'custom' || needsServerFilter) {
      return queryQualityBreakdown({
        rangeStart: dateRange.start,
        rangeEnd: period === 'custom' ? dateRange.end : undefined,
        serverFilter,
      });
    }

    const qualityStats = await qualityStatsSince.execute({ since: dateRange.start });
    return computeQualityBreakdown(qualityStats);
  });
};
