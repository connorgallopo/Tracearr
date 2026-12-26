/**
 * Library history older than the raw snapshots, which are kept for 90 days, exists only in
 * library_stats_daily. A refresh works those days out from raw rows that are no longer there, so
 * what the charts show for them has to survive a deleted library, a server added later and a full
 * rebuild of the aggregates.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryHistoryKept
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import type { AuthUser, LibraryStatsResponse } from '@tracearr/shared';
import { createTestLibraryItem, createTestServer } from '@tracearr/test-utils/factories';
import { db, recreatePool } from '../../src/db/client.js';
import { safeFullRefreshAllAggregates } from '../../src/db/timescale.js';
import {
  processBackfillLibrarySnapshotsJob,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { libraryStatsRoute } from '../../src/routes/library/stats.js';
import { createMediaServerClient } from '../../src/services/mediaServer/index.js';
import { initLibrarySyncRedis, librarySyncService } from '../../src/services/librarySync.js';
import type { MediaLibraryItem } from '../../src/services/mediaServer/types.js';
import { fakeJellyfinClient } from '../../src/test/mediaServerFakes.js';
import { holdTimescaleJobs } from './libraryTrimTestHelpers.js';

vi.mock('../../src/services/mediaServer/index.js', () => ({ createMediaServerClient: vi.fn() }));

vi.mock('../../src/db/timescale.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/timescale.js')>();
  const refresh: typeof actual.refreshLibraryAggregates = (from, to, options) =>
    actual.refreshLibraryAggregates(from, to, { ...options, delayBetweenBatches: 0 });
  return { ...actual, refreshLibraryAggregates: refresh };
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const GB = 1_000_000_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const dayOf = (days: number) => daysAgo(days).toISOString().slice(0, 10);

let redis: Redis;

beforeAll(() => {
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
  initLibrarySyncRedis(redis);
});

afterAll(async () => {
  await redis.quit();
});

beforeEach(async () => {
  await redis.flushdb();
  await db.execute(sql`TRUNCATE library_snapshots`);
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, NULL)`
  );
});

/** A library that held one item more each day, seen daily from firstDay to lastDay days ago */
async function observed(serverId: string, libraryId: string, firstDay: number, lastDay = 0) {
  await db.execute(sql`
    INSERT INTO library_snapshots
      (server_id, library_id, snapshot_time, item_count, total_size, movie_count, version_count)
    SELECT ${serverId}::uuid, ${libraryId}, now() - d * interval '1 day',
           1000 - d, (1000 - d) * ${GB}::bigint, 1000 - d, 1000 - d
    FROM generate_series(${lastDay}::int, ${firstDay}::int) d
  `);
}

/** Days in the charts, with raw rows gone as the retention policy drops them */
async function expireRawSnapshots() {
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, now() - interval '1 day')`
  );
  await db.execute(sql`SELECT drop_chunks('library_snapshots', INTERVAL '90 days')`);
}

/** What the charts read, once the hourly policy has refreshed the last week */
async function chart(serverId: string): Promise<Record<string, number>> {
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, now() - interval '7 days', NULL)`
  );
  const result = await db.execute(sql`
    SELECT day::date::text AS day, SUM(total_items)::int AS items
    FROM library_stats_daily WHERE server_id = ${serverId}::uuid GROUP BY day ORDER BY day
  `);
  return Object.fromEntries(
    (result.rows as { day: string; items: number }[]).map((row) => [row.day, row.items])
  );
}

const movie = (ratingKey: string): MediaLibraryItem => ({
  ratingKey,
  title: `Movie ${ratingKey}`,
  mediaType: 'movie',
  addedAt: daysAgo(300),
  updatedAt: daysAgo(300),
  fileSize: GB,
});

/** Syncs a server that lists the given libraries, two movies in each but the empty ones */
async function syncListing(serverId: string, libraryIds: string[], empty: string[] = []) {
  const items = (id: string) => (empty.includes(id) ? [] : [movie(`${id}-1`), movie(`${id}-2`)]);
  vi.mocked(createMediaServerClient).mockReturnValue(
    fakeJellyfinClient({
      getLibraries: vi.fn(async () => libraryIds.map((id) => ({ id, name: id, type: 'movie' }))),
      getLibraryItems: vi.fn(async (id: string) => ({
        items: items(id),
        totalCount: items(id).length,
      })),
      findExistingRatingKeys: vi.fn(async () => new Set<string>()),
    })
  );
  return librarySyncService.syncServer(serverId);
}

