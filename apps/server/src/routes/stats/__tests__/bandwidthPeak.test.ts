/**
 * Peak combined bitrate route tests
 *
 * The queries are mocked: these assert the staff gate, the parsed query and the response shape.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import type { AuthUser, HoursByBitrate } from '@tracearr/shared';

vi.mock('../../../db/client.js', () => ({ db: { execute: vi.fn() } }));

vi.mock('../queries.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../queries.js')>()),
  queryPeakBitrate: vi.fn(),
  queryHoursByBitrate: vi.fn(),
}));

import { db } from '../../../db/client.js';
import { queryHoursByBitrate, queryPeakBitrate } from '../queries.js';
import { bandwidthRoutes } from '../bandwidth.js';
import { permissionGuard } from '../../../lib/scope.js';

const mockPeak = vi.mocked(queryPeakBitrate);
const mockHours = vi.mocked(queryHoursByBitrate);

const point = {
  date: '2026-06-01 00:00:00',
  peakKbps: 20_000,
  peakAt: '2026-06-01T20:30:00.000Z',
  streams: 2,
};
const hours: HoursByBitrate = {
  stepKbps: 2_000,
  bands: [{ fromKbps: 18_000, seconds: 1800 }],
  streamingSeconds: 1800,
};

async function buildTestApp(authUser: AuthUser): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: { user: AuthUser }) => {
    request.user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));
  await app.register(bandwidthRoutes, { prefix: '/stats' });
  return app;
}

const owner = (): AuthUser => ({
  userId: randomUUID(),
  username: 'owner',
  role: 'owner',
  serverIds: [],
});

describe('GET /stats/bandwidth/peak', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPeak.mockResolvedValue({ combined: [point], byServer: [] });
    mockHours.mockResolvedValue(hours);
    vi.mocked(db.execute).mockResolvedValue({ rows: [{ first: true, last: true }] } as never);
  });

  afterEach(async () => {
    await app.close();
  });

  it('is behind bandwidth:read', async () => {
    app = await buildTestApp({
      userId: randomUUID(),
      username: 'member',
      role: 'member',
      serverIds: [],
    });
    const response = await app.inject({ url: '/stats/bandwidth/peak' });
    expect(response.statusCode).toBe(404);
    expect(mockPeak).not.toHaveBeenCalled();
  });

  it('rejects an unknown streams value', async () => {
    app = await buildTestApp(owner());
    const response = await app.inject({ url: '/stats/bandwidth/peak?streams=bogus' });
    expect(response.statusCode).toBe(400);
  });

  it('counts remote streams unless asked for all', async () => {
    app = await buildTestApp(owner());
    await app.inject({ url: '/stats/bandwidth/peak' });
    await app.inject({ url: '/stats/bandwidth/peak?streams=all' });
    expect(mockPeak.mock.calls.map(([params]) => params.remoteOnly)).toEqual([true, false]);
    expect(mockHours.mock.calls.map(([params]) => params.remoteOnly)).toEqual([true, false]);
  });

  it('returns both series, the hours at each bitrate and the meta block', async () => {
    app = await buildTestApp(owner());
    const response = await app.inject({
      url: '/stats/bandwidth/peak?period=day&timezone=America/New_York',
    });

    expect(response.statusCode).toBe(200);
    const { data } = response.json();
    expect(data).toEqual({
      combined: [point],
      byServer: [],
      hoursByBitrate: hours,
      meta: {
        bucket: 'hour',
        rangeStart: expect.any(String),
        rangeEnd: expect.any(String),
        partial: { first: true, last: true },
        inProgress: true,
      },
    });
    expect(mockPeak).toHaveBeenCalledWith(
      expect.objectContaining({ bucketInterval: '1 hour', timezone: 'America/New_York' })
    );
  });
});
