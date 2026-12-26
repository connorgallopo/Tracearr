/**
 * Silo's library sync on real Postgres and Redis, with Silo's own answers: a sync that finds the
 * title counts unchanged reads what was added and nothing else, and every listing of the whole
 * catalog is one a full scan needs.
 *
 * Run with: pnpm --filter @tracearr/server test:integration librarySyncSilo
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { REDIS_KEYS } from '@tracearr/shared';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems } from '../../src/db/schema.js';
import { initLibrarySyncRedis, librarySyncService } from '../../src/services/librarySync.js';
import silo from '../../src/test/mediaServerResponses/silo.json' with { type: 'json' };

const MOVIES = '1';
const TV = '2';
const OLD = '2026-11-01T00:00:00.000Z';

interface Entry {
  content_id: string;
  type: string;
  title: string;
  library_ids: string[];
  added_at: string;
  versions: object[];
  series_id?: string;
  series_title?: string;
  season_number?: number;
  episode_number?: number;
}

const title = (type: 'movie' | 'series', index: number): Entry => ({
  content_id: `${type}-${index}`,
  type,
  title: `${type} ${index}`,
  library_ids: [type === 'movie' ? MOVIES : TV],
  added_at: OLD,
  versions: [],
});

const episode = (series: number, season: number, number: number, addedAt = OLD): Entry => ({
  content_id: `episode-${series}-${season}-${number}`,
  type: 'episode',
  title: `Episode ${number}`,
  library_ids: [TV],
  added_at: addedAt,
  versions: [],
  series_id: `series-${series}`,
  series_title: `series ${series}`,
  season_number: season,
  episode_number: number,
});

const range = (count: number) => Array.from({ length: count }, (_, index) => index);

/** What Silo holds and how it answers, changed by each test */
let catalog: Entry[];
let libraries: { id: string; name: string; type: string }[];
let countsAnswer: (titles: Record<string, number>) => Response;
let requests: URL[];
let beforeAnswer: (url: URL) => void;

const titleCounts = (titles: Record<string, number>) =>
  Response.json({
    libraries: Object.entries(titles).map(([library_id, count]) => ({ library_id, titles: count })),
  });

function answer(url: URL): Response {
  const query = url.searchParams;
  switch (url.pathname.replace('/api/v2', '')) {
    case '/system/info':
      return Response.json(silo.systemInfo);
    case '/admin/sessions':
      return Response.json({ items: [] });
    case '/user/libraries':
      return Response.json({ items: libraries });
    case '/admin/insights/library': {
      const titles: Record<string, number> = {};
      for (const { type, library_ids: ids } of catalog) {
        for (const id of type === 'episode' ? [] : ids) titles[id] = (titles[id] ?? 0) + 1;
      }
      return countsAnswer(titles);
    }
    case '/admin/catalog/items': {
      const enabled = new Set(libraries.map((library) => library.id));
      const [library, type, after] = ['library_id', 'type', 'added_after'].map((key) =>
        query.get(key)
      );
      const ids = query.getAll('content_ids');
      const items = catalog
        .map((entry) => ({
          ...entry,
          library_ids: entry.library_ids.filter((id) => enabled.has(id)),
        }))
        .filter(
          (entry) =>
            entry.library_ids.length > 0 &&
            (!library || entry.library_ids.includes(library)) &&
            (!type || entry.type === type) &&
            (!after || entry.added_at >= after) &&
            (ids.length === 0 || ids.includes(entry.content_id))
        );
      return Response.json({ items: items.slice(0, Number(query.get('limit') ?? 200)) });
    }
    default:
      return new Response(null, { status: 404 });
  }
}

let redis: Redis;
let serverId: string;

beforeAll(() => {
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
  initLibrarySyncRedis(redis);
});

afterAll(async () => {
  await redis.quit();
});

/** Listings of a library that name no type, date or id, so read all of it */
const walked = () =>
  requests
    .filter(({ pathname, searchParams: query }) => {
      const narrowed = ['type', 'added_after', 'content_ids'].some((key) => query.has(key));
      return pathname.endsWith('/catalog/items') && !narrowed && query.get('limit') !== '1';
    })
    .map(({ searchParams }) => searchParams.get('library_id'));

