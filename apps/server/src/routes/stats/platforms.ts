/**
 * Platform Statistics Route
 *
 * GET /platforms - Plays by platform
 */

import type { FastifyPluginAsync } from 'fastify';
import { playsShareQuerySchema } from '@tracearr/shared';
import { resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryPlatforms } from './queries.js';

export const platformsRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /** GET /platforms - Plays by platform */
  app.get('/platforms', readStats, async (request, reply) => {
    const query = playsShareQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, includeMusic } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);

    const data = await queryPlatforms({
      rangeStart: dateRange.start,
      rangeEnd: period === 'custom' ? dateRange.end : undefined,
      serverFilter,
      includeMusic,
    });
    return { data };
  });
};
