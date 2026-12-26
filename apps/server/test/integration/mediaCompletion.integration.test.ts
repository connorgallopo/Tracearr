/**
 * Who finished a title, against a real database: the watchers list behind the title page's
 * tiles, the season strip and the poster badge have to give one person one answer.
 *
 * Run with: pnpm --filter @tracearr/server test:integration mediaCompletion
 */

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import type { Redis } from 'ioredis';
import { and, eq, sql } from 'drizzle-orm';
import type {
  AuthUser,
  CatalogResponse,
  MediaChildrenResponse,
  MediaDetailResponse,
  MediaRequestEntry,
  MediaSeasonHeatResponse,
  MediaWatcherEntry,
  MediaWatchersResponse,
  MyTopTitlesResponse,
  RequestsAnalyticsResponse,
  ShelvesResponse,
  UserRequestsResponse,
} from '@tracearr/shared';
import { REDIS_KEYS } from '@tracearr/shared';
import {
  createTestLibraryItem,
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import { libraryItems, serverUsers } from '../../src/db/schema.js';
import { getRedis } from '../../src/lib/redisShared.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { libraryCatalogRoute } from '../../src/routes/library/catalog.js';
import { libraryMediaRoute } from '../../src/routes/library/media.js';
import { libraryShelvesRoute } from '../../src/routes/library/shelves.js';
import { requestRoutes } from '../../src/routes/requests.js';
import { requestsRoutes as userRequestsRoutes } from '../../src/routes/users/requests.js';
import { meRoutes } from '../../src/routes/stats/me.js';
import { getRequestCountsByPerson } from '../../src/services/requests/analytics.js';
import { setSetting } from '../../src/services/settings.js';
import {
  buildMediaScope,
  getMediaWatchers,
  resolveCanonicalMediaByRef,
} from '../../src/services/library/mediaDetailService.js';
import { listWatchedMedia } from '../../src/services/library/mediaWatchedService.js';
import {
  mergeMediaRows,
  resolveMediaForItem,
} from '../../src/services/library/mediaResolutionService.js';

let app: FastifyInstance;
let viewer: AuthUser;
/** Every route of a title, as registered. */
let titleRoutes: string[];

const OWNER: AuthUser = { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
const member = (userId: string): AuthUser => ({
  userId,
  username: 'member',
  role: 'member',
  serverIds: [],
});

beforeEach(async () => {
  app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.user = { ...viewer };
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', createMockRedis() as unknown as Redis);
  titleRoutes = [];
  app.addHook('onRoute', ({ method, url }) => {
    if (method === 'GET' && url.startsWith('/library/media/:id')) titleRoutes.push(url);
  });
  await app.register(libraryMediaRoute, { prefix: '/library' });
  await app.register(libraryCatalogRoute, { prefix: '/library' });
  await app.register(libraryShelvesRoute, { prefix: '/library' });
  await app.register(meRoutes, { prefix: '/library' });
  await app.register(requestRoutes, { prefix: '/library/requests' });
  await app.register(userRequestsRoutes, { prefix: '/library/users' });
  viewer = OWNER;
  return () => app.close();
});

async function read<T>(path: string, as: AuthUser = OWNER): Promise<T> {
  viewer = as;
  const response = await app.inject({ method: 'GET', url: `/library${path}` });
  expect(response.statusCode).toBe(200);
  return response.json<T>();
}

async function watchersOf(mediaId: string, query = '', as: AuthUser = OWNER) {
  return (await read<MediaWatchersResponse>(`/media/${mediaId}/watchers${query}`, as)).watchers;
}

async function refreshPlays(): Promise<void> {
  await db.execute(
    sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
  );
}

interface Person {
  userId: string;
  a: string;
  b: string;
}

let serverA: string;
let serverB: string;

/** Everyone gets an account on both servers. */
async function person(): Promise<Person> {
  const { id: userId } = await createTestUser({ role: 'member' });
  const a = await createTestServerUser({ userId, serverId: serverA });
  const b = await createTestServerUser({ userId, serverId: serverB });
  return { userId, a: a.id, b: b.id };
}

interface Play {
  /** Where playback stopped, as a percent of the runtime. */
  position: number;
  watched?: boolean;
  /** Percent of the runtime played, when that differs from the position. */
  played?: number;
  minutes?: number;
  daysAgo?: number;
  referenceId?: string;
}

async function play(
  who: Person,
  on: 'a' | 'b',
  item: { mediaId: string; showId?: string; season?: number; artistKey?: string },
  { position, watched = false, played = position, minutes = 100, daysAgo = 5, referenceId }: Play
): Promise<string> {
  const startedAt = new Date(Date.now() - daysAgo * 86_400_000);
  const session = await createTestSession({
    serverId: on === 'a' ? serverA : serverB,
    serverUserId: who[on],
    mediaId: item.mediaId,
    showMediaId: item.showId ?? null,
    seasonNumber: item.season ?? null,
    grandparentRatingKey: item.artistKey ?? null,
    mediaType: item.showId ? 'episode' : item.artistKey ? 'track' : 'movie',
    state: 'stopped',
    progressMs: position * minutes * 600,
    durationMs: played * minutes * 600,
    totalDurationMs: minutes * 60_000,
    watched,
    referenceId: referenceId ?? null,
    startedAt,
    stoppedAt: startedAt,
  });
  return session.id;
}

let nextTvdbId = 970_000;

interface Episode {
  mediaId: string;
  showId: string;
  season: number;
}

interface Show {
  showId: string;
  seasonIds: Map<number, string>;
  episode: (season: number, number: number) => Episode;
  addEpisode: (
    season: number,
    number: number,
    on: ('a' | 'b')[],
    libraryId?: string
  ) => Promise<Episode>;
}

async function addShow(): Promise<Show> {
  const showId = await resolveMediaForItem({
    mediaType: 'show',
    tvdbId: ++nextTvdbId,
    title: `Completion Show ${nextTvdbId}`,
    year: 2020,
    serverId: serverA,
    ratingKey: `show-${nextTvdbId}`,
  });
  await createTestLibraryItem({
    serverId: serverA,
    libraryId: 'tv',
    mediaType: 'show',
    mediaId: showId,
  });
  const seasonIds = new Map<number, string>();
  const episodes = new Map<string, Episode>();
  return {
    showId,
    seasonIds,
    episode: (season, number) => episodes.get(`${season}x${number}`)!,
    addEpisode: async (season, number, on, libraryId = 'tv') => {
      if (!seasonIds.has(season)) {
        seasonIds.set(
          season,
          await resolveMediaForItem({
            mediaType: 'season',
            title: `Season ${season}`,
            serverId: serverA,
            ratingKey: `season-${showId}-${season}`,
            showMediaId: showId,
            seasonNumber: season,
          })
        );
      }
      const mediaId = await resolveMediaForItem({
        mediaType: 'episode',
        tvdbId: ++nextTvdbId,
        title: `Episode ${nextTvdbId}`,
        serverId: serverA,
        ratingKey: `episode-${nextTvdbId}`,
        showMediaId: showId,
        seasonNumber: season,
        episodeNumber: number,
      });
      for (const server of on) {
        await createTestLibraryItem({
          serverId: server === 'a' ? serverA : serverB,
          libraryId,
          mediaType: 'episode',
          mediaId,
          parentIndex: season,
          itemIndex: number,
          fileSize: 1_000_000,
        });
      }
      const episode = { mediaId, showId, season };
      episodes.set(`${season}x${number}`, episode);
      return episode;
    },
  };
}

const SEASON_1 = [1, 2, 3, 4, 5];
const SEASON_2 = [1, 2, 3, 4, 5, 6];

/** Twelve episodes on server A, one of them a special; server B holds season 1 only. */
async function addTwelveEpisodeShow(): Promise<Show> {
  const show = await addShow();
  await show.addEpisode(0, 1, ['a']);
  for (const n of SEASON_1) await show.addEpisode(1, n, ['a', 'b']);
  for (const n of SEASON_2) await show.addEpisode(2, n, ['a']);
  return show;
}

let requestServiceId: string | undefined;

/** A landed request for the whole title, made from the person's account on server A. */
async function ask(who: Person, mediaId: string, mediaType: 'movie' | 'show'): Promise<void> {
  if (!requestServiceId) {
    const service = await db.execute(sql`
      INSERT INTO request_services (server_id, type, name, url)
      VALUES (${serverA}, 'seerr', 'Completion Seerr', 'http://seerr.completion.test')
      RETURNING id
    `);
    requestServiceId = (service.rows[0] as { id: string }).id;
  }
  await db.execute(sql`
    INSERT INTO media_requests (
      service_id, remote_id, media_type, media_id, server_user_id, remote_user_id,
      remote_username, status, requested_at, available_at, remote_updated_at
    ) VALUES (
      ${requestServiceId}, ${randomUUID()}, ${mediaType}, ${mediaId}, ${who.a}, '1',
      'requester', 'completed', now() - interval '30 days', now() - interval '29 days', now()
    )
  `);
}

const FINISHED: Play = { position: 97, watched: true, minutes: 20 };

function byPerson(watchers: MediaWatcherEntry[], people: Person[]) {
  return people.map(({ userId }) => {
    const rows = watchers.filter((w) => w.user.userId === userId);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  });
}

beforeEach(async () => {
  requestServiceId = undefined;
  serverA = (await createTestServer({ type: 'plex' })).id;
  serverB = (await createTestServer({ type: 'jellyfin' })).id;
});

describe('who finished a movie', () => {
  it('follows the watched flag and counts each person once', async () => {
    const movie = await resolveMediaForItem({
      mediaType: 'movie',
      tmdbId: 970_001,
      title: 'Completion Movie',
      year: 2020,
      serverId: serverA,
      ratingKey: 'movie',
    });
    const duplicate = await resolveMediaForItem({
      mediaType: 'movie',
      tmdbId: 970_002,
      title: 'Completion Movie Duplicate',
      year: 2020,
      serverId: serverB,
      ratingKey: 'duplicate',
    });
    const people = await Promise.all(Array.from({ length: 7 }, person));
    const [sittings, credits, half, whole, stuck, versions, merged] = people as [
      Person,
      Person,
      Person,
      Person,
      Person,
      Person,
      Person,
    ];
    const item = { mediaId: movie };

    const first = await play(sittings, 'a', item, { position: 40, daysAgo: 12 });
    await play(sittings, 'a', item, {
      position: 92,
      played: 52,
      watched: true,
      daysAgo: 10,
      referenceId: first,
    });
    await play(sittings, 'b', item, { position: 30 });
    await play(credits, 'a', item, { position: 86, watched: true });
    await play(half, 'a', item, { position: 50 });
    await play(whole, 'a', item, { position: 100, watched: true });
    await play(stuck, 'a', item, { position: 0, played: 97, watched: true });
    await play(versions, 'a', item, { position: 100, watched: true });
    await play(versions, 'a', item, { position: 5, minutes: 130, daysAgo: 2 });
    await play(merged, 'b', { mediaId: duplicate }, { position: 95, watched: true });
    await mergeMediaRows(movie, duplicate);
    await refreshPlays();

    const watchers = await watchersOf(movie);

    expect(watchers).toHaveLength(7);
    const rows = byPerson(watchers, people);
    expect(rows.map((w) => w.finished)).toEqual([true, true, false, true, true, true, true]);
    expect(rows.map((w) => w.completionPct)).toEqual([100, 100, 50, 100, 100, 100, 100]);
    expect(rows[0]).toMatchObject({
      plays: 2,
      watchTimeMs: 122 * 60_000,
      episodesFinished: null,
      episodesAvailable: null,
    });
  });

  it('reads the furthest single play of someone who has not finished, across versions', async () => {
    const mediaId = await resolveMediaForItem({
      mediaType: 'movie',
      tmdbId: 970_003,
      title: 'Two Cuts',
      year: 2021,
      serverId: serverA,
      ratingKey: 'two-cuts',
    });
    const [cuts, unflagged] = [await person(), await person()];
    await play(cuts, 'a', { mediaId }, { position: 80, minutes: 100, daysAgo: 6 });
    await play(cuts, 'a', { mediaId }, { position: 10, minutes: 200, daysAgo: 3 });
    // Past the end without the flag: never shown as 100
    await play(unflagged, 'a', { mediaId }, { position: 100 });
    await refreshPlays();

    const rows = byPerson(await watchersOf(mediaId), [cuts, unflagged]);

    expect(rows.map((w) => [w.finished, w.completionPct])).toEqual([
      [false, 80],
      [false, 99.9],
    ]);
  });
});

describe('who finished a show', () => {
  /** Finished episodes out of 12: 1, 10, 5, 0, 5, 12, 1. */
  async function seedShow() {
    const show = await addTwelveEpisodeShow();
    const people = await Promise.all(Array.from({ length: 7 }, person));
    const [one, regular, other, halves, rewatch, all, resumed] = people as [
      Person,
      Person,
      Person,
      Person,
      Person,
      Person,
      Person,
    ];
    await play(one, 'a', show.episode(1, 1), FINISHED);
    for (const n of SEASON_1) {
      await play(regular, 'a', show.episode(1, n), FINISHED);
      await play(other, 'b', show.episode(1, n), FINISHED);
      await play(rewatch, 'a', show.episode(1, n), FINISHED);
      await play(all, 'a', show.episode(1, n), FINISHED);
    }
    for (const n of [1, 2]) await play(rewatch, 'b', show.episode(1, n), FINISHED);
    for (const n of SEASON_2) {
      if (n < 6) await play(regular, 'a', show.episode(2, n), FINISHED);
      if (n < 6) await play(all, 'a', show.episode(2, n), FINISHED);
    }
    await play(all, 'a', show.episode(0, 1), FINISHED);
    for (const n of [1, 2, 3]) {
      await play(halves, 'a', show.episode(1, n), { position: 50, minutes: 20 });
    }
    const start = await play(resumed, 'a', show.episode(1, 2), {
      position: 30,
      minutes: 20,
      daysAgo: 7,
    });
    await play(resumed, 'a', show.episode(1, 2), { ...FINISHED, referenceId: start });

    // The last episode was played under a row that has since been merged away
    const duplicate = await resolveMediaForItem({
      mediaType: 'episode',
      tvdbId: ++nextTvdbId,
      title: 'Finale, listed twice',
      serverId: serverB,
      ratingKey: `duplicate-${nextTvdbId}`,
      showMediaId: show.showId,
    });
    await play(all, 'a', { mediaId: duplicate, showId: show.showId, season: 2 }, FINISHED);
    await mergeMediaRows(show.episode(2, 6).mediaId, duplicate);
    await refreshPlays();
    return { show, people };
  }

  it('counts finished episodes over every current episode, specials included', async () => {
    const { show, people } = await seedShow();

    const rows = byPerson(await watchersOf(show.showId), people);

    expect(rows.map((w) => w.episodesFinished)).toEqual([1, 10, 5, 0, 5, 12, 1]);
    expect(rows.map((w) => w.episodesAvailable)).toEqual(Array(7).fill(12));
    expect(rows.filter((w) => w.finished)).toEqual([rows[5]]);
    const average = rows.reduce((sum, w) => sum + (w.completionPct ?? 0), 0) / rows.length;
    expect(average).toBeCloseTo(40.5, 1);
  });

  it('counts a season over its own episodes and a server over what it holds', async () => {
    const { show, people } = await seedShow();

    const season1 = byPerson(await watchersOf(show.seasonIds.get(1)!), people);
    expect(season1.map((w) => w.episodesFinished)).toEqual([1, 5, 5, 0, 5, 5, 1]);
    expect(season1.map((w) => w.episodesAvailable)).toEqual(Array(7).fill(5));
    expect(season1.filter((w) => w.finished)).toHaveLength(4);

    const season2 = await watchersOf(show.seasonIds.get(2)!);
    expect(season2.map((w) => [w.episodesFinished, w.finished]).sort()).toEqual([
      [5, false],
      [6, true],
    ]);

    const onlyB = await watchersOf(show.showId, `?serverIds=${serverB}`);
    expect(onlyB.map((w) => [w.episodesFinished, w.episodesAvailable, w.finished])).toEqual([
      [5, 5, true],
      [2, 5, false],
    ]);
  });

  it('puts one person together from what they finished on each server', async () => {
    const show = await addTwelveEpisodeShow();
    const split = await person();
    await play(split, 'a', show.episode(0, 1), FINISHED);
    for (const n of SEASON_1) await play(split, 'b', show.episode(1, n), FINISHED);
    for (const n of SEASON_2) await play(split, 'a', show.episode(2, n), FINISHED);
    await refreshPlays();

    expect(await watchersOf(show.showId)).toEqual([
      expect.objectContaining({
        plays: 12,
        finished: true,
        episodesFinished: 12,
        episodesAvailable: 12,
        completionPct: 100,
      }),
    ]);

    const canonical = await resolveCanonicalMediaByRef(show.showId);
    const scope = await buildMediaScope(canonical!);
    const accounts = await getMediaWatchers({
      scope: scope!,
      windowKey: 'all_time',
      serverIds: undefined,
    });
    expect(accounts.map((r) => [r.episodes_finished, r.episodes_available, r.finished])).toEqual([
      [7, 12, false],
      [5, 12, false],
    ]);
  });

  it('drops an episode that left the library and asks for one that was added', async () => {
    const show = await addTwelveEpisodeShow();
    const viewerOfAll = await person();
    await play(viewerOfAll, 'a', show.episode(0, 1), FINISHED);
    for (const n of SEASON_1) await play(viewerOfAll, 'a', show.episode(1, n), FINISHED);
    for (const n of SEASON_2) await play(viewerOfAll, 'a', show.episode(2, n), FINISHED);
    await db
      .update(libraryItems)
      .set({ removedAt: new Date() })
      .where(eq(libraryItems.mediaId, show.episode(2, 1).mediaId));
    await refreshPlays();
    const owner = async () => {
      await app.redis.flushall();
      const [row] = await watchersOf(show.showId);
      return [row?.episodesFinished, row?.episodesAvailable, row?.finished];
    };

    expect(await owner()).toEqual([11, 11, true]);

    await show.addEpisode(2, 7, ['a']);
    expect(await owner()).toEqual([11, 12, false]);
  });

  it('leaves the figure out when no episode is in the library any more', async () => {
    const show = await addTwelveEpisodeShow();
    const viewerOfOne = await person();
    await play(viewerOfOne, 'a', show.episode(1, 1), FINISHED);
    await db.update(libraryItems).set({ removedAt: new Date() });
    await refreshPlays();

    expect(await watchersOf(show.showId)).toEqual([
      expect.objectContaining({ finished: false, episodesAvailable: 0, completionPct: null }),
    ]);
  });

  /** The same person and show through every place that says how much of it they finished. */
  async function everyView(showId: string, userId: string) {
    const as = member(userId);
    const [own] = await watchersOf(showId, '', as);
    const { seasons } = await read<MediaSeasonHeatResponse>(`/media/${showId}/season-heat`, as);
    const detail = await read<MediaDetailResponse>(`/media/${showId}`, as);
    const catalog = await read<CatalogResponse>('/catalog?type=show', as);
    const filtered = await read<CatalogResponse>('/catalog?type=show&watched=watched', as);
    const shelves = await read<ShelvesResponse>('/shelves', as);
    const mine = await read<MyTopTitlesResponse>('/me/titles', as);
    const panel = await read<{ data: MediaRequestEntry[] }>(`/media/${showId}/requests`, as);
    const asked = await read<UserRequestsResponse>('/requests/mine', as);
    const statistics = await read<RequestsAnalyticsResponse>('/requests/analytics', as);
    return {
      badge: catalog.data.find((row) => row.mediaId === showId)?.watchedStateSelf,
      shelfBadge: shelves.mostPopularShows.find((row) => row.mediaId === showId)?.watchedState,
      ownTitlesBadge: mine.data.find((row) => row.mediaId === showId)?.watchedState,
      panel: panel.data.map((row) => row.watchedStateRequester),
      ownRequests: asked.data.map((row) => row.watchedStateRequester),
      requestsWatched: statistics.funnel.watched,
      watchedFilter: filtered.data.some((row) => row.mediaId === showId),
      strip: seasons.reduce((sum, s) => sum + s.watchedCount, 0),
      stripOf: seasons.reduce((sum, s) => sum + s.episodeCount, 0),
      page: own?.episodesFinished,
      pageOf: own?.episodesAvailable,
      header: detail.episodeCount,
      finished: own?.finished,
    };
  }

  it('gives the badge, the strip, the list and the member page one answer', async () => {
    const { show, people } = await seedShow();
    const owner = byPerson(await watchersOf(show.showId), people);
    for (const who of people) await ask(who, show.showId, 'show');
    const requestCounts = new Map(
      (await getRequestCountsByPerson(undefined)).map((row) => [row.userId, row.watched])
    );

    for (const [index, { userId }] of people.entries()) {
      const count = owner[index]!.episodesFinished;
      const finished = owner[index]!.finished;
      expect(await everyView(show.showId, userId)).toEqual({
        badge: finished ? 'watched' : 'partial',
        shelfBadge: finished ? 'watched' : 'partial',
        ownTitlesBadge: finished ? 'watched' : 'partial',
        panel: [finished ? 'watched' : 'partial'],
        ownRequests: [finished ? 'watched' : 'partial'],
        requestsWatched: finished ? 1 : 0,
        watchedFilter: finished,
        strip: count,
        stripOf: 12,
        page: count,
        pageOf: 12,
        header: 12,
        finished,
      });
      expect(requestCounts.get(userId)).toBe(finished ? 1 : 0);
      const { data } = await listWatchedMedia({
        kind: 'show',
        userId,
        serverIds: undefined,
        minState: 'partial',
        pageSize: 10,
        cursorValue: null,
      });
      expect(data.find((row) => row.media_id === show.showId)).toMatchObject({
        watched_state: finished ? 'watched' : 'partial',
        episodes_watched: count,
        episode_count: 12,
      });
    }
  });

  it('counts only the libraries a member can open, and tells them of no others', async () => {
    const show = await addShow();
    for (const n of [1, 2]) await show.addEpisode(1, n, ['a']);
    await show.addEpisode(1, 3, ['a'], 'hidden');
    const limited = await person();
    await db
      .update(serverUsers)
      .set({ libraryIds: ['tv'] })
      .where(and(eq(serverUsers.userId, limited.userId), eq(serverUsers.serverId, serverA)));
    for (const n of [1, 2]) await play(limited, 'a', show.episode(1, n), FINISHED);
    await ask(limited, show.showId, 'show');
    await refreshPlays();

    const [forOwner] = await watchersOf(show.showId);
    expect(forOwner).toMatchObject({ episodesFinished: 2, episodesAvailable: 3, finished: false });
    expect(await everyView(show.showId, limited.userId)).toEqual({
      badge: 'watched',
      shelfBadge: 'watched',
      ownTitlesBadge: 'watched',
      panel: ['watched'],
      ownRequests: ['watched'],
      requestsWatched: 1,
      watchedFilter: true,
      strip: 2,
      stripOf: 2,
      page: 2,
      pageOf: 2,
      header: 2,
      finished: true,
    });
  });
});

describe('what a request says about watching', () => {
  it('says nothing of a show the member can open no episode of', async () => {
    const show = await addShow();
    for (const n of [1, 2]) await show.addEpisode(1, n, ['a'], 'hidden');
    const [limited, neverPlayed] = [await person(), await person()];
    await db
      .update(serverUsers)
      .set({ libraryIds: ['tv'] })
      .where(eq(serverUsers.serverId, serverA));
    for (const n of [1, 2]) await play(limited, 'a', show.episode(1, n), FINISHED);
    for (const who of [limited, neverPlayed]) await ask(who, show.showId, 'show');
    await refreshPlays();
    const as = member(limited.userId);

    const { data } = await read<{ data: MediaRequestEntry[] }>(
      `/media/${show.showId}/requests`,
      as
    );
    const mine = await read<UserRequestsResponse>('/requests/mine', as);
    const statistics = await read<RequestsAnalyticsResponse>('/requests/analytics', as);

    const unplayed = await read<{ total: number }>(
      '/requests/unplayed',
      member(neverPlayed.userId)
    );

    expect(data.map((row) => [row.watchedState, row.watchedStateRequester])).toEqual([
      ['unwatched', 'unwatched'],
    ]);
    expect(unplayed.total).toBe(0);
    expect(mine.data[0]?.watchedStateRequester).toBe('unwatched');
    expect(mine.summary.neverWatched).toBe(0);
    expect(statistics.funnel.watched).toBe(0);
    const forOwner = await read<{ data: MediaRequestEntry[] }>(`/media/${show.showId}/requests`);
    expect(forOwner.data.map((row) => row.watchedStateRequester).sort()).toEqual([
      'unwatched',
      'watched',
    ]);
  });

  it('shows a member no poster and no link from a library they cannot open', async () => {
    const [limited] = [await person()];
    await db
      .update(serverUsers)
      .set({ libraryIds: ['open'] })
      .where(eq(serverUsers.serverId, serverA));
    const addMovie = async (tmdbId: number, title: string, libraries: string[]) => {
      const mediaId = await resolveMediaForItem({
        mediaType: 'movie',
        tmdbId,
        title,
        year: 2020,
        serverId: serverA,
        ratingKey: `movie-${tmdbId}`,
      });
      for (const libraryId of libraries) {
        await createTestLibraryItem({ serverId: serverA, libraryId, mediaType: 'movie', mediaId });
      }
      await ask(limited, mediaId, 'movie');
      return mediaId;
    };
    const both = await addMovie(970_021, 'In Both', ['open', 'hidden']);
    const hidden = await addMovie(970_022, 'Hidden Only', ['hidden']);
    await db.execute(sql`
      UPDATE library_items SET thumb_path = '/art/' || library_id || '/' || media_id,
        created_at = now() - CASE WHEN library_id = 'open' THEN interval '1 day' ELSE interval '0' END
    `);
    await db.execute(sql`
      UPDATE media_requests SET title = 'Asked for', poster_path = '/service/' || media_id
    `);
    const rowsOf = async (path: string, as: AuthUser) => {
      const { data } = await read<UserRequestsResponse>(path, as);
      return new Map(
        [both, hidden].map((id) => {
          const row = data.find(({ media }) => media.posterUrl?.includes(id));
          return [
            id,
            [row?.media.mediaId, row?.media.title, decodeURIComponent(row?.media.posterUrl ?? '')],
          ];
        })
      );
    };

    for (const path of ['/requests/mine', `/users/${limited.a}/requests`]) {
      const rows = await rowsOf(path, member(limited.userId));
      expect(rows.get(both)).toEqual([both, 'Asked for', expect.stringContaining('/art/open/')]);
      expect(rows.get(hidden)).toEqual([null, 'Asked for', expect.stringContaining('/service/')]);
    }
    const forOwner = await rowsOf(`/users/${limited.a}/requests`, OWNER);
    expect(forOwner.get(both)?.[2]).toContain('/art/hidden/');
    expect(forOwner.get(hidden)).toEqual([
      hidden,
      'Asked for',
      expect.stringContaining('/art/hidden/'),
    ]);
  });

  it('follows a request into the title its own was merged into', async () => {
    const resolve = (tmdbId: number, title: string) =>
      resolveMediaForItem({
        mediaType: 'movie',
        tmdbId,
        title,
        year: 2020,
        serverId: serverA,
        ratingKey: `movie-${tmdbId}`,
      });
    const stayed = await resolve(970_011, 'Request Stayed');
    const merged = await resolve(970_012, 'Request Merged');
    const requester = await person();
    await ask(requester, merged, 'movie');
    await play(requester, 'a', { mediaId: stayed }, { position: 95, watched: true });
    await mergeMediaRows(stayed, merged);
    await refreshPlays();
    const as = member(requester.userId);

    const panel = await read<{ data: MediaRequestEntry[] }>(`/media/${stayed}/requests`, as);
    const mine = await read<UserRequestsResponse>('/requests/mine', as);

    expect(panel.data.map((row) => row.watchedStateRequester)).toEqual(['watched']);
    expect(mine.data.map((row) => [row.media.mediaId, row.watchedStateRequester])).toEqual([
      [stayed, 'watched'],
    ]);
    expect(mine.summary.neverWatched).toBe(0);
  });
});

describe('a title in no library the member can open', () => {
  it('is not found on any of its routes, with their own plays and server activity on', async () => {
    const [limited, other] = [await person(), await person()];
    await db
      .update(serverUsers)
      .set({ libraryIds: ['tv'] })
      .where(and(eq(serverUsers.userId, limited.userId), eq(serverUsers.serverId, serverA)));
    const show = await addShow();
    const episode = await show.addEpisode(1, 1, ['a']);
    for (const who of [limited, other]) await play(who, 'a', episode, FINISHED);
    await refreshPlays();
    await setSetting('memberServerActivity', true);
    onTestFinished(() => setSetting('memberServerActivity', false));
    const answers = async (as: AuthUser, query = '') => {
      viewer = as;
      return Object.fromEntries(
        await Promise.all(
          titleRoutes.map(async (url) => {
            const path = url.replace(':id', show.showId);
            return [
              url,
              (await app.inject({ method: 'GET', url: path + query })).statusCode,
            ] as const;
          })
        )
      );
    };

    expect(titleRoutes).toContain('/library/media/:id/watchers');
    const open = await answers(member(limited.userId));
    expect(open).toMatchObject({
      '/library/media/:id': 200,
      '/library/media/:id/watchers': 200,
      '/library/media/:id/stats': 200,
      '/library/media/:id/history': 200,
      '/library/media/:id/platforms': 200,
      '/library/media/:id/requests': 200,
      '/library/media/:id/season-heat': 200,
      '/library/media/:id/children': 200,
    });

    await db.update(libraryItems).set({ libraryId: 'hidden' });
    expect(new Set(Object.values(await answers(member(limited.userId))))).toEqual(new Set([404]));
    // Nor when they ask for a server that has no copy of it
    const elsewhere = await answers(member(limited.userId), `?serverIds=${randomUUID()}`);
    expect(new Set(Object.values(elsewhere))).toEqual(new Set([404]));
    expect(await answers(OWNER)).toEqual(open);
  });
});

/** Limits an account to some libraries, as a sync would, without clearing what is cached. */
async function limitTo(accountId: string, userId: string, libraryIds: string[]): Promise<void> {
  await db.update(serverUsers).set({ libraryIds }).where(eq(serverUsers.id, accountId));
  await getRedis().del(REDIS_KEYS.USER_SCOPE(userId));
}

describe('what a member with some libraries sees of the others', () => {
  it('keeps their own titles, with art and copies only from what they can open', async () => {
    const limited = await person();
    await limitTo(limited.a, limited.userId, ['open']);
    const addMovie = async (tmdbId: number, title: string, libraries: string[]) => {
      const mediaId = await resolveMediaForItem({
        mediaType: 'movie',
        tmdbId,
        title,
        year: 2020,
        serverId: serverA,
        ratingKey: `movie-${tmdbId}`,
      });
      for (const libraryId of libraries) {
        await createTestLibraryItem({
          serverId: serverA,
          libraryId,
          mediaType: 'movie',
          mediaId,
          videoResolution: libraryId === 'open' ? '1080p' : '4k',
          fileSize: libraryId === 'open' ? 1_000 : 9_000,
        });
      }
      return mediaId;
    };
    const both = await addMovie(970_031, 'In Both', ['open', 'hidden']);
    const hidden = await addMovie(970_032, 'Hidden Only', ['hidden']);
    await db.execute(sql`
      UPDATE library_items SET thumb_path = '/art/' || library_id || '/' || media_id,
        created_at = now() - CASE WHEN library_id = 'open' THEN interval '1 day' ELSE interval '0' END
    `);
    await play(limited, 'a', { mediaId: both }, { position: 95, watched: true, minutes: 100 });
    await play(limited, 'a', { mediaId: hidden }, { position: 95, watched: true, minutes: 50 });
    await refreshPlays();

    const { data } = await read<MyTopTitlesResponse>('/me/titles', member(limited.userId));

    expect(data.map((row) => [row.mediaId, row.title, row.plays, row.watchedState])).toEqual([
      [both, 'In Both', 1, 'watched'],
      [null, 'Hidden Only', 1, 'watched'],
    ]);
    expect(decodeURIComponent(data[0]?.posterUrl ?? '')).toContain('/art/open/');
    expect(data[0]).toMatchObject({
      resolutionBest: '1080p',
      servers: [{ serverId: serverA, fileSize: 1_000 }],
    });
    expect(data[1]).toMatchObject({
      posterUrl: null,
      dominantColor: null,
      resolutionBest: null,
      servers: [],
    });
  });

  it('leaves out a season they can open no episode of, and keeps an empty one of theirs', async () => {
    const show = await addShow();
    await show.addEpisode(1, 1, ['a']);
    await show.addEpisode(2, 1, ['a'], 'hidden');
    const addSeason = async (season: number, libraryId: string) => {
      const mediaId = await resolveMediaForItem({
        mediaType: 'season',
        title: `Season ${season}`,
        serverId: serverA,
        ratingKey: `empty-${show.showId}-${season}`,
        showMediaId: show.showId,
        seasonNumber: season,
      });
      await createTestLibraryItem({
        serverId: serverA,
        libraryId,
        mediaType: 'season',
        mediaId,
        parentIndex: season,
      });
    };
    await addSeason(3, 'tv');
    await addSeason(4, 'hidden');
    const [limited, everything] = [await person(), await person()];
    await limitTo(limited.a, limited.userId, ['tv']);
    const seasonsFor = async (as: AuthUser) => {
      const { data } = await read<MediaChildrenResponse>(`/media/${show.showId}/children`, as);
      const heat = await read<MediaSeasonHeatResponse>(`/media/${show.showId}/season-heat`, as);
      expect(heat.seasons.map((s) => [s.seasonNumber, s.episodeCount])).toEqual(
        data.map((s) => [s.seasonNumber, s.episodeCount])
      );
      return data.map((s) => [s.seasonNumber, s.episodeCount]);
    };

    expect(await seasonsFor(member(limited.userId))).toEqual([
      [1, 1],
      [3, 0],
    ]);
    const all = [
      [1, 1],
      [2, 1],
      [3, 0],
      [4, 0],
    ];
    expect(await seasonsFor(member(everything.userId))).toEqual(all);
    expect(await seasonsFor(OWNER)).toEqual(all);
  });

  it('caches a strip and own titles for one member and the libraries they had', async () => {
    const show = await addShow();
    for (const n of [1, 2]) await show.addEpisode(1, n, ['a']);
    await show.addEpisode(1, 3, ['a'], 'extra');
    const [one, other] = [await person(), await person()];
    for (const who of [one, other]) await limitTo(who.a, who.userId, ['tv', 'extra']);
    for (const n of [1, 2]) await play(one, 'a', show.episode(1, n), FINISHED);
    await play(other, 'a', show.episode(1, 1), FINISHED);
    await refreshPlays();
    const views = async ({ userId }: Person) => {
      const as = member(userId);
      const { seasons } = await read<MediaSeasonHeatResponse>(
        `/media/${show.showId}/season-heat`,
        as
      );
      const { data } = await read<MyTopTitlesResponse>('/me/titles', as);
      return [
        seasons[0]?.watchedCount,
        seasons[0]?.episodeCount,
        data[0]?.episodes,
        data[0]?.watchedState,
      ];
    };

    expect(await views(one)).toEqual([2, 3, 2, 'partial']);
    expect(await views(other)).toEqual([1, 3, 1, 'partial']);

    await limitTo(one.a, one.userId, ['tv']);
    expect(await views(one)).toEqual([2, 2, 2, 'watched']);
    expect(await views(other)).toEqual([1, 3, 1, 'partial']);
  });
});

describe('who listened to an artist', () => {
  it('finishes with one track played through, else shows the furthest into any track', async () => {
    const artistKey = 'artist-key';
    const artistId = await resolveMediaForItem({
      mediaType: 'artist',
      title: 'Completion Artist',
      serverId: serverA,
      ratingKey: artistKey,
    });
    await createTestLibraryItem({
      serverId: serverA,
      ratingKey: artistKey,
      mediaType: 'artist',
      mediaId: artistId,
    });
    const track = { mediaId: randomUUID(), artistKey };
    const [through, partway] = [await person(), await person()];
    await play(through, 'a', track, { position: 90, minutes: 4, watched: true });
    await play(through, 'a', track, { position: 20, minutes: 20 });
    await play(partway, 'a', track, { position: 60, minutes: 4 });
    await play(partway, 'a', track, { position: 15, minutes: 20 });

    const rows = byPerson(await watchersOf(artistId), [through, partway]);

    expect(rows.map((w) => [w.finished, w.completionPct, w.episodesAvailable])).toEqual([
      [true, 100, null],
      [false, 60, null],
    ]);
  });
});