const storedRows = () =>
  db
    .select({
      key: libraryItems.ratingKey,
      addedAt: libraryItems.createdAt,
      updatedAt: libraryItems.updatedAt,
    })
    .from(libraryItems)
    .where(and(eq(libraryItems.serverId, serverId), isNull(libraryItems.removedAt)))
    .orderBy(asc(libraryItems.ratingKey));

const storedKeys = async () => (await storedRows()).map((row) => row.key);

const seasonDates = async () =>
  Object.fromEntries(
    (await storedRows())
      .filter((row) => row.key.includes('/season/'))
      .map((row) => [row.key, row.addedAt.toISOString()])
  );

const fullScanAt = (library: string) =>
  redis.get(REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_DONE(serverId, library));

/** The checks of stored rows against the count wait ten minutes from the last sync */
async function letCountChecksRun() {
  const earlier = new Date(Date.now() - 11 * 60_000).toISOString();
  for (const library of [MOVIES, TV]) {
    await redis.set(REDIS_KEYS.LIBRARY_SYNC_FINISHED_AT(serverId, library), earlier);
  }
}

async function sync() {
  requests = [];
  return librarySyncService.syncServer(serverId);
}

/** 60 movies, and 10 series of one season with two episodes, all read by a first sync */
beforeEach(async () => {
  await redis.flushdb();
  catalog = [
    ...range(60).map((index) => title('movie', index)),
    ...range(10).flatMap((index) => [
      title('series', index),
      episode(index, 1, 1),
      episode(index, 1, 2),
    ]),
  ];
  libraries = [
    { id: MOVIES, name: 'Movies', type: 'movies' },
    { id: TV, name: 'TV', type: 'series' },
  ];
  countsAnswer = titleCounts;
  beforeAnswer = () => {};
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);
    beforeAnswer(url);
    return answer(url);
  });
  const server = await createTestServer({ type: 'silo' });
  serverId = server.id;
  await sync();
  expect(await storedKeys()).toHaveLength(100);
  await letCountChecksRun();
});

