import { beforeAll, describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  createTestLibraryItem,
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import {
  mergeMediaRows,
  resolveMediaForItem,
} from '../../src/services/library/mediaResolutionService.js';
import { initDestinationCrypto } from '../../src/services/notifications/destinationCrypto.js';
import {
  getRequestCountsByPerson,
  getRequestsAnalytics,
} from '../../src/services/requests/analytics.js';
import { mergeUsers } from '../../src/services/mergeService.js';
import { createRequestService } from '../../src/services/requests/store.js';

const MACHINE_ID = 'requests-analytics-machine';
const MERGE_MACHINE_ID = 'requests-analytics-merge-machine';
const SEASON_ONE_BYTES = 2 * 100_000;
const SEASON_TWO_BYTES = 2 * 300_000;

describe('the reclaim table charges a season request for its own seasons', () => {
  beforeAll(() => {
    initDestinationCrypto();
  });

  it('never bills a season request for the whole series, and counts a shared season once', async () => {
    const server = await createTestServer({ type: 'plex' });
    await db.execute(
      sql`UPDATE servers SET machine_identifier = ${MACHINE_ID} WHERE id = ${server.id}`
    );

    const showId = await resolveMediaForItem({
      mediaType: 'show',
      tvdbId: 820_001,
      title: 'Reclaim Scope Show',
      year: 2019,
      serverId: server.id,
      ratingKey: 'rs-show',
    });

    for (const season of [1, 2]) {
      for (const number of [1, 2]) {
        const key = `rs-s${season}e${number}`;
        const id = await resolveMediaForItem({
          mediaType: 'episode',
          tvdbId: 820_100 + season * 10 + number,
          title: `S${season}E${number}`,
          year: 2019,
          serverId: server.id,
          ratingKey: key,
          showMediaId: showId,
          seasonNumber: season,
          episodeNumber: number,
        });
        await createTestLibraryItem({
          serverId: server.id,
          ratingKey: key,
          title: `S${season}E${number}`,
          mediaType: 'episode',
          mediaId: id,
          parentIndex: season,
          itemIndex: number,
          fileSize: season === 1 ? 100_000 : 300_000,
        });
      }
    }

    const service = await createRequestService({
      serverId: server.id,
      type: 'seerr',
      name: 'Reclaim Scope Seerr',
      url: 'http://seerr.reclaim.test',
      apiKey: 'reclaim-api-key',
      remoteServerId: MACHINE_ID,
      version: '1.33.2',
    });

    const insertRequest = async (remoteId: number, seasons: number[]): Promise<void> => {
      await db.execute(sql`
        INSERT INTO media_requests (
          service_id, remote_id, remote_media_id, media_type, media_id, server_user_id,
          remote_user_id, remote_username, status, seasons, requested_at, available_at,
          remote_updated_at, synced_at
        ) VALUES (
          ${service.id}, ${remoteId}, ${remoteId}, 'show', ${showId}, NULL,
          ${remoteId}, 'reclaim-requester', 'completed',
          ${JSON.stringify(seasons.map((seasonNumber) => ({ seasonNumber, status: 'completed' })))}::jsonb,
          now() - interval '30 days', now() - interval '29 days', now() - interval '29 days', now()
        )
      `);
    };
    await insertRequest(9101, [1]);
    await insertRequest(9102, [2]);

    const result = await getRequestsAnalytics([server.id], 'all', true);
    const bySeason = new Map(
      result.unplayed.map((row) => [row.seasons?.[0]?.seasonNumber ?? -1, row.fileSizeBytes])
    );

    expect(bySeason.get(1)).toBe(SEASON_ONE_BYTES);
    expect(bySeason.get(2)).toBe(SEASON_TWO_BYTES);
    expect(result.unplayedBytes).toBe(SEASON_ONE_BYTES + SEASON_TWO_BYTES);

    await insertRequest(9103, [1, 2]);

    const withOverlap = await getRequestsAnalytics([server.id], 'all', true);

    expect(withOverlap.unplayed).toHaveLength(3);
    expect(withOverlap.unplayedBytes).toBe(SEASON_ONE_BYTES + SEASON_TWO_BYTES);
  });

  it('reads a request through a later merge, and a title played before its file was removed stays off the list', async () => {
    const server = await createTestServer({ type: 'plex' });
    await db.execute(
      sql`UPDATE servers SET machine_identifier = ${MERGE_MACHINE_ID} WHERE id = ${server.id}`
    );
    const user = await createTestUser({ role: 'member' });
    const account = await createTestServerUser({ userId: user.id, serverId: server.id });

    const resolveMovie = (tmdbId: number, ratingKey: string) =>
      resolveMediaForItem({
        mediaType: 'movie',
        tmdbId,
        title: `Request Merge ${tmdbId}`,
        year: 2022,
        serverId: server.id,
        ratingKey,
      });
    const keptWinner = await resolveMovie(830_001, 'kept-winner');
    const keptLoser = await resolveMovie(830_002, 'kept-loser');
    const playedWinner = await resolveMovie(830_003, 'played-winner');
    const playedLoser = await resolveMovie(830_004, 'played-loser');

    await createTestLibraryItem({
      serverId: server.id,
      ratingKey: 'kept-loser',
      title: 'Kept',
      mediaType: 'movie',
      mediaId: keptLoser,
      fileSize: 500_000,
    });
    await createTestLibraryItem({
      serverId: server.id,
      ratingKey: 'played-loser',
      title: 'Played',
      mediaType: 'movie',
      mediaId: playedLoser,
      fileSize: 700_000,
    });
    await createTestSession({
      serverId: server.id,
      serverUserId: account.id,
      mediaType: 'movie',
      mediaId: playedLoser,
      ratingKey: 'played-loser',
      durationMs: 1_800_000,
      totalDurationMs: 1_800_000,
      referenceId: null,
      watched: true,
    });

    const service = await createRequestService({
      serverId: server.id,
      type: 'seerr',
      name: 'Request Merge Seerr',
      url: 'http://seerr.merge.test',
      apiKey: 'merge-api-key',
      remoteServerId: MERGE_MACHINE_ID,
      version: '1.33.2',
    });
    for (const [remoteId, mediaId] of [
      [9201, keptLoser],
      [9202, playedLoser],
    ] as const) {
      await db.execute(sql`
        INSERT INTO media_requests (
          service_id, remote_id, remote_media_id, media_type, media_id, server_user_id,
          remote_user_id, remote_username, status, requested_at, available_at,
          remote_updated_at, synced_at
        ) VALUES (
          ${service.id}, ${remoteId}, ${remoteId}, 'movie', ${mediaId}, ${account.id},
          ${remoteId}, 'merge-requester', 'completed',
          now() - interval '30 days', now() - interval '29 days', now() - interval '29 days', now()
        )
      `);
    }

    await mergeMediaRows(keptWinner, keptLoser);
    await mergeMediaRows(playedWinner, playedLoser);
    await db.execute(
      sql`UPDATE library_items SET removed_at = now() WHERE server_id = ${server.id} AND rating_key = 'played-loser'`
    );
    await db.execute(
      sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
    );

    const result = await getRequestsAnalytics([server.id], 'all', true);

    expect(result.funnel).toMatchObject({ landed: 2, watched: 1 });
    expect(result.unplayed).toHaveLength(1);
    expect(result.unplayed[0]).toMatchObject({ mediaId: keptWinner, fileSizeBytes: 500_000 });
    expect(result.requesters[0]).toMatchObject({ landed: 2, watched: 1, watchedByOthers: 0 });
  });

  it('credits someone else only once they have watched every episode of the requested season', async () => {
    const server = await createTestServer({ type: 'plex' });
    await db.execute(
      sql`UPDATE servers SET machine_identifier = 'requests-analytics-season-machine' WHERE id = ${server.id}`
    );
    const requester = await createTestUser({ role: 'member' });
    const viewer = await createTestUser({ role: 'member' });
    const requesterAccount = await createTestServerUser({
      userId: requester.id,
      serverId: server.id,
    });
    const viewerAccount = await createTestServerUser({ userId: viewer.id, serverId: server.id });

    const showId = await resolveMediaForItem({
      mediaType: 'show',
      tvdbId: 840_001,
      title: 'Season Bar Show',
      year: 2020,
      serverId: server.id,
      ratingKey: 'sb-show',
    });
    const episodes = new Map<string, string>();
    for (const season of [1, 2]) {
      for (const number of [1, 2]) {
        const key = `sb-s${season}e${number}`;
        const id = await resolveMediaForItem({
          mediaType: 'episode',
          tvdbId: 840_100 + season * 10 + number,
          title: `S${season}E${number}`,
          year: 2020,
          serverId: server.id,
          ratingKey: key,
          showMediaId: showId,
          seasonNumber: season,
          episodeNumber: number,
        });
        episodes.set(key, id);
        await createTestLibraryItem({
          serverId: server.id,
          ratingKey: key,
          title: `S${season}E${number}`,
          mediaType: 'episode',
          mediaId: id,
          parentIndex: season,
          itemIndex: number,
          fileSize: 100_000,
        });
      }
    }

    // Played under a row that has since been merged into the first episode
    const merged = await resolveMediaForItem({
      mediaType: 'episode',
      tvdbId: 840_199,
      title: 'S1E1, listed twice',
      year: 2020,
      serverId: server.id,
      ratingKey: 'sb-s1e1-merged',
      showMediaId: showId,
    });
    episodes.set('sb-s1e1-merged', merged);
    await mergeMediaRows(episodes.get('sb-s1e1') ?? '', merged);

    const service = await createRequestService({
      serverId: server.id,
      type: 'seerr',
      name: 'Season Bar Seerr',
      url: 'http://seerr.season.test',
      apiKey: 'season-api-key',
      remoteServerId: 'requests-analytics-season-machine',
      version: '1.33.2',
    });
    await db.execute(sql`
      INSERT INTO media_requests (
        service_id, remote_id, remote_media_id, media_type, media_id, server_user_id,
        remote_user_id, remote_username, status, seasons, requested_at, available_at,
        remote_updated_at, synced_at
      ) VALUES (
        ${service.id}, 9301, 9301, 'show', ${showId}, ${requesterAccount.id},
        9301, 'season-requester', 'completed',
        ${JSON.stringify([{ seasonNumber: 1, status: 'completed' }])}::jsonb,
        now() - interval '30 days', now() - interval '29 days', now() - interval '29 days', now()
      )
    `);

    const watch = async (keys: string[]): Promise<void> => {
      for (const key of keys) {
        await createTestSession({
          serverId: server.id,
          serverUserId: viewerAccount.id,
          mediaType: 'episode',
          mediaId: episodes.get(key),
          showMediaId: showId,
          ratingKey: key,
          durationMs: 1_800_000,
          totalDurationMs: 1_800_000,
          referenceId: null,
          watched: true,
        });
      }
      await db.execute(
        sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
      );
    };

    await watch(['sb-s2e1', 'sb-s2e2', 'sb-s1e1-merged']);
    const partway = await getRequestsAnalytics([server.id], 'all', true);

    expect(partway.unplayed).toEqual([]);
    expect(partway.requesters[0]).toMatchObject({ watchedByOthers: 0 });

    await watch(['sb-s1e2']);
    const finished = await getRequestsAnalytics([server.id], 'all', true);

    expect(finished.requesters[0]).toMatchObject({ watchedByOthers: 1 });

    await db.execute(
      sql`UPDATE library_items SET removed_at = now() WHERE server_id = ${server.id} AND parent_index = 1`
    );
    const deleted = await getRequestsAnalytics([server.id], 'all', true);

    expect(deleted.funnel.watched).toBe(1);
    expect(deleted.unplayed).toEqual([]);
    expect(deleted.requesters[0]).toMatchObject({ watchedByOthers: 1 });
  });
});

describe('a request whose episodes left the library', () => {
  beforeAll(() => {
    initDestinationCrypto();
  });

  it('asks for what remains, and for all of it once nothing does', async () => {
    const server = await createTestServer({ type: 'plex' });
    await db.execute(
      sql`UPDATE servers SET machine_identifier = 'requests-removed-machine' WHERE id = ${server.id}`
    );
    const service = await createRequestService({
      serverId: server.id,
      type: 'seerr',
      name: 'Removed Seerr',
      url: 'http://seerr.removed.test',
      apiKey: 'removed-api-key',
      remoteServerId: 'requests-removed-machine',
      version: '1.33.2',
    });
    const showId = await resolveMediaForItem({
      mediaType: 'show',
      tvdbId: 860_001,
      title: 'Removed Episodes Show',
      year: 2020,
      serverId: server.id,
      ratingKey: 're-show',
    });
    const episodes: string[] = [];
    for (const number of [1, 2, 3]) {
      const ratingKey = `re-e${number}`;
      const mediaId = await resolveMediaForItem({
        mediaType: 'episode',
        tvdbId: 860_100 + number,
        title: `E${number}`,
        year: 2020,
        serverId: server.id,
        ratingKey,
        showMediaId: showId,
        seasonNumber: 1,
        episodeNumber: number,
      });
      episodes.push(mediaId);
      await createTestLibraryItem({
        serverId: server.id,
        ratingKey,
        mediaType: 'episode',
        mediaId,
        parentIndex: 1,
        itemIndex: number,
        fileSize: 100_000,
      });
    }

    let remoteId = 9600;
    /** Someone who asked for the show and for its first season, and finished these episodes. */
    const viewerOf = async (watched: string[]) => {
      const user = await createTestUser({ role: 'member' });
      const account = await createTestServerUser({ userId: user.id, serverId: server.id });
      for (const seasons of [null, JSON.stringify([{ seasonNumber: 1, status: 'completed' }])]) {
        remoteId += 1;
        await db.execute(sql`
          INSERT INTO media_requests (
            service_id, remote_id, media_type, media_id, server_user_id, remote_user_id,
            remote_username, status, seasons, requested_at, available_at, remote_updated_at
          ) VALUES (
            ${service.id}, ${remoteId}, 'show', ${showId}, ${account.id}, ${remoteId},
            'removed-requester', 'completed', ${seasons}::jsonb,
            now() - interval '30 days', now() - interval '29 days', now()
          )
        `);
      }
      for (const mediaId of watched) {
        await createTestSession({
          serverId: server.id,
          serverUserId: account.id,
          mediaType: 'episode',
          mediaId,
          showMediaId: showId,
          durationMs: 1_800_000,
          totalDurationMs: 1_800_000,
          watched: true,
        });
      }
      return { userId: user.id, serverUserIds: [account.id], serverIds: [server.id] };
    };
    const sawAll = await viewerOf(episodes);
    const sawRemaining = await viewerOf(episodes.slice(0, 2));
    const sawRemoved = await viewerOf(episodes.slice(2));
    await db.execute(
      sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
    );

    const counts = async () => {
      const full = await getRequestsAnalytics([server.id], 'all', true);
      const people = await getRequestCountsByPerson([server.id]);
      return [sawAll, sawRemaining, sawRemoved].map(({ userId }) => {
        const watched = full.requesters.find((r) => r.requester.userId === userId)?.watched;
        expect(people.find((r) => r.userId === userId)?.watched).toBe(watched);
        return watched;
      });
    };

    expect(await counts()).toEqual([2, 0, 0]);

    await db.execute(
      sql`UPDATE library_items SET removed_at = now() WHERE media_id = ${episodes[2]}`
    );
    expect(await counts()).toEqual([2, 2, 0]);
    // Played before its file went, so not a request nobody wanted
    expect((await getRequestsAnalytics([server.id], sawRemoved, false)).unplayed).toEqual([]);

    await db.execute(
      sql`UPDATE library_items SET removed_at = now() WHERE server_id = ${server.id}`
    );
    expect((await counts())[0]).toBe(2);
  });
});

describe('request counts per person', () => {
  beforeAll(() => {
    initDestinationCrypto();
  });

  it('matches the full analytics for every requester, on every server selection', async () => {
    const plex = await createTestServer({ type: 'plex' });
    const jellyfin = await createTestServer({ type: 'jellyfin' });
    const services = new Map<string, string>();
    for (const server of [plex, jellyfin]) {
      const machineId = `counts-${server.id}`;
      await db.execute(
        sql`UPDATE servers SET machine_identifier = ${machineId} WHERE id = ${server.id}`
      );
      const service = await createRequestService({
        serverId: server.id,
        type: 'seerr',
        name: `Counts Seerr ${server.id}`,
        url: `http://seerr-${server.id}.test`,
        apiKey: 'counts-api-key',
        remoteServerId: machineId,
        version: '1.33.2',
      });
      services.set(server.id, service.id);
    }

    const person = async (serverId: string) => {
      const user = await createTestUser({ role: 'member' });
      const account = await createTestServerUser({ userId: user.id, serverId });
      return { userId: user.id, accountId: account.id, serverId };
    };
    type Person = Awaited<ReturnType<typeof person>>;

    const movie = async (tmdbId: number, serverId = plex.id) => {
      const ratingKey = `counts-m${tmdbId}`;
      const mediaId = await resolveMediaForItem({
        mediaType: 'movie',
        tmdbId,
        title: `Counts Movie ${tmdbId}`,
        year: 2021,
        serverId,
        ratingKey,
      });
      await createTestLibraryItem({
        serverId,
        ratingKey,
        title: `Counts Movie ${tmdbId}`,
        mediaType: 'movie',
        mediaId,
      });
      return mediaId;
    };
    // Two seasons of two episodes; season 2 is only on Plex.
    const showId = await resolveMediaForItem({
      mediaType: 'show',
      tvdbId: 850_001,
      title: 'Counts Show',
      year: 2021,
      serverId: plex.id,
      ratingKey: 'counts-show',
    });
    const episodes = new Map<string, string>();
    for (const [season, number] of [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ] as const) {
      const key = `s${season}e${number}`;
      for (const server of season === 1 ? [plex, jellyfin] : [plex]) {
        const mediaId = await resolveMediaForItem({
          mediaType: 'episode',
          tvdbId: 850_100 + season * 10 + number,
          title: key,
          year: 2021,
          serverId: server.id,
          ratingKey: `counts-${key}`,
          showMediaId: showId,
          seasonNumber: season,
          episodeNumber: number,
        });
        episodes.set(key, mediaId);
        await createTestLibraryItem({
          serverId: server.id,
          ratingKey: `counts-${key}`,
          title: key,
          mediaType: 'episode',
          mediaId,
          parentIndex: season,
          itemIndex: number,
        });
      }
    }

    let remoteId = 9400;
    const ask = async (
      by: Person | null,
      mediaId: string | null,
      opts: {
        seasons?: number[];
        status?: string;
        landed?: boolean;
        deleted?: boolean;
        serverId?: string;
      } = {}
    ) => {
      remoteId += 1;
      const { seasons, status = 'completed', landed = true, deleted = false } = opts;
      const serverId = opts.serverId ?? by?.serverId ?? plex.id;
      await db.execute(sql`
        INSERT INTO media_requests (
          service_id, remote_id, remote_media_id, media_type, media_id, server_user_id,
          remote_user_id, remote_username, status, seasons, requested_at, available_at,
          deleted_at, remote_updated_at, synced_at
        ) VALUES (
          ${services.get(serverId)}, ${remoteId}, ${remoteId},
          ${mediaId === showId ? 'show' : 'movie'}, ${mediaId}, ${by?.accountId ?? null},
          ${remoteId}, 'counts-requester', ${status},
          ${seasons ? JSON.stringify(seasons.map((seasonNumber) => ({ seasonNumber, status: 'completed' }))) : null}::jsonb,
          now() - interval '30 days',
          ${landed ? sql`now() - interval '29 days'` : sql`NULL`},
          ${deleted ? sql`now()` : sql`NULL`},
          now() - interval '29 days', now()
        )
      `);
    };
    const play = (by: Person, mediaId: string, watched = true, showMediaId?: string) =>
      createTestSession({
        serverId: by.serverId,
        serverUserId: by.accountId,
        mediaType: showMediaId ? 'episode' : 'movie',
        mediaId,
        showMediaId,
        ratingKey: `counts-play-${mediaId}`,
        durationMs: 1_800_000,
        totalDurationMs: 3_600_000,
        referenceId: null,
        watched,
      });
    const playEpisodes = async (by: Person, keys: string[]) => {
      for (const key of keys) await play(by, episodes.get(key) ?? '', true, showId);
    };

    const partSeason = await person(plex.id);
    await ask(partSeason, showId, { seasons: [1] });
    await playEpisodes(partSeason, ['s1e1', 's2e1', 's2e2']);

    const oneSeason = await person(plex.id);
    await ask(oneSeason, showId, { seasons: [1] });
    await ask(oneSeason, showId, { seasons: [1, 2] });
    await ask(oneSeason, showId);
    await playEpisodes(oneSeason, ['s1e1', 's1e2']);

    const everything = await person(plex.id);
    await ask(everything, showId);
    await ask(everything, showId, { seasons: [] });
    await ask(everything, showId, { seasons: [7] });
    await playEpisodes(everything, ['s1e1', 's1e2', 's2e1', 's2e2']);

    // One person on both servers, who watched half of season 1 on each and asked on both.
    const mergedInto = await person(plex.id);
    const mergedFrom = await person(jellyfin.id);
    await ask(mergedInto, showId, { seasons: [1] });
    await ask(mergedFrom, showId, { seasons: [1] });
    await playEpisodes(mergedInto, ['s1e1']);
    await playEpisodes(mergedFrom, ['s1e2']);
    const crossMovie = await movie(850_201);
    await ask(mergedInto, crossMovie);
    await play(mergedFrom, crossMovie);

    // Requests and plays that still name the losing half of a media merge.
    const mediaMerge = await person(plex.id);
    const winner = await movie(850_202);
    const loser = await movie(850_203);
    await ask(mediaMerge, loser);
    await ask(mediaMerge, winner);
    await play(mediaMerge, loser);

    // An episode played under a row since merged away counts for the one that stayed, once.
    const lastEpisode = await resolveMediaForItem({
      mediaType: 'episode',
      tvdbId: 850_199,
      title: 's2e2, listed twice',
      year: 2021,
      serverId: plex.id,
      ratingKey: 'counts-s2e2-merged',
      showMediaId: showId,
    });
    episodes.set('s2e2-merged', lastEpisode);
    const mergedEpisode = await person(plex.id);
    await ask(mergedEpisode, showId);
    await ask(mergedEpisode, showId, { seasons: [2] });
    await playEpisodes(mergedEpisode, ['s1e1', 's1e2', 's2e1', 's2e2-merged']);
    const sameTwice = await person(plex.id);
    await ask(sameTwice, showId, { seasons: [2] });
    await playEpisodes(sameTwice, ['s2e2', 's2e2-merged']);

    const mixed = await person(plex.id);
    const seen = await movie(850_204);
    const half = await movie(850_205);
    const unseen = await movie(850_206);
    const gone = await movie(850_207);
    await ask(mixed, seen);
    await ask(mixed, half);
    await ask(mixed, unseen);
    await ask(mixed, gone);
    await ask(mixed, seen, { deleted: true });
    await ask(mixed, seen, { status: 'declined', landed: false });
    await ask(mixed, null);
    await play(mixed, seen);
    await play(mixed, half, false);
    await play(mixed, gone);
    await play(partSeason, unseen);

    const onlyDeleted = await person(plex.id);
    await ask(onlyDeleted, seen, { deleted: true });
    await ask(null, seen);

    await mergeMediaRows(winner, loser);
    await mergeMediaRows(episodes.get('s2e2') ?? '', lastEpisode);
    const admin = await createTestUser({ role: 'owner' });
    await mergeUsers(mergedFrom.userId, mergedInto.userId, admin.id);
    await db.execute(sql`UPDATE library_items SET removed_at = now() WHERE media_id = ${gone}`);
    await db.execute(
      sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
    );

    const byUser = (rows: { userId: string; requested: number; watched: number }[]) =>
      Object.fromEntries(rows.map((r) => [r.userId, [r.requested, r.watched]]));

    expect(byUser(await getRequestCountsByPerson(undefined))).toEqual({
      [partSeason.userId]: [1, 0],
      [oneSeason.userId]: [3, 1],
      [everything.userId]: [3, 2],
      [mergedInto.userId]: [3, 3],
      [mediaMerge.userId]: [2, 2],
      [mergedEpisode.userId]: [2, 2],
      [sameTwice.userId]: [1, 0],
      [mixed.userId]: [6, 2],
    });

    for (const selection of [undefined, [plex.id], [jellyfin.id], [plex.id, jellyfin.id], []]) {
      const full = await getRequestsAnalytics(selection, 'all', false);
      expect(byUser(await getRequestCountsByPerson(selection))).toEqual(
        byUser(
          full.requesters.flatMap(({ requester, requested, watched }) =>
            requester.userId ? [{ userId: requester.userId, requested, watched }] : []
          )
        )
      );
    }
  });
});
