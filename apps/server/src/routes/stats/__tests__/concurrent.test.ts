/**
 * Concurrent streams route tests
 *
 * The real query functions run against a mocked db.execute, so the row mapping the released
 * mobile app reads is the one under test; the sweep is spied on for the arguments it receives.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import type { AuthUser } from '@tracearr/shared';
import type { SQL } from 'drizzle-orm';
import { renderSql } from '../../../test/helpers.js';

vi.mock('../../../db/client.js', () => ({ db: { execute: vi.fn() } }));

vi.mock('../queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../queries.js')>();
  return { ...actual, queryConcurrentStreams: vi.fn(actual.queryConcurrentStreams) };
});

import { db } from '../../../db/client.js';
import { queryConcurrentStreams } from '../queries.js';
import { concurrentRoutes } from '../concurrent.js';
import { permissionGuard } from '../../../lib/scope.js';

const mockSweep = vi.mocked(queryConcurrentStreams);

const sweepRow = {
  hour: '2026-06-01 04:00:00+00',
  total: 3,
  direct: 1,
  direct_stream: 1,
  transcode: 1,
  audio_transcode: 0,
};

async function buildTestApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: { user: AuthUser }) => {
    request.user = { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
  });
  app.decorate('requirePermission', permissionGuard(app));
  await app.register(concurrentRoutes, { prefix: '/stats' });
  return app;
}

describe('GET /stats/concurrent', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(db.execute).mockImplementation((async (query: SQL) =>
      renderSql(query).sql.includes('FROM sessions')
        ? { rows: [sweepRow] }
        : { rows: [{ first: true, last: true }] }) as never);
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns data rows with the keys the mobile app reads, and meta beside them', async () => {
    const response = await app.inject({ url: '/stats/concurrent?period=week' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
    expect(body.data).toEqual([
      {
        hour: '2026-06-01 04:00:00+00',
        total: 3,
        direct: 1,
        directStream: 1,
        transcode: 1,
        audioTranscode: 0,
      },
    ]);
    expect(body.meta).toMatchObject({ bucket: '6hours', inProgress: true });
  });

  it.each([
    ['period=day', '1 hour'],
    ['period=week', '6 hours'],
    ['period=month', '1 day'],
    ['period=year', '1 day'],
    ['period=all', '1 week'],
    // 1, 3, 30 and 400 days
    ['period=custom&startDate=2025-01-01T00:00:00Z&endDate=2025-01-02T00:00:00Z', '1 hour'],
    ['period=custom&startDate=2025-01-01T00:00:00Z&endDate=2025-01-04T00:00:00Z', '6 hours'],
    ['period=custom&startDate=2025-01-01T00:00:00Z&endDate=2025-01-31T00:00:00Z', '1 day'],
    ['period=custom&startDate=2025-01-01T00:00:00Z&endDate=2026-02-05T00:00:00Z', '1 day'],
  ])('buckets %s by %s', async (query, interval) => {
    await app.inject({ url: `/stats/concurrent?${query}` });
    expect(mockSweep).toHaveBeenCalledWith(expect.objectContaining({ bucketInterval: interval }));
  });

  it('cuts buckets in the request timezone, UTC when none is sent', async () => {
    await app.inject({ url: '/stats/concurrent?period=week&timezone=America/New_York' });
    await app.inject({ url: '/stats/concurrent?period=week' });
    expect(mockSweep.mock.calls.map(([params]) => params.timezone)).toEqual([
      'America/New_York',
      'UTC',
    ]);
  });

  it('rejects a custom period without dates', async () => {
    const response = await app.inject({ url: '/stats/concurrent?period=custom' });
    expect(response.statusCode).toBe(400);
    expect(mockSweep).not.toHaveBeenCalled();
  });
});