async function retentionScheduled(): Promise<boolean | undefined> {
  const result = await db.execute(sql`
    SELECT scheduled FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
  return (result.rows[0] as { scheduled: boolean } | undefined)?.scheduled;
}

/** The raw rows it works from must not expire while it runs, and must again after */
async function backfill(backfillResume?: MaintenanceJobData['backfillResume']) {
  const job = {
    id: `backfill-${randomUUID()}`,
    token: 'test-token',
    data: { type: 'backfill_library_snapshots', userId: 'test-owner', backfillResume },
    updateProgress: async () => expect(await retentionScheduled()).toBe(false),
    extendLock: async () => undefined,
  } as unknown as Job<MaintenanceJobData>;
  expect(await processBackfillLibrarySnapshotsJob(job)).toMatchObject({ success: true, errors: 0 });
  expect(await retentionScheduled()).toBe(true);
}

async function currentStats(serverId: string): Promise<LibraryStatsResponse> {
  const app: FastifyInstance = Fastify({ logger: false });
  await app.register(sensible);
  const owner: AuthUser = { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
  app.decorate('authenticate', async (request: FastifyRequest) => {
    (request as FastifyRequest & { user: AuthUser }).user = owner;
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', redis as never);
  await app.register(libraryStatsRoute, { prefix: '/library' });
  try {
    return (await app.inject({ method: 'GET', url: `/library/stats?serverId=${serverId}` })).json();
  } finally {
    await app.close();
  }
}

holdTimescaleJobs();

describe('library history older than the raw snapshots', () => {
  it('stays as it was seen on every server when one of them loses a library', async () => {
    const other = await createTestServer({ type: 'jellyfin' });
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(other.id, 'films', 200);
    await observed(server.id, 'gone', 200);
    await expireRawSnapshots();
    await syncListing(server.id, ['gone', 'kept']);
    const before = { other: await chart(other.id), server: await chart(server.id) };

    const results = await syncListing(server.id, ['kept']);

    expect(results.find((r) => r.libraryId === 'orphan-cleanup')?.itemsRemoved).toBe(2);
    expect(await chart(other.id)).toEqual(before.other);
    // The deleted library is out of today's count, and its past stays
    const today = dayOf(0);
    expect(await chart(server.id)).toEqual({ ...before.server, [today]: 2 });
    expect(before.server[today]).toBeGreaterThan(2);
  });

  it('keeps the day before a library was deleted where evenings are already the next day in UTC', async () => {
    const server = await createTestServer({ type: 'jellyfin' });
    const midnight = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    const syncAt = async (time: number, libraryIds: string[]) => {
      vi.useFakeTimers({ toFake: ['Date'], now: time });
      try {
        await syncListing(server.id, libraryIds);
      } finally {
        vi.useRealTimers();
      }
    };
    vi.stubEnv('TZ', 'America/New_York');
    try {
      await syncAt(midnight - 18 * HOUR_MS, ['gone', 'kept']);
      await syncAt(midnight + HOUR_MS, ['kept']);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(await chart(server.id)).toEqual({ [dayOf(1)]: 4, [dayOf(0)]: 2 });
  });

  it('leaves a deleted library out of the current totals, and is done with it after one sync', async () => {
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(server.id, 'gone', 5, 1);
    await syncListing(server.id, ['gone', 'kept']);
    await syncListing(server.id, ['kept']);

    const results = await syncListing(server.id, ['kept']);

    expect(results.find((r) => r.libraryId === 'orphan-cleanup')).toBeUndefined();
    expect((await currentStats(server.id)).totalItems).toBe(2);
    // Filling in history clears snapshots without files, the one that ended this library among them
    await redis.flushdb();
    await backfill();
    expect((await currentStats(server.id)).totalItems).toBe(2);
  });

  // The charts carry the last value they have forward, so without a zero it would show for good
  it.each([
    ['is deleted', ['other'], ['other']],
    ['is emptied', ['films', 'other'], ['films', 'other']],
  ])('ends on zero when the only library with files %s', async (_name, libraries, empty) => {
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(server.id, 'films', 5, 1);
    await syncListing(server.id, ['films', 'other'], ['other']);
    const before = await chart(server.id);

    await syncListing(server.id, libraries, empty);

    expect(await chart(server.id)).toEqual({ ...before, [dayOf(0)]: 0 });
    await syncListing(server.id, libraries, empty);
    expect(await chart(server.id)).toEqual({ ...before, [dayOf(0)]: 0 });
  });

  it('stays as it was seen when a server added later gets its history filled in', async () => {
    const other = await createTestServer({ type: 'jellyfin' });
    const deleted = await createTestServer({ type: 'jellyfin' });
    await observed(other.id, 'films', 200);
    await observed(deleted.id, 'films', 200);
    await createTestLibraryItem({
      serverId: other.id,
      libraryId: 'films',
      fileSize: GB,
      createdAt: daysAgo(20),
    });
    await expireRawSnapshots();
    await db.execute(sql`DELETE FROM servers WHERE id = ${deleted.id}`);
    const before = await chart(other.id);
    const added = await createTestServer({ type: 'jellyfin' });
    for (const days of [250, 150]) {
      await createTestLibraryItem({
        serverId: added.id,
        libraryId: 'new',
        fileSize: GB,
        createdAt: daysAgo(days),
      });
    }

    await backfill();

    expect(await chart(other.id)).toEqual(before);
    expect(await chart(added.id)).toMatchObject({ [dayOf(240)]: 1, [dayOf(100)]: 2 });
  });

  it('stays as it was seen when that ran in two parts and raw rows expired in between', async () => {
    const other = await createTestServer({ type: 'jellyfin' });
    const added = await createTestServer({ type: 'jellyfin' });
    await observed(other.id, 'films', 200);
    await expireRawSnapshots();
    const before = await chart(other.id);
    // The first part wrote these, stepped aside for an import, and the retention policy ran
    await observed(added.id, 'new', 200, 100);
    await db.execute(sql`SELECT drop_chunks('library_snapshots', INTERVAL '90 days')`);

    await backfill({
      processed: 1,
      created: 101,
      cleanedUp: 0,
      errors: 0,
      earliest: dayOf(200),
      refreshFrom: dayOf(200),
      startedAt: Date.now(),
    });

    expect(await chart(other.id)).toEqual(before);
  });

  it('does not count a library twice for the days it was seen under the id it had before', async () => {
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(server.id, 'before', 200, 1);
    await expireRawSnapshots();
    const before = await chart(server.id);
    // Added again under a new id, with the dates its items had
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'after',
      fileSize: GB,
      createdAt: daysAgo(250),
    });

    await backfill();

    expect(await chart(server.id)).toMatchObject({ ...before, [dayOf(240)]: 1 });
  });

  it('stays as it was seen from the first day on when the database keeps another time zone', async () => {
    const name = (await db.execute(sql`SELECT current_database() AS name`)).rows[0]?.name;
    const useZone = async (setting: string) => {
      await db.execute(sql.raw(`ALTER DATABASE "${String(name)}" ${setting}`));
      await recreatePool();
    };
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(server.id, 'films', 200);
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'films',
      fileSize: 5000 * GB,
      createdAt: daysAgo(250),
    });
    await expireRawSnapshots();
    const size = async () =>
      (
        await db.execute(sql`
          SELECT total_size_bytes::text AS size FROM library_stats_daily
          WHERE server_id = ${server.id}::uuid AND day = ${dayOf(200)}::timestamptz
        `)
      ).rows;
    const before = await size();
    await useZone(`SET timezone TO 'America/Los_Angeles'`);
    try {
      await backfill();
    } finally {
      await useZone('RESET timezone');
    }

    expect(await size()).toEqual(before);
  });

  it('stays as it was seen through a rebuild of every aggregate, with raw rows expiring meanwhile', async () => {
    const server = await createTestServer({ type: 'jellyfin' });
    await observed(server.id, 'films', 200);
    await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'films',
      fileSize: GB,
      createdAt: daysAgo(250),
    });
    await expireRawSnapshots();
    const before = await chart(server.id);

    let expiring: Promise<unknown> | undefined;
    await safeFullRefreshAllAggregates({
      delayBetweenBatches: 0,
      onProgress: ({ aggregate }) => {
        if (aggregate !== 'daily_content_engagement') return;
        expiring ??= db
          .execute(sql`SELECT drop_chunks('library_snapshots', INTERVAL '85 days')`)
          .then(() => undefined);
      },
    });
    expect(expiring).toBeDefined();
    await expiring;

    expect(await chart(server.id)).toEqual(before);
  });
});
