/**
 * Plex incremental syncs on real Postgres and Redis: the sync counts each level of a library,
 * downloads only what changed, and settles a difference in the counts by looking up the items
 * behind it. The library is paged in full only when too much of it changed.
 *
 * Run with: pnpm --filter @tracearr/server test:integration librarySyncPlexCounts
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { REDIS_KEYS } from '@tracearr/shared';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems } from '../../src/db/schema.js';
import { createMediaServerClient } from '../../src/services/mediaServer/index.js';
import {
  FullSyncRequiredError,
  NOT_NEEDED,
  cursorDate,
  type IMediaServerClient,
  type LibraryLevel,
  type MediaLibraryItem,
  type SyncCursor,
} from '../../src/services/mediaServer/types.js';
import { initLibrarySyncRedis, librarySyncService } from '../../src/services/librarySync.js';
import { fakePlexClient } from '../../src/test/mediaServerFakes.js';

vi.mock('../../src/services/mediaServer/index.js', () => ({
  createMediaServerClient: vi.fn(),
}));

vi.mock('../../src/services/automations/events/producers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/automations/events/producers.js')>()),
  mediaListeners: vi.fn().mockResolvedValue({ added: false, upgraded: false }),
}));

const LIBRARY = { id: 'tv', name: 'TV Shows', type: 'show' };
const LONG_AGO = new Date('2026-01-01T00:00:00Z');
const PLACEHOLDER_FILE = '/tv/Nocturne (2026)/Season 00/S00E00.Trailer.mp4';

type Holdings = Record<LibraryLevel, MediaLibraryItem[]>;

let redis: Redis;

beforeAll(() => {
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
  initLibrarySyncRedis(redis);
});

afterAll(async () => {
  await redis.quit();
});

function item(
  ratingKey: string,
  mediaType: MediaLibraryItem['mediaType'],
  overrides: Partial<MediaLibraryItem> = {}
): MediaLibraryItem {
  return {
    ratingKey,
    title: ratingKey,
    mediaType,
    addedAt: LONG_AGO,
    updatedAt: LONG_AGO,
    ...overrides,
  };
}

function episode(show: string, number: number, overrides: Partial<MediaLibraryItem> = {}) {
  return item(`${show}-e${number}`, 'episode', {
    grandparentRatingKey: show,
    parentRatingKey: `${show}-s1`,
    parentIndex: 1,
    itemIndex: number,
    fileSize: 1_000_000_000,
    ...overrides,
  });
}

/** A show with one season of the given number of episodes */
function show(key: string, episodes: number): Holdings {
  return {
    items: [item(key, 'show')],
    containers: [item(`${key}-s1`, 'season', { parentRatingKey: key, itemIndex: 1 })],
    leaves: Array.from({ length: episodes }, (_, i) => episode(key, i + 1)),
  };
}

function holding(...shows: Holdings[]): Holdings {
  return {
    items: shows.flatMap((s) => s.items),
    containers: shows.flatMap((s) => s.containers),
    leaves: shows.flatMap((s) => s.leaves),
  };
}

/**
 * A Plex whose library is whatever holds contains at the time of each request. It neither lists
 * nor counts the unlisted keys, and still answers for them by id.
 */
