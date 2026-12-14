/**
 * Library added dates before 2015 read as 2015-01-01 in the snapshot backfill
 * and the Library status check, so a stored 1970 item neither starts a
 * backfill at 1970 nor reports history as missing before the floor.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryDateFloor
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import type { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import type { AuthUser } from '@tracearr/shared';
import { createTestServer, createTestLibraryItem } from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import { libraryBackfillSpans } from '../../src/jobs/maintenanceQueue.js';
import { libraryStatusRoute } from '../../src/routes/library/status.js';
import { permissionGuard } from '../../src/lib/scope.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  const owner: AuthUser = { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
  app.decorate('authenticate', async (request: FastifyRequest) => {
    (request as FastifyRequest & { user: AuthUser }).user = owner;
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', createMockRedis() as unknown as Redis);
  await app.register(libraryStatusRoute, { prefix: '/library' });
  return app;
}

async function snapshotAt(serverId: string, snapshotTime: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
    VALUES (${serverId}::uuid, 'lib-floor', ${snapshotTime}::timestamptz, 1, 100)
  `);
  // A full refresh also clears materialized rows left by earlier files on this worker
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, NULL)`
  );
}

describe('library added dates before 2015', () => {
  it('starts the backfill span at the floor day', async () => {
    const server = await createTestServer();
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'lib-floor',
      fileSize: 100,
      createdAt: new Date('1970-01-01T00:00:00Z'),
    });
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'lib-floor',
      fileSize: 100,
      createdAt: new Date('2020-06-01T00:00:00Z'),
    });

    const spans = (await libraryBackfillSpans()).filter((s) => s.server_id === server.id);

    expect(spans).toHaveLength(1);
    expect(spans[0]?.start_date).toBe('2015-01-01');
  });

  it('reports no backfill needed when the aggregate starts at the floor day', async () => {
    const server = await createTestServer();
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'lib-floor',
      fileSize: 100,
      createdAt: new Date('1970-01-01T00:00:00Z'),
    });
    await snapshotAt(server.id, '2015-01-01T12:00:00Z');
    const app = await buildApp();

    const single = await app.inject({
      method: 'GET',
      url: `/library/status?serverId=${server.id}`,
    });
    expect(single.statusCode).toBe(200);
    expect(single.json()).toMatchObject({ needsBackfill: false, earliestItemDate: '2015-01-01' });

    const combined = await app.inject({ method: 'GET', url: '/library/status' });
    expect(combined.statusCode).toBe(200);
    expect(combined.json()).toMatchObject({ needsBackfill: false, earliestItemDate: '2015-01-01' });
  });

  it('keeps the earliest item empty when a server has no sized items', async () => {
    const server = await createTestServer();
    await createTestLibraryItem({ serverId: server.id, libraryId: 'lib-floor' });
    await snapshotAt(server.id, '2020-06-01T12:00:00Z');
    const app = await buildApp();

    const single = await app.inject({
      method: 'GET',
      url: `/library/status?serverId=${server.id}`,
    });
    expect(single.json()).toMatchObject({ needsBackfill: false, earliestItemDate: null });

    const combined = await app.inject({ method: 'GET', url: '/library/status' });
    expect(combined.json()).toMatchObject({ needsBackfill: false, earliestItemDate: null });
  });
});
