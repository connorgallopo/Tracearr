/**
 * Quality Statistics Route
 *
 * GET /quality - Direct play / direct stream / transcode breakdown
 */

import type { FastifyPluginAsync } from 'fastify';
import { playsShareQuerySchema } from '@tracearr/shared';
import { resolveDateRange } from './utils.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import { queryQualityBreakdown } from './queries.js';

export const qualityRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('stats', 'read')] };
  /** GET /quality - Direct play / direct stream / transcode breakdown */
  app.get('/quality', readStats, async (request, reply) => {
    const query = playsShareQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.badRequest('Invalid query parameters');
    }

    const { period, startDate, endDate, serverId, serverIds, includeMusic } = query.data;
    const authUser = request.user;
    const dateRange = resolveDateRange(period, startDate, endDate);

    const resolvedIds = resolveServerIds(authUser, serverId, serverIds);
    const serverFilter = scopedServerFragment(resolvedIds, request.scope);

    return queryQualityBreakdown({
      rangeStart: dateRange.start,
      rangeEnd: period === 'custom' ? dateRange.end : undefined,
      serverFilter,
      includeMusic,
    });
  });
};