function plexHolding(holds: Holdings, unlisted: Set<string>): IMediaServerClient {
  const listed = (level: LibraryLevel) =>
    holds[level].filter((held) => !unlisted.has(held.ratingKey));
  const page = (level: LibraryLevel) =>
    vi.fn(async (_id: string, paging?: { offset?: number; limit?: number }) => {
      const offset = paging?.offset ?? 0;
      return {
        items: listed(level).slice(offset, offset + (paging?.limit ?? 100)),
        totalCount: listed(level).length,
      };
    });
  const changed = (level: LibraryLevel, since: SyncCursor) =>
    listed(level).filter((held) => held.updatedAt && held.updatedAt >= cursorDate(since));
  const changedPage = (level: LibraryLevel) =>
    vi.fn(async (_id: string, since: SyncCursor) => {
      const items = changed(level, since);
      return { items, totalCount: items.length };
    });
  const everything = () => [...holds.items, ...holds.containers, ...holds.leaves];
  return fakePlexClient({
    getLibraries: vi.fn(async () => [LIBRARY]),
    getLibraryItems: page('items'),
    getLibrarySeasons: page('containers'),
    getLibraryLeaves: page('leaves'),
    getLibraryItemsSince: vi.fn(async (_id: string, since: SyncCursor) => {
      const items = changed('items', since);
      return { items, totalCount: items.length, feed: NOT_NEEDED };
    }),
    getLibrarySeasonsSince: changedPage('containers'),
    getLibraryLeavesSince: changedPage('leaves'),
    countLibrary: vi.fn(async (_library: unknown, since?: SyncCursor) => {
      const count = (level: LibraryLevel) =>
        since ? changed(level, since).length : listed(level).length;
      return { items: count('items'), containers: count('containers'), leaves: count('leaves') };
    }),
    listRatingKeys: vi.fn(
      async (_library: unknown, level: LibraryLevel) =>
        new Set(listed(level).map((held) => held.ratingKey))
    ),
    getItemsByRatingKey: vi.fn(async (ratingKeys: string[]) =>
      everything().filter((held) => ratingKeys.includes(held.ratingKey))
    ),
    findExistingRatingKeys: vi.fn(async (ratingKeys: string[]) => {
      const held = new Set(everything().map((one) => one.ratingKey));
      return new Set(ratingKeys.filter((key) => held.has(key)));
    }),
  });
}

async function activeKeys(serverId: string): Promise<string[]> {
  const rows = await db
    .select({ ratingKey: libraryItems.ratingKey })
    .from(libraryItems)
    .where(and(eq(libraryItems.serverId, serverId), isNull(libraryItems.removedAt)));
  return rows.map((row) => row.ratingKey).sort();
}

const timeout = () => new DOMException('plex request timed out after 30s', 'TimeoutError');

const keysOf = (holds: Holdings) =>
  [...holds.items, ...holds.containers, ...holds.leaves].map((held) => held.ratingKey).sort();

