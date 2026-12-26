/**
 * Past a share of the library a sync reads all of it again instead of the changes one by one.
 * Jellyfin, Emby and Silo give the number of shows as the size of a TV library, while the changes
 * include its seasons and episodes, so the share is taken of everything stored for it.
 *
 * Run with: pnpm --filter @tracearr/server test:integration librarySyncLimit
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Redis } from 'ioredis';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems } from '../../src/db/schema.js';
import { initLibrarySyncRedis, librarySyncService } from '../../src/services/librarySync.js';
import { createMediaServerClient } from '../../src/services/mediaServer/index.js';
import {
  NOT_NEEDED,
  type IMediaServerClient,
  type MediaLibraryItem,
} from '../../src/services/mediaServer/types.js';
import { fakeJellyfinClient } from '../../src/test/mediaServerFakes.js';

vi.mock('../../src/services/mediaServer/index.js', () => ({ createMediaServerClient: vi.fn() }));

const SHOWS = 200;
const EPISODES = 20;
const OLD = new Date('2025-01-01T00:00:00Z');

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
});

const listOf = (count: number, item: (index: number) => MediaLibraryItem) =>
  Array.from({ length: count }, (_, index) => item(index));

const movie = (index: number): MediaLibraryItem => ({
  ratingKey: `movie-${index}`,
  title: `Movie ${index}`,
  mediaType: 'movie',
  addedAt: OLD,
  fileSize: 1_000_000_000,
});

const show = (index: number): MediaLibraryItem => ({
  ratingKey: `show-${index}`,
  title: `Show ${index}`,
  mediaType: 'show',
  addedAt: OLD,
});

const episode = (index: number): MediaLibraryItem => ({
  ratingKey: `episode-${index}`,
  title: `Episode ${index}`,
  mediaType: 'episode',
  addedAt: OLD,
  fileSize: 1_000_000_000,
  grandparentRatingKey: `show-${index % SHOWS}`,
  grandparentTitle: `Show ${index % SHOWS}`,
  parentIndex: 1,
  itemIndex: Math.floor(index / SHOWS) + 1,
});

const page = (items: MediaLibraryItem[], paging?: { offset?: number; limit?: number }) => {
  const offset = paging?.offset ?? 0;
  const slice = items.slice(offset, offset + (paging?.limit ?? 100));
  return { items: slice, totalCount: items.length, rawCount: slice.length };
};

/** A library that has had its first, full sync and holds what the server listed then */
async function syncedLibrary(type: 'tvshows' | 'movies', top: MediaLibraryItem[]) {
  const server = await createTestServer({ type: 'jellyfin' });
  const leaves = type === 'movies' ? [] : listOf(SHOWS * EPISODES, episode);
  const client = fakeJellyfinClient({
    getLibraries: vi.fn(async () => [
      { id: 'lib', name: 'Library', type: type === 'movies' ? 'movie' : 'show' },
    ]),
    getLibraryItems: vi.fn(async (_id: string, paging) => page(top, paging)),
    getLibraryLeaves: vi.fn(async (_id: string, paging) => page(leaves, paging)),
  });
  vi.mocked(createMediaServerClient).mockReturnValue(client);
  await librarySyncService.syncServer(server.id);
  expect(await db.$count(libraryItems)).toBe(top.length + leaves.length);

  vi.mocked(client.getLibraryItems).mockClear();
  vi.mocked(client.getLibraryLeaves).mockClear();
  return { serverId: server.id, client };
}

/** Whether a sync read any of the library beyond the one item it takes the total from */
const readInFull = (client: IMediaServerClient) =>
  vi.mocked(client.getLibraryItems).mock.calls.some(([, paging]) => paging?.limit !== 1);

const newEpisodes = (count: number) =>
  listOf(count, (index) => ({ ...episode(SHOWS * EPISODES + index), addedAt: new Date() }));

describe('how much may change before a library is read in full', () => {
  it.each([
    ['reads only the changes when 61 episodes join 200 shows with 20 each', 61, false],
    ['reads all of it when more than 30% of what is stored for it changed', 1261, true],
  ])('%s', async (_name, count, full) => {
    const { serverId, client } = await syncedLibrary('tvshows', listOf(SHOWS, show));
    const added = newEpisodes(count);
    vi.mocked(client.getLibraryItemsSince).mockResolvedValue({
      ...page([]),
      feed: NOT_NEEDED,
    });
    vi.mocked(client.getLibraryLeavesSince).mockResolvedValue({
      items: added,
      totalCount: added.length,
    });

    await librarySyncService.syncServer(serverId);

    expect(readInFull(client)).toBe(full);
    if (!full) {
      expect(client.getLibraryLeaves).not.toHaveBeenCalled();
      expect(await db.$count(libraryItems)).toBe(SHOWS * (EPISODES + 1) + count);
    }
  });

  it('reads a movie library in full past 30% of its movies', async () => {
    const { serverId, client } = await syncedLibrary('movies', listOf(100, movie));
    const added = listOf(31, (index) => ({ ...movie(100 + index), addedAt: new Date() }));
    vi.mocked(client.getLibraryItemsSince).mockResolvedValue({
      items: added,
      totalCount: added.length,
      feed: NOT_NEEDED,
    });

    await librarySyncService.syncServer(serverId);

    expect(readInFull(client)).toBe(true);
  });
});