describe('Silo library sync', () => {
  it('walks each library once on the first sync, without counting it first', () => {
    // The first sync ran in beforeEach
    expect(walked()).toEqual([MOVIES, TV]);
    expect(requests.some((url) => url.pathname.includes('insights'))).toBe(false);
  });

  it('reads only the counts and what was added since when nothing changed', async () => {
    const before = await storedRows();

    await sync();

    expect(walked()).toEqual([]);
    // The build, the sessions, the libraries, and a count and what was added for each library
    expect(requests).toHaveLength(7);
    expect(await storedRows()).toEqual(before);
  });

  it('reads a library in full when a title is gone, once, and removes the title', async () => {
    catalog = catalog.filter(
      ({ content_id: id, series_id }) => ![id, series_id].includes('series-3')
    );

    await sync();

    expect(walked()).toEqual([TV]);
    const stored = await storedKeys();
    expect(stored).toHaveLength(96);
    expect(stored.filter((key) => key.includes('-3') && !key.startsWith('movie'))).toEqual([]);
  });

  it.each([
    ['fewer', -1],
    ['far fewer', -9],
    ['more', 40],
  ])('starts no full scan for a count of %s titles than Silo lists', async (_name, by) => {
    countsAnswer = (titles) => titleCounts({ ...titles, [TV]: (titles[TV] ?? 0) + by });
    const scannedAt = await fullScanAt(TV);

    await sync();

    expect(await fullScanAt(TV)).toBe(scannedAt);
    expect(await storedKeys()).toHaveLength(100);
    expect(await redis.get(REDIS_KEYS.LIBRARY_SYNC_COUNT(serverId, TV))).toBe('10');
  });

  it('notices a series gone after one was added while another library was synced', async () => {
    const now = new Date().toISOString();
    const added = [{ ...title('series', 90), added_at: now }, episode(90, 1, 1, now)];
    beforeAnswer = (url) => {
      if (url.searchParams.get('library_id') !== MOVIES || catalog.includes(added[0]!)) return;
      catalog.push(...added);
    };
    await sync();
    expect(await storedKeys()).toContain('series-90');

    beforeAnswer = () => {};
    catalog = catalog.filter(
      ({ content_id: id, series_id }) => ![id, series_id].includes('series-3')
    );
    await sync();

    expect(await storedKeys()).not.toContain('series-3');
  });

  it('notices a title gone although the count reads higher than the last one', async () => {
    countsAnswer = (titles) => titleCounts({ ...titles, [MOVIES]: (titles[MOVIES] ?? 0) + 5 });
    catalog = catalog.filter((entry) => entry.content_id !== 'movie-7');

    await sync();

    expect(walked()).toEqual([MOVIES]);
    expect(await storedKeys()).not.toContain('movie-7');
  });

  it.each([
    ['scans nothing', false],
    ['still notices a title gone', true],
  ])('%s in the sync after a count that was too high', async (_name, gone) => {
    // The last sync ended just now, so the stored rows are not checked against the count
    await sync();
    countsAnswer = (titles) => titleCounts({ ...titles, [MOVIES]: (titles[MOVIES] ?? 0) + 40 });
    await sync();
    expect(walked()).toEqual([]);

    countsAnswer = titleCounts;
    if (gone) catalog = catalog.filter((entry) => entry.content_id !== 'movie-7');
    await sync();

    expect(walked()).toEqual(gone ? [MOVIES] : []);
    expect((await storedKeys()).includes('movie-7')).toBe(!gone);
  });

  it.each([
    ['fails', () => new Response(null, { status: 500 })],
    [
      'is refused, as for a key without the scope or an older build',
      () => new Response(null, { status: 403 }),
    ],
    ['has another shape', () => Response.json({ libraries: {} })],
  ])('removes nothing when the count %s, and still notices a title gone', async (_name, bad) => {
    countsAnswer = bad;

    await sync();
    expect(walked()).toEqual([]);
    expect(await storedKeys()).toHaveLength(100);

    catalog = catalog.filter((entry) => entry.content_id !== 'movie-7');
    await sync();
    expect(walked()).toEqual([MOVIES]);
    expect(await storedKeys()).not.toContain('movie-7');
  });

  it('empties a library that lost its last title', async () => {
    catalog = catalog.filter((entry) => entry.type !== 'movie');

    await sync();

    expect((await storedKeys()).filter((key) => key.startsWith('movie'))).toEqual([]);
  });

  it('keeps the date of a season that gets a new episode, and moves it back for an older one', async () => {
    const now = new Date().toISOString();
    catalog.push(episode(0, 1, 3, now), episode(1, 2, 1, now));
    await sync();

    expect(walked()).toEqual([]);
    expect(await seasonDates()).toMatchObject({
      'series-0/season/1': OLD,
      'series-1/season/1': OLD,
      'series-1/season/2': now,
    });

    const earlier = new Date(Date.parse(now) - 1000).toISOString();
    catalog.push(episode(1, 2, 2, earlier));
    await sync();

    expect(walked()).toEqual([]);
    expect(await seasonDates()).toMatchObject({ 'series-1/season/2': earlier });
  });

  it('brings back a removed season with the date of its new episode', async () => {
    catalog = catalog.filter((entry) => entry.series_id !== 'series-0');
    await librarySyncService.syncServer(serverId, undefined, 'manual');
    expect(await storedKeys()).not.toContain('series-0/season/1');

    const now = new Date().toISOString();
    catalog.push(episode(0, 1, 5, now));
    await sync();

    expect(await seasonDates()).toMatchObject({ 'series-0/season/1': now });
  });

  it('does not count known seasons toward the limit on changes', async () => {
    // 40 rows are stored, so 12 changes are allowed: ten episodes, not the ten seasons they are in
    const now = new Date().toISOString();
    catalog.push(...range(10).map((index) => episode(index, 1, 3, now)));

    await sync();

    expect(walked()).toEqual([]);
    expect(await storedKeys()).toHaveLength(110);
  });

  it('drops a library once Silo no longer lists it, and reads it back when it is enabled again', async () => {
    const [movies] = libraries;
    const all = libraries;
    libraries = movies ? [movies] : [];

    // Silo still counts the titles of a disabled library
    await sync();
    expect(walked()).toEqual([]);
    expect(await storedKeys()).toHaveLength(60);

    libraries = all;
    await letCountChecksRun();
    await sync();
    expect(walked()).toEqual([TV]);
    expect(await storedKeys()).toHaveLength(100);
  });

  it('walks everything on a manual sync and when the last full scan is 84 hours old', async () => {
    requests = [];
    await librarySyncService.syncServer(serverId, undefined, 'manual');
    expect(walked()).toEqual([MOVIES, TV]);

    const due = new Date(Date.now() - 85 * 60 * 60_000).toISOString();
    await redis.set(REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_AT(serverId, TV), due);
    await sync();
    expect(walked()).toEqual([TV]);
  });
});