describe('Plex library sync by counts', () => {
  let serverId: string;
  let holds: Holdings;
  let unlisted: Set<string>;
  let client: IMediaServerClient;

  /** Runs a sync and says which listings it paged */
  async function sync() {
    vi.clearAllMocks();
    const results = await librarySyncService.syncServer(serverId);
    const paged = {
      full: vi.mocked(client.getLibraryItems).mock.calls.length,
      keys: vi.mocked(client.listRatingKeys).mock.calls.map(([, level]) => level),
    };
    return { result: results[0], paged };
  }

  /** As if the last sync, and the last listing of keys, were a while ago */
  async function letTimePass() {
    await redis.del(REDIS_KEYS.LIBRARY_SYNC_KEYS_LISTED(serverId, LIBRARY.id));
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    await redis.set(REDIS_KEYS.LIBRARY_SYNC_LAST(serverId, LIBRARY.id), hourAgo);
    await redis.set(REDIS_KEYS.LIBRARY_SYNC_FINISHED_AT(serverId, LIBRARY.id), hourAgo);
  }

  /** The cursor moves with every sync, so what a test adds has to be newer */
  const justNow = () => new Date();

  beforeEach(async () => {
    serverId = (await createTestServer({ type: 'plex' })).id;
    holds = holding(show('dark', 8), show('severance', 9), show('andor', 12));
    unlisted = new Set();
    client = plexHolding(holds, unlisted);
    vi.mocked(createMediaServerClient).mockReturnValue(client);
    await librarySyncService.syncServer(serverId);
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it('downloads nothing from an unchanged library', async () => {
    const { paged } = await sync();

    expect(paged).toEqual({ full: 0, keys: [] });
    expect(client.getLibraryItemsSince).not.toHaveBeenCalled();
    expect(client.getLibrarySeasonsSince).not.toHaveBeenCalled();
    expect(client.getLibraryLeavesSince).not.toHaveBeenCalled();
  });

  it('downloads only the level that changed', async () => {
    holds.leaves.push(episode('dark', 9, { updatedAt: justNow() }));

    const { paged } = await sync();

    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
    expect(paged).toEqual({ full: 0, keys: [] });
    expect(client.getLibraryItemsSince).not.toHaveBeenCalled();
    expect(client.getLibrarySeasonsSince).not.toHaveBeenCalled();
  });

  it('removes a deleted episode after listing the episode keys alone', async () => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');

    const { result, paged } = await sync();

    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
    expect(result?.itemsRemoved).toBe(1);
    expect(paged).toEqual({ full: 0, keys: ['leaves'] });
  });

  it('removes a deleted show with its season and episodes, without a full scan', async () => {
    Object.assign(holds, holding(show('dark', 8), show('andor', 12)));

    const { paged } = await sync();

    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
    expect(paged).toEqual({ full: 0, keys: ['items', 'containers', 'leaves'] });
  });

  it('notices an episode swapped for one Plex does not report as changed', async () => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');
    holds.leaves.push(episode('andor', 13));
    // The count on the server is where it was, so the swap shows only once either side moves
    await db
      .update(libraryItems)
      .set({ removedAt: new Date(), removedSource: 'event' })
      .where(and(eq(libraryItems.serverId, serverId), eq(libraryItems.ratingKey, 'andor-e12')));

    await letTimePass();

    const { paged } = await sync();

    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
    expect(paged.full).toBe(0);
    expect(client.getItemsByRatingKey).toHaveBeenCalledWith(['andor-e13']);
  });

  it('lists nothing after an event already removed the deleted episode, and reports the change', async () => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');
    await librarySyncService.tombstoneItemsByRatingKey(serverId, ['andor-e12']);

    const { result, paged } = await sync();

    expect(paged).toEqual({ full: 0, keys: [] });
    expect(result?.rowCountChanged).toBe(true);
    expect((await sync()).result?.rowCountChanged).toBe(false);
  });

  it('restores an item an event removed by mistake', async () => {
    await librarySyncService.tombstoneItemsByRatingKey(serverId, ['dark-e1']);
    await letTimePass();

    const { paged } = await sync();

    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
    expect(paged).toEqual({ full: 0, keys: ['leaves'] });
  });

  it('leaves a coming-soon placeholder out and does not look for it again', async () => {
    const trailer = episode('nocturne', 0, { filePath: PLACEHOLDER_FILE });
    const nocturne = { ...show('nocturne', 0), leaves: [trailer] };
    const stored = keysOf(holds);
    Object.assign(holds, holding(holds, nocturne));

    await sync();
    expect(await activeKeys(serverId)).toEqual(stored);

    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
  });

  it('does not report a placeholder it looked up as added', async () => {
    const trailer = episode('dark', 0, { filePath: PLACEHOLDER_FILE });
    holds.leaves.push(trailer);
    await sync();
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');
    await letTimePass();

    const { result } = await sync();

    expect(client.getItemsByRatingKey).toHaveBeenCalledWith([trailer.ratingKey]);
    expect(result).toMatchObject({ itemsProcessed: 0, itemsAdded: 0, itemsRemoved: 1 });
  });

  it('keeps out a show that holds only a placeholder when another show is missing', async () => {
    const trailer = episode('nocturne', 0, { filePath: PLACEHOLDER_FILE });
    Object.assign(holds, holding(holds, { ...show('nocturne', 0), leaves: [trailer] }));
    await sync();

    const silo = show('silo', 2);
    const expected = [...(await activeKeys(serverId)), ...keysOf(silo)].sort();
    Object.assign(holds, holding(holds, silo));
    await letTimePass();
    await sync();

    expect(await activeKeys(serverId)).toEqual(expected);
  });

  it('keeps an item the key listing left out but the server still has, and asks once', async () => {
    const before = await activeKeys(serverId);
    unlisted.add('dark-e1');

    expect((await sync()).paged).toEqual({ full: 0, keys: ['leaves'] });
    expect(await activeKeys(serverId)).toEqual(before);
    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
  });

  it('pages the whole library when too much of it changed, without downloading the changes first', async () => {
    for (const held of holds.leaves) held.updatedAt = justNow();

    const { paged } = await sync();

    expect(paged.full).toBeGreaterThan(0);
    expect(client.getLibraryLeavesSince).not.toHaveBeenCalled();
  });

  it('judges how much changed against every level, not the shows alone', async () => {
    for (const held of holds.leaves.slice(0, 5)) held.updatedAt = justNow();

    const { paged } = await sync();

    expect(paged.full).toBe(0);
    expect(client.getLibraryLeavesSince).toHaveBeenCalledTimes(1);
  });

  it('asks again from the same point after an episode listing fails', async () => {
    const cursorKey = REDIS_KEYS.LIBRARY_SYNC_LAST(serverId, LIBRARY.id);
    const cursor = await redis.get(cursorKey);
    holds.leaves.push(episode('dark', 9, { updatedAt: justNow() }));
    vi.mocked(client.getLibraryLeavesSince).mockRejectedValueOnce(new Error('unexpected answer'));

    await sync();
    expect(await activeKeys(serverId)).not.toContain('dark-e9');
    expect(await redis.get(cursorKey)).toBe(cursor);

    await sync();
    expect(await activeKeys(serverId)).toContain('dark-e9');
  });

  it('stops at an episode listing that times out, and picks up from the same point', async () => {
    const cursorKey = REDIS_KEYS.LIBRARY_SYNC_LAST(serverId, LIBRARY.id);
    const cursor = await redis.get(cursorKey);
    const updatedAt = justNow();
    holds.leaves.push(episode('dark', 9, { updatedAt }));
    holds.containers.push(item('dark-s2', 'season', { parentRatingKey: 'dark', updatedAt }));
    vi.mocked(client.getLibraryLeavesSince).mockRejectedValueOnce(timeout());

    await expect(sync()).rejects.toThrow('timed out');
    expect(client.getLibrarySeasonsSince).not.toHaveBeenCalled();
    expect(client.getLibraryItems).not.toHaveBeenCalled();
    expect(await redis.get(cursorKey)).toBe(cursor);

    await sync();
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it('leaves items that arrive while it runs to the next sync instead of listing keys', async () => {
    const countAll = vi.mocked(client.countLibrary).getMockImplementation();
    const arrive = (number: number) =>
      holds.leaves.push(episode('dark', number, { updatedAt: justNow() }));
    // One lands between the total and the changes, the next once the changes are listed
    vi.mocked(client.countLibrary).mockImplementation(async (library, since) => {
      if (since && holds.leaves.length === 29) arrive(9);
      return (await countAll?.(library, since)) ?? NOT_NEEDED;
    });
    vi.mocked(client.getLibraryLeavesSince).mockImplementationOnce(async () => {
      const items = holds.leaves.filter((held) => held.ratingKey === 'dark-e9');
      arrive(10);
      return { items, totalCount: items.length };
    });

    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it('scans in full when more episodes changed than the server can list as changes', async () => {
    holds.leaves.push(episode('dark', 9, { updatedAt: justNow() }));
    vi.mocked(client.getLibraryLeavesSince).mockRejectedValue(
      new FullSyncRequiredError('More than 50000 items changed')
    );

    expect((await sync()).paged.full).toBeGreaterThan(0);
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it.each([
    ['too high', 40],
    ['too low', 3],
  ])(
    'starts a quiet day from the stored rows when the last snapshot was %s',
    async (_name, count) => {
      await db.execute(sql`DELETE FROM library_snapshots WHERE server_id = ${serverId}`);
      await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size, episode_count)
      VALUES (${serverId}, ${LIBRARY.id}, now() - interval '1 day', ${count}, 1000000000, ${count})
    `);

      const { result } = await sync();

      const today = await db.execute(sql`
      SELECT id, episode_count, show_count FROM library_snapshots
      WHERE server_id = ${serverId} AND snapshot_time > now() - interval '1 hour'
    `);
      expect(today.rows).toEqual([{ id: result?.snapshotId, episode_count: 29, show_count: 3 }]);
    }
  );

  it("brings the day's snapshot down when an episode is deleted", async () => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');

    await librarySyncService.syncServer(serverId, undefined, 'manual');

    const today = await db.execute(sql`
      SELECT episode_count FROM library_snapshots WHERE server_id = ${serverId}
    `);
    expect(today.rows).toEqual([{ episode_count: 28 }]);
  });

  it('comes back to a removal that a full scan could not confirm', async () => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');
    vi.mocked(client.findExistingRatingKeys).mockRejectedValueOnce(timeout());
    await librarySyncService.syncServer(serverId, undefined, 'manual');
    expect(await activeKeys(serverId)).toContain('andor-e12');

    await letTimePass();
    expect((await sync()).paged).toEqual({ full: 0, keys: ['leaves'] });
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it('stores nothing it looked up when a level cannot be read, and tries again later', async () => {
    const trailer = episode('nocturne', 0, { filePath: PLACEHOLDER_FILE });
    const before = await activeKeys(serverId);
    Object.assign(holds, holding(holds, { ...show('nocturne', 0), leaves: [trailer] }));
    await sync();
    const silo = show('silo', 2);
    Object.assign(holds, holding(holds, silo));
    const listKeys = vi.mocked(client.listRatingKeys).getMockImplementation();
    vi.mocked(client.listRatingKeys).mockImplementation(async (library, level) => {
      if (level === 'leaves') throw timeout();
      return (await listKeys?.(library, level)) ?? NOT_NEEDED;
    });
    await letTimePass();

    await sync();
    expect(await activeKeys(serverId)).toEqual(before);

    if (listKeys) vi.mocked(client.listRatingKeys).mockImplementation(listKeys);
    await letTimePass();
    await sync();
    expect(await activeKeys(serverId)).toEqual([...before, ...keysOf(silo)].sort());
  });

  it.each([
    ['times out', () => timeout()],
    ['answers with an error', () => new Error('plex request failed: 500')],
  ])('keeps syncing changes, with no full scan, while a lookup by id %s', async (_name, error) => {
    holds.leaves = holds.leaves.filter((held) => held.ratingKey !== 'andor-e12');
    vi.mocked(client.findExistingRatingKeys).mockRejectedValue(error());

    expect((await sync()).paged).toEqual({ full: 0, keys: ['leaves'] });

    holds.leaves.push(episode('dark', 9, { updatedAt: justNow() }));
    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
    expect(await activeKeys(serverId)).toEqual([...keysOf(holds), 'andor-e12'].sort());
  });

  it('lists keys once in a burst of syncs, however often the counts differ', async () => {
    holds.leaves.push(episode('dark', 9));
    expect((await sync()).paged.keys).toEqual(['leaves']);

    holds.leaves.push(episode('dark', 10));
    expect((await sync()).paged.keys).toEqual([]);

    await letTimePass();
    expect((await sync()).paged.keys).toEqual(['leaves']);
    expect(await activeKeys(serverId)).toEqual(keysOf(holds));
  });

  it('does not count our rows again for a library with nothing new', async () => {
    const countRows = vi.spyOn(
      librarySyncService as unknown as { countStoredItems: () => Promise<unknown> },
      'countStoredItems'
    );

    await sync();
    expect(countRows).not.toHaveBeenCalled();

    await letTimePass();
    await sync();
    expect(countRows).toHaveBeenCalledTimes(1);
  });

  it('lists a level once when the server counts an item twice', async () => {
    const countAll = vi.mocked(client.countLibrary).getMockImplementation();
    vi.mocked(client.countLibrary).mockImplementation(async (library, since) => {
      const counts = await countAll?.(library, since);
      if (!counts || counts === NOT_NEEDED) throw new Error('the fake counts');
      return since ? counts : { ...counts, leaves: counts.leaves + 1 };
    });

    expect((await sync()).paged).toEqual({ full: 0, keys: ['leaves'] });
    expect((await sync()).paged).toEqual({ full: 0, keys: [] });
  });
});
