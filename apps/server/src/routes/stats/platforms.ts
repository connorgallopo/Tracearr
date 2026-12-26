/**
 * Platform Statistics Route
 *
 * GET /platforms - Plays by platform
 * Uses prepared statement for 10-30% query plan reuse speedup (when no server filter)
 */

import type { FastifyPluginAsync } from 'fastify';
import { statsQuerySchema } from '@tracearr/shared';
import { playsByPlatformSince } from '../../db/prepared.js';
import { resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryPlatforms } from './queries.js';

export const platformsRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /**
   * GET /platforms - Plays by platform
   * Uses prepared statement for better performance when no server filter
   */
  app.get('/platforms', readStats, async (request, reply) => {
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
      const data = await queryPlatforms({
        rangeStart: dateRange.start,
        rangeEnd: period === 'custom' ? dateRange.end : undefined,
        serverFilter,
      });
      return { data };
    }

    const platformStats = await playsByPlatformSince.execute({ since: dateRange.start });
    return { data: platformStats };
  });
};
