/**
 * Device Statistics Routes
 *
 * GET /devices/formats - Plays by device type and video format
 * GET /devices/transcoding - Devices by the time their video was transcoded
 * GET /devices/format - The devices behind one device type and format, with what changed
 * GET /devices/hours - Hours played by what was transcoded
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { splitListParam, statsQuerySchema, type PlaybackHoursResponse } from '@tracearr/shared';
import { databaseZone, rangeBucket, resolveDateRange, SERIES_BUCKET_INTERVAL } from './utils.js';
import { seriesMeta } from './queries.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { scopedServerFragment } from '../../lib/scope.js';
import {
  queryDeviceFormats,
  queryFormatDevices,
  queryPlaybackHours,
  queryTranscodingDevices,
  type DeviceStatsParams,
} from '../../services/stats/deviceStats.js';

const formatDevicesSchema = statsQuerySchema.safeExtend({
  platform: z.string().min(1).max(100),
  // Several stored codecs can have one name, and with it one cell
  codec: z.string().transform(splitListParam).pipe(z.string().max(50).array().min(1)),
});

/** The plays a request asks for, or null when its query is not valid. */
async function readDeviceStatsParams(
  request: FastifyRequest,
  now = new Date()
): Promise<DeviceStatsParams | null> {
  const query = statsQuerySchema.safeParse(request.query);
  if (!query.success) return null;
  const { period, startDate, endDate, serverId, serverIds, timezone } = query.data;
  const resolvedIds = resolveServerIds(request.user, serverId, serverIds);
  return {
    dateRange: resolveDateRange(period, startDate, endDate, now),
    serverFilter: scopedServerFragment(
      resolvedIds,
      request.scope,
      's.server_id',
      sql`s.server_user_id`
    ),
    timezone: await databaseZone(timezone ?? 'UTC'),
  };
}

export const devicesRoutes: FastifyPluginAsync = async (app) => {
  const readStats = { preHandler: [app.requirePermission('devices', 'read')] };

  /**
   * GET /devices/formats - One entry per device type and video format, over all selected servers
   */
  app.get('/devices/formats', readStats, async (request, reply) => {
    const params = await readDeviceStatsParams(request);
    if (!params) return reply.badRequest('Invalid query parameters');
    return { data: await queryDeviceFormats(params) };
  });

  /**
   * GET /devices/transcoding - Every device whose video was transcoded, the most time first
   */
  app.get('/devices/transcoding', readStats, async (request, reply) => {
    const params = await readDeviceStatsParams(request);
    if (!params) return reply.badRequest('Invalid query parameters');
    return { data: await queryTranscodingDevices(params) };
  });

  /**
   * GET /devices/format - The devices that transcoded the video of one entry of /devices/formats
   */
  app.get('/devices/format', readStats, async (request, reply) => {
    const cell = formatDevicesSchema.safeParse(request.query);
    const params = await readDeviceStatsParams(request);
    if (!cell.success || !params) return reply.badRequest('Invalid query parameters');
    const { platform, codec } = cell.data;
    return { data: await queryFormatDevices({ ...params, platform, codecs: codec }) };
  });

  /**
   * GET /devices/hours - Watch time by what was transcoded, in buckets sized to the range
   */
  app.get('/devices/hours', readStats, async (request, reply) => {
    const now = new Date();
    const params = await readDeviceStatsParams(request, now);
    if (!params) return reply.badRequest('Invalid query parameters');

    const { dateRange, timezone } = params;
    const bucketInterval = SERIES_BUCKET_INTERVAL[rangeBucket(dateRange)];
    const [data, meta] = await Promise.all([
      queryPlaybackHours(params),
      seriesMeta({ bucketInterval, timezone, dateRange, now }),
    ]);
    const response: PlaybackHoursResponse = { data, meta };
    return response;
  });
};
