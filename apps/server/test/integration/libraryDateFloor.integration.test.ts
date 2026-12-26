/**
 * Library added dates before 2015 read as 2015-01-01 in the snapshot backfill
 * and the Library status check, so a stored 1970 item neither starts a
 * backfill at 1970 nor reports history as missing before the floor.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryDateFloor
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import type { Job } from 'bullmq';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import type { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import type { AuthUser } from '@tracearr/shared';
import { createTestServer, createTestLibraryItem } from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import {
  libraryBackfillSpans,
  processBackfillLibrarySnapshotsJob,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import { libraryStatusRoute } from '../../src/routes/library/status.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { holdTimescaleJobs } from './libraryTrimTestHelpers.js';

// The aggregate refresh after the backfill is not under test and runs in batches with pauses
vi.mock('../../src/db/timescale.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/timescale.js')>()),
  refreshLibraryAggregates: async () => [],
}));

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

holdTimescaleJobs();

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

  it('counts an item dated 1970 from the floor day on in the backfilled snapshots', async () => {
    const server = await createTestServer();
    for (const createdAt of ['1970-01-01T00:00:00Z', '2020-06-01T00:00:00Z']) {
      await createTestLibraryItem({
        serverId: server.id,
        libraryId: 'lib-floor',
        fileSize: 100,
        createdAt: new Date(createdAt),
      });
    }
    const job = {
      id: `backfill-${randomUUID()}`,
      token: 'test-token',
      data: { type: 'backfill_library_snapshots', userId: 'test-owner' },
      updateProgress: async () => undefined,
      extendLock: async () => undefined,
    } as unknown as Job<MaintenanceJobData>;

    // The backfill writes a row per day from 2015 to today; at the real 1-day
    // interval that is thousands of chunks and over a minute to create and clear
    await db.execute(sql`SELECT set_chunk_time_interval('library_snapshots', INTERVAL '365 days')`);
    try {
      const result = await processBackfillLibrarySnapshotsJob(job);

      expect(result.success).toBe(true);
      const counts = await db.execute(sql`
        SELECT snapshot_time::date::text AS day, item_count FROM library_snapshots
        WHERE server_id = ${server.id}::uuid
          AND snapshot_time::date IN ('2015-01-01', '2020-06-01')
        ORDER BY snapshot_time
      `);
      expect(counts.rows).toEqual([
        { day: '2015-01-01', item_count: 1 },
        { day: '2020-06-01', item_count: 2 },
      ]);
    } finally {
      await db.execute(sql`TRUNCATE library_snapshots`);
      await db.execute(sql`SELECT set_chunk_time_interval('library_snapshots', INTERVAL '1 day')`);
    }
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
