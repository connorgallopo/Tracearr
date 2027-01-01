/**
 * What a rebuild of the statistics leaves in Redis: every cached number that reads them goes, and
 * what library sync and the announcements remember under the same prefix stays.
 *
 * Run with: pnpm --filter @tracearr/server test:integration rebuildCaches
 */

import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { REDIS_KEYS } from '@tracearr/shared';
import { initLibrarySyncQueue, shutdownLibrarySyncQueue } from '../../src/jobs/librarySyncQueue.js';
import {
  processFullAggregateRebuildJob,
  processRebuildTimescaleViewsJob,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import { closeRedis, getRedis } from '../../src/lib/redisShared.js';
import { createCacheService } from '../../src/services/cache.js';
import { addToHold, claimHold } from '../../src/services/library/mediaHold.js';

vi.mock('../../src/db/timescale.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/timescale.js')>()),
  rebuildTimescaleViews: async () => ({ success: true, message: 'Rebuilt' }),
  safeFullRefreshAllAggregates: async () => undefined,
}));

// A live answer of the media server about its files, which no statistic changes
const NOT_A_STATISTIC = 'LIBRARY_DUPLICATE_FILES';

const cachedNumbers = [
  ...Object.entries(REDIS_KEYS).flatMap(([name, key]) =>
    typeof key === 'string' && name.startsWith('LIBRARY_') && name !== NOT_A_STATISTIC
      ? [`${key}:all`]
      : []
  ),
  REDIS_KEYS.LIBRARY_MEDIA_DETAIL('title'),
  REDIS_KEYS.PUBLIC_MEDIA_STATS('title'),
  REDIS_KEYS.PUBLIC_WATCHED_MEDIA('show'),
  `${REDIS_KEYS.DASHBOARD_STATS}:all:UTC`,
  `${REDIS_KEYS.MY_STATS}:member:someone:UTC`,
  `${REDIS_KEYS.REQUESTS_ANALYTICS}:all`,
];

const remembered = [
  REDIS_KEYS.LIBRARY_SYNC_LAST('server', 'library'),
  REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_AT('server', 'library'),
  REDIS_KEYS.LIBRARY_PRECACHE_LAST_FULL('server'),
];

const job = (type: MaintenanceJobData['type']) =>
  ({
    id: randomUUID(),
    token: 'token',
    data: { type, userId: 'owner', options: {} },
    updateProgress: async () => undefined,
    extendLock: async () => 1,
  }) as unknown as Job<MaintenanceJobData>;

beforeAll(() => {
  initLibrarySyncQueue(process.env.REDIS_URL!);
  createCacheService(getRedis());
});

afterAll(async () => {
  await shutdownLibrarySyncQueue();
  await closeRedis();
});

describe('a rebuild of the statistics', () => {
  it.each([
    ['rebuild_timescale_views', processRebuildTimescaleViewsJob],
    ['full_aggregate_rebuild', processFullAggregateRebuildJob],
  ] as const)('%s clears the cached numbers and nothing else', async (type, run) => {
    const redis = getRedis();
    await redis.mset(
      Object.fromEntries([...cachedNumbers, ...remembered].map((key) => [key, '1']))
    );
    const hold = { serverId: randomUUID(), automationId: randomUUID(), showKey: 'show' };
    const held = [{ libraryItemId: 'item', libraryId: 'library', libraryName: 'Shows' }];
    await addToHold(hold, held, Date.now());

    await run(job(type));

    expect(await redis.exists(...cachedNumbers)).toBe(0);
    expect(await redis.exists(...remembered)).toBe(remembered.length);
    expect(await claimHold(hold)).toEqual(held);
  });
});
