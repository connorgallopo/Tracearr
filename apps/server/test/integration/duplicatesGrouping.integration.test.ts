/**
 * Duplicates grouping correctness, against a real database.
 *
 * These prove over seeded rows which items the SQL brings together and that
 * what the files say about them reaches the page. duplicateGroups.test.ts and
 * duplicateFilms.test.ts have the cases of how a group is judged.
 * A duplicate is a title with two or more distinct physical files (distinct
 * byte sizes after mirror collapse), so mirror-only groups must never ship -
 * that is what keeps a fully mirrored multi-server install from reporting
 * every title as a duplicate.
 *
 * Run with: pnpm --filter @tracearr/server test:integration -- duplicatesGrouping
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { AuthUser, DuplicatesResponse } from '@tracearr/shared';
import {
  createTestServer,
  createTestLibraryItem,
  createTestLibraryItemVersion,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import { media } from '../../src/db/schema.js';
import { libraryDuplicatesRoute } from '../../src/routes/library/duplicates.js';
import { permissionGuard } from '../../src/lib/scope.js';

async function buildApp(authUser: AuthUser): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    (request as FastifyRequest & { user: AuthUser }).user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', createMockRedis() as unknown as Redis);
  await app.register(libraryDuplicatesRoute, { prefix: '/library' });
  return app;
}

function ownerUser(): AuthUser {
  return { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
}

async function requestDuplicates(
  app: FastifyInstance,
  serverIds: string[],
  extra = ''
): Promise<DuplicatesResponse> {
  const scope = serverIds.map((id) => `serverIds=${id}`).join('&');
  const response = await app.inject({
    method: 'GET',
    url: `/library/duplicates?${scope}${extra}`,
  });
  expect(response.statusCode).toBe(200);
  return response.json<DuplicatesResponse>();
}

/** An item with one file, whose length is unknown without minutes */
async function seedItem(
  item: Parameters<typeof createTestLibraryItem>[0] & { fileSize: number },
  file: { filePath?: string; videoResolution?: string; minutes?: number | null } = {}
): Promise<string> {
  const { minutes, ...version } = file;
  const { id } = await createTestLibraryItem({ ...item, withoutVersion: true });
  await createTestLibraryItemVersion({
    libraryItemId: id,
    fileSize: item.fileSize,
    bitrate: minutes ? Math.round((item.fileSize * 8) / minutes / 60_000) : undefined,
    ...version,
  });
  return id;
}

describe('GET /library/duplicates (real SQL)', () => {
  it('counts mirrored cross-library versions once (issue #958 shape)', async () => {
    // One server, the same movie in Movies and Movies 4K via merge-versions:
    // two items, each listing BOTH physical files (100 and 60)
    const server = await createTestServer();
    const imdb = `tt${Date.now()}1`;
    for (const libraryId of ['lib-movies', 'lib-movies-4k']) {
      const item = await createTestLibraryItem({
        serverId: server.id,
        libraryId,
        imdbId: imdb,
        fileSize: 160,
        withoutVersion: true,
      });
      await createTestLibraryItemVersion({
        libraryItemId: item.id,
        fileSize: 100,
        videoResolution: '4k',
      });
      await createTestLibraryItemVersion({
        libraryItemId: item.id,
        fileSize: 60,
        videoResolution: '1080p',
      });
    }

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id], '&kind=version');

    expect(body.summary.groupsByKind).toEqual({ duplicate: 0, possible: 0, version: 1 });
    const group = body.duplicates[0]!;
    expect(group.matchKey).toBe(`imdb:movie:${imdb}`);
    // Two physical files, not four
    expect(group.totalStorageBytes).toBe(160);
    // A 4K file beside a lower one is kept on purpose. Both items hold both files, so nobody can
    // tell which of them was played.
    expect(group.potentialSavingsBytes).toBe(0);
    expect(group.uhd).toEqual({ bytes: 100, plays: null });
    // Every file still listed under its library entry; the second listing of
    // each physical file is flagged as a mirror
    const allVersions = group.items.flatMap((item) => item.versions);
    expect(allVersions).toHaveLength(4);
    expect(allVersions.filter((v) => v.isMirror)).toHaveLength(2);
  });

  it('does not report a byte-identical same-item pair as a duplicate', async () => {
    const server = await createTestServer();
    const item = await createTestLibraryItem({
      serverId: server.id,
      fileSize: 1000,
      withoutVersion: true,
    });
    await createTestLibraryItemVersion({ libraryItemId: item.id, fileSize: 500 });
    await createTestLibraryItemVersion({ libraryItemId: item.id, fileSize: 500 });

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id]);

    expect(body.summary.totalGroups).toBe(0);
    expect(body.duplicates).toHaveLength(0);
  });

  it('reports a real same-item version pair with distinct sizes', async () => {
    const server = await createTestServer();
    const item = await createTestLibraryItem({
      serverId: server.id,
      fileSize: 1199,
      withoutVersion: true,
    });
    await createTestLibraryItemVersion({
      libraryItemId: item.id,
      fileSize: 600,
      videoResolution: '4k',
    });
    await createTestLibraryItemVersion({
      libraryItemId: item.id,
      fileSize: 599,
      videoResolution: '4k',
    });

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id]);

    expect(body.summary.totalGroups).toBe(1);
    const group = body.duplicates[0]!;
    expect(group.matchKey).toBe(`version:${item.id}`);
    expect(group.countedFiles).toBe(2);
    expect(group.totalStorageBytes).toBe(1199);
    expect(group.potentialSavingsBytes).toBe(599);
  });

  it('keeps classic cross-server duplicates with distinct files', async () => {
    const serverA = await createTestServer();
    const serverB = await createTestServer();
    const imdb = `tt${Date.now()}2`;
    await createTestLibraryItem({
      serverId: serverA.id,
      imdbId: imdb,
      fileSize: 900,
      videoResolution: '4k',
    });
    await createTestLibraryItem({
      serverId: serverB.id,
      imdbId: imdb,
      fileSize: 400,
      videoResolution: '1080p',
    });

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [serverA.id, serverB.id], '&kind=version');

    expect(body.pagination.total).toBe(1);
    const group = body.duplicates[0]!;
    expect(new Set(group.items.map((item) => item.serverId)).size).toBe(2);
    expect(group.totalStorageBytes).toBe(1300);
    // A 4K file beside a lower one frees nothing
    expect(group.potentialSavingsBytes).toBe(0);
    expect(group.uhd).toEqual({ bytes: 900, plays: 0 });
  });

  it('never ships a mirror-only cross-server group', async () => {
    // Two servers mounting the same storage: same title, same single file
    // byte-for-byte on both. One physical file means no duplicate.
    const serverA = await createTestServer();
    const serverB = await createTestServer();
    const imdb = `tt${Date.now()}3`;
    for (const serverId of [serverA.id, serverB.id]) {
      await createTestLibraryItem({
        serverId,
        imdbId: imdb,
        fileSize: 500,
        videoResolution: '4k',
      });
    }

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [serverA.id, serverB.id]);

    expect(body.summary.totalGroups).toBe(0);
    expect(body.duplicates).toHaveLength(0);
  });

  it('does not collapse a show and an episode sharing a TVDB id', async () => {
    const server = await createTestServer();
    const tvdb = Math.floor(Date.now() / 1000);
    await createTestLibraryItem({
      serverId: server.id,
      mediaType: 'show',
      tvdbId: tvdb,
      fileSize: 100,
    });
    await createTestLibraryItem({
      serverId: server.id,
      mediaType: 'episode',
      tvdbId: tvdb,
      fileSize: 50,
    });

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id]);

    // Different media types never share a group; each is single-file and gated
    expect(body.summary.totalGroups).toBe(0);
  });

  it('does not pair two episodes of one show that share an id but differ in episode number', async () => {
    const server = await createTestServer();
    for (const [season, episode, size] of [
      [1, 2, 918_142_971],
      [2, 1, 934_866_823],
    ] as const) {
      await createTestLibraryItem({
        serverId: server.id,
        mediaType: 'episode',
        imdbId: 'tt32429838',
        grandparentTitle: 'Tires',
        parentIndex: season,
        itemIndex: episode,
        fileSize: size,
      });
    }

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id]);

    expect(body.summary.totalGroups).toBe(0);
  });

  it('pairs the same episode across servers by id and episode number', async () => {
    const serverA = await createTestServer();
    const serverB = await createTestServer();
    const tvdb = Math.floor(Date.now() / 1000) + 2;
    for (const [serverId, size] of [
      [serverA.id, 100],
      [serverB.id, 60],
    ] as const) {
      await createTestLibraryItem({
        serverId,
        mediaType: 'episode',
        tvdbId: tvdb,
        grandparentTitle: 'Breaking Bad',
        parentIndex: 2,
        itemIndex: 2,
        fileSize: size,
      });
    }

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [serverA.id, serverB.id]);

    expect(body.summary.totalGroups).toBe(1);
    expect(body.duplicates[0]!.items).toHaveLength(2);
  });

  it('hydrates the show, season and episode numbers for episode duplicates', async () => {
    const server = await createTestServer();
    const tvdb = Math.floor(Date.now() / 1000) + 1;
    for (const size of [100, 60]) {
      await createTestLibraryItem({
        serverId: server.id,
        title: 'Grilled',
        mediaType: 'episode',
        year: null,
        tvdbId: tvdb,
        grandparentTitle: 'Breaking Bad',
        parentIndex: 2,
        itemIndex: 2,
        fileSize: size,
      });
    }

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id]);

    expect(body.summary.totalGroups).toBe(1);
    const item = body.duplicates[0]!.items[0]!;
    expect(item.grandparentTitle).toBe('Breaking Bad');
    expect(item.seasonNumber).toBe(2);
    expect(item.episodeNumber).toBe(2);
  });

  it('never fuzzy-matches same-titled episodes of different shows', async () => {
    const server = await createTestServer();
    const pilot = (show: string, fileSize: number) =>
      createTestLibraryItem({
        serverId: server.id,
        title: 'Pilot',
        mediaType: 'episode',
        year: 2015,
        grandparentTitle: show,
        parentIndex: 1,
        itemIndex: 1,
        fileSize,
      });
    await pilot('Powers', 101);
    await pilot('Powerless', 99);
    await pilot('Powers', 98);

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id], '&kind=possible');

    // Without lengths equal names are only possible
    expect(body.pagination.total).toBe(1);
    expect(body.duplicates[0]?.doubt).toBe('unproven');
    expect(body.duplicates[0]?.items).toHaveLength(2);
  });

  it('groups tagged tracks by MusicBrainz id, never by a shared title', async () => {
    const serverA = await createTestServer();
    const serverB = await createTestServer();
    const mbid = randomUUID();
    const [row] = await db
      .insert(media)
      .values({ mediaType: 'track', matchKey: `track:mbid:${mbid}`, title: 'Girls & Boys' })
      .returning({ id: media.id });
    for (const [serverId, fileSize] of [
      [serverA.id, 38_000_000],
      [serverB.id, 9_000_000],
    ] as const) {
      await createTestLibraryItem({
        serverId,
        title: 'Girls & Boys',
        mediaType: 'track',
        year: null,
        grandparentTitle: 'Blur',
        parentTitle: 'Parklife',
        itemIndex: 1,
        mediaId: row!.id,
        fileSize,
      });
    }
    // The same song on a compilation, untagged: not a copy of the album track
    await createTestLibraryItem({
      serverId: serverA.id,
      title: 'Girls & Boys',
      mediaType: 'track',
      year: null,
      grandparentTitle: 'Blur',
      parentTitle: 'Blur: The Best Of',
      itemIndex: 1,
      fileSize: 8_000_000,
    });

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [serverA.id, serverB.id]);

    expect(body.summary.totalGroups).toBe(1);
    const group = body.duplicates[0]!;
    expect(group.matchKey).toBe(`mbid:${mbid}`);
    expect(group.items.map((item) => item.parentTitle)).toEqual(['Parklife', 'Parklife']);
  });

  it('fuzzy-matches untagged tracks within one artist, album edition and track number', async () => {
    const server = await createTestServer();
    const track = (artist: string, album: string, itemIndex: number, fileSize: number) =>
      createTestLibraryItem({
        serverId: server.id,
        title: 'Intro',
        mediaType: 'track',
        year: null,
        grandparentTitle: artist,
        parentTitle: album,
        itemIndex,
        fileSize,
      });
    await track('Blur', 'Parklife', 1, 101);
    await track('Blur', 'Parklife (Deluxe Edition)', 1, 99);
    await track('Blur', 'Leisure', 1, 98);
    await track('Blur', 'Parklife', 2, 97);
    await track('Oasis', 'Parklife', 1, 96);
    await track('Oasis', 'Be Here Now', 1, 50);
    await track('Oasis', 'Be Here Now', 1, 40);

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [server.id], '&kind=possible');

    // Two pairs titled Intro by different artists stay two groups
    expect(body.pagination.total).toBe(2);
    const albums = body.duplicates.map((group) =>
      group.items.map((item) => `${item.grandparentTitle}/${item.parentTitle}`).sort()
    );
    expect(albums).toEqual(
      expect.arrayContaining([
        ['Blur/Parklife', 'Blur/Parklife (Deluxe Edition)'],
        ['Oasis/Be Here Now', 'Oasis/Be Here Now'],
      ])
    );
  });

  /** Films without ids, the first with the lowest uuid. Sizes are in GB. */
  async function insertInOrder(
    films: { serverId: string; title: string; fileSize: number; year: number }[]
  ): Promise<void> {
    for (const [index, film] of films.entries()) {
      await db.execute(sql`
        INSERT INTO library_items (id, server_id, library_id, rating_key, title, media_type, year, file_size)
        VALUES (${`00000000-0000-4000-8000-00000000000${index}`}, ${film.serverId}, 'lib', ${`key-${index}`},
                ${film.title}, 'movie', ${film.year}, ${film.fileSize * 1e9})
      `);
    }
    await addHourLongFiles();
  }

  /** One file for each item that has none, in a folder of its own */
  async function addHourLongFiles(): Promise<void> {
    await db.execute(sql`
      INSERT INTO library_item_versions (library_item_id, server_version_key, file_size, bitrate, file_path)
      SELECT id, 'v1', file_size, ROUND(file_size * 8.0 / 1000 / 3600), '/films/' || title || '.mkv'
      FROM library_items li
      WHERE NOT EXISTS (SELECT 1 FROM library_item_versions v WHERE v.library_item_id = li.id)
    `);
  }

  it('keeps an edition of a film beside one that is on two servers', async () => {
    const [first, second] = [await createTestServer(), await createTestServer()];
    const film = { title: 'The Winter Harbor', year: 2021 };
    await insertInOrder([
      { serverId: first.id, fileSize: 5, ...film },
      { serverId: second.id, fileSize: 5, ...film },
      { serverId: first.id, fileSize: 7, ...film, title: 'The Winter Harbor Extended' },
    ]);

    const app = await buildApp(ownerUser());
    const body = await requestDuplicates(app, [first.id, second.id], '&kind=possible');

    expect(body.duplicates).toHaveLength(1);
    expect(body.duplicates[0]).toMatchObject({ doubt: 'name' });
    expect(body.duplicates[0]!.items).toHaveLength(3);
  });

  it('counts tracks of one name, album and length, and asks about the rest', async () => {
    const server = await createTestServer();
    const track = (
      title: string,
      album: string,
      seconds: number | null,
      folder = 'CD1',
      itemIndex: number | null = 1
    ) =>
      seedItem(
        {
          serverId: server.id,
          mediaType: 'track',
          title,
          year: null,
          grandparentTitle: 'Mara Lind',
          parentTitle: album,
          itemIndex,
          fileSize: 30_000_000 + Math.round(Math.random() * 1e6),
        },
        { filePath: `/music/${folder}/01.flac`, minutes: seconds && seconds / 60 }
      );
    await track('Harbor', 'Tides', 200);
    await track('Harbor', 'Tides', 202);
    await track('Intro', 'Embers', 60);
    await track('Intro', 'Embers (Live)', 60);
    await track('Allegro', 'Quartets', 200, 'CD1');
    await track('Allegro', 'Quartets', 201, 'CD2');
    await track('Finale', 'Embers', 200);
    await track('Finale', 'Embers', 260);
    await track('Prelude', 'Embers', null);
    await track('Prelude', 'Embers', null);
    await track('Interlude', 'Embers', 60, 'CD1', null);
    await track('Interlude', 'Embers', 60, 'CD1', null);

    const app = await buildApp(ownerUser());
    const sure = await requestDuplicates(app, [server.id]);
    const possible = await requestDuplicates(app, [server.id], '&kind=possible');

    expect(sure.duplicates.map((group) => group.items[0]!.title)).toEqual(['Harbor']);
    const doubts = possible.duplicates.map((g) => `${g.items[0]!.title} ${g.doubt}`);
    expect(doubts.sort()).toEqual([
      'Allegro part',
      'Finale length',
      'Interlude unproven',
      'Intro name',
      'Prelude unproven',
    ]);
  });

  describe('kinds', () => {
    /** One item per entry, all of one imdb id */
    async function seedTitle(
      serverId: string,
      ...files: {
        fileSize: number;
        videoResolution?: string;
        filePath?: string;
        minutes?: number;
      }[]
    ): Promise<string[]> {
      const imdbId = `tt${randomUUID().slice(0, 8)}`;
      const ids: string[] = [];
      for (const { fileSize, ...file } of files) {
        const item = { serverId, imdbId, title: 'Copper Sky', fileSize };
        ids.push(await seedItem(item, { videoResolution: '1080p', ...file }));
      }
      return ids;
    }

    it('counts only the files that compete, not a 4K file beside two lower ones', async () => {
      const server = await createTestServer();
      await seedTitle(
        server.id,
        { fileSize: 60, videoResolution: '4k' },
        { fileSize: 20 },
        { fileSize: 9, videoResolution: '720p' }
      );

      const body = await requestDuplicates(await buildApp(ownerUser()), [server.id]);

      expect(body.duplicates).toHaveLength(1);
      expect(body.duplicates[0]).toMatchObject({
        kind: 'duplicate',
        doubt: null,
        totalStorageBytes: 89,
        countedFiles: 2,
        countedBytes: 29,
        potentialSavingsBytes: 9,
        uhd: null,
      });
      const counted = body.duplicates[0]!.items.map((item) => item.versions[0]!);
      expect(counted.map((file) => [file.fileSize, file.isCounted])).toEqual(
        expect.arrayContaining([
          [60, false],
          [20, true],
          [9, true],
        ])
      );
    });

    it('sets two editions apart, and counts two files of one', async () => {
      const server = await createTestServer();
      const extended = '/films/Copper Sky (Extended Edition).mkv';
      await seedTitle(
        server.id,
        { fileSize: 30, filePath: extended },
        { fileSize: 20, filePath: '/films/Copper Sky.mkv' }
      );
      await seedTitle(
        server.id,
        { fileSize: 31, filePath: extended },
        { fileSize: 21, filePath: '/films/Copper.Sky.Extended.720p.mkv' }
      );

      const app = await buildApp(ownerUser());
      const versions = await requestDuplicates(app, [server.id], '&kind=version');
      const duplicates = await requestDuplicates(app, [server.id]);

      expect(versions.duplicates.map((group) => group.totalStorageBytes)).toEqual([50]);
      expect(duplicates.duplicates.map((group) => group.potentialSavingsBytes)).toEqual([21]);
    });

    it('doubts an id whose files name other episodes, but not a file of several', async () => {
      const server = await createTestServer();
      const seedEpisode = async (itemIndex: number, ...files: string[]) => {
        for (const [index, file] of files.entries()) {
          await seedItem(
            {
              serverId: server.id,
              mediaType: 'episode',
              imdbId: 'tt0428108',
              grandparentTitle: 'Harbor Watch',
              parentIndex: 19,
              itemIndex,
              fileSize: itemIndex * 100 + index,
            },
            { filePath: `/shows/S01E01/${file}.mkv` }
          );
        }
      };
      await seedEpisode(4, 'Harbor Watch S19E04', 'Harbor Watch S23E04');
      await seedEpisode(5, 'Harbor Watch S19E05', 'Harbor Watch S19E04-E06');

      const app = await buildApp(ownerUser());
      const possible = await requestDuplicates(app, [server.id], '&kind=possible');
      const duplicates = await requestDuplicates(app, [server.id]);

      expect(possible.duplicates).toHaveLength(1);
      expect(possible.duplicates[0]).toMatchObject({
        doubt: 'episode',
        countedFiles: 2,
        countedBytes: 801,
        potentialSavingsBytes: 0,
      });
      expect(possible.duplicates[0]!.items[0]!.episodeNumber).toBe(4);
      expect(duplicates.duplicates).toHaveLength(1);
      expect(duplicates.duplicates[0]!.items[0]!.episodeNumber).toBe(5);
    });

    it('doubts an id whose files differ in length by more than 30%', async () => {
      const server = await createTestServer();
      await seedTitle(
        server.id,
        { fileSize: 700_000_000, minutes: 100 },
        { fileSize: 600_000_000, minutes: 140 }
      );

      const app = await buildApp(ownerUser());
      const body = await requestDuplicates(app, [server.id], '&kind=possible');

      expect(body.duplicates).toHaveLength(1);
      expect(body.duplicates[0]!.doubt).toBe('length');
      const lengths = body.duplicates[0]!.items.map((item) => item.versions[0]!.durationSeconds);
      expect(lengths.map((seconds) => Math.round(seconds! / 60)).sort()).toEqual([100, 140]);
    });

    it('counts the plays of the 4K item only, once per resumed play', async () => {
      const server = await createTestServer();
      const user = await createTestUser();
      const viewer = await createTestServerUser({ userId: user.id, serverId: server.id });
      const [uhd, lower] = await seedTitle(
        server.id,
        { fileSize: 60, videoResolution: '4k' },
        { fileSize: 20 }
      );
      const keys = await db.execute(sql`SELECT id, rating_key FROM library_items`);
      const keyOf = (id: string | undefined) =>
        String(keys.rows.find((row) => row.id === id)?.rating_key);
      const play = (id: string | undefined, durationMs: number, referenceId?: string) =>
        createTestSession({
          serverId: server.id,
          serverUserId: viewer.id,
          ratingKey: keyOf(id),
          durationMs,
          referenceId,
        });
      const first = await play(uhd, 600_000);
      await play(uhd, 600_000, first.id);
      await play(uhd, 600_000);
      await play(uhd, 5_000);
      await play(lower, 600_000);

      const app = await buildApp(ownerUser());
      const body = await requestDuplicates(app, [server.id], '&kind=version');

      expect(body.duplicates[0]!.uhd).toEqual({ bytes: 60, plays: 2 });

      // The same title was there under another key once, and nobody can tell in which quality
      const [row] = await db
        .insert(media)
        .values({
          mediaType: 'movie',
          matchKey: `movie:title:${randomUUID()}`,
          title: 'Copper Sky',
        })
        .returning({ id: media.id });
      await createTestLibraryItem({
        serverId: server.id,
        ratingKey: 'old-key',
        mediaId: row!.id,
        removedAt: new Date(),
      });
      await db.execute(sql`UPDATE library_items SET media_id = ${row!.id}`);
      await app.redis.flushall();
      const before = await requestDuplicates(app, [server.id], '&kind=version');
      await createTestSession({
        serverId: server.id,
        serverUserId: viewer.id,
        ratingKey: 'old-key',
        durationMs: 600_000,
      });
      await app.redis.flushall();
      const after = await requestDuplicates(app, [server.id], '&kind=version');

      expect(before.duplicates[0]!.uhd!.plays).toBe(2);
      expect(after.duplicates[0]!.uhd!.plays).toBeNull();
    });

    it('sorts and pages one saved list by each column', async () => {
      const server = await createTestServer();
      for (const [title, sizes] of [
        ['Winter Harbor', [90, 10]],
        ['Amber Coast', [50, 30]],
        ['The Copper Sky', [40, 20]],
      ] as const) {
        const item = await createTestLibraryItem({
          serverId: server.id,
          title,
          imdbId: `tt${randomUUID().slice(0, 8)}`,
          withoutVersion: true,
        });
        for (const fileSize of sizes) {
          await createTestLibraryItemVersion({ libraryItemId: item.id, fileSize });
        }
      }
      const app = await buildApp(ownerUser());
      const { summary } = await requestDuplicates(app, [server.id]);
      expect(summary.totalGroups).toBe(3);
      expect(summary.totalPotentialSavingsBytes).toBe(60);

      const titles = async (query: string) =>
        (await requestDuplicates(app, [server.id], query)).duplicates.map((g) => g.items[0]!.title);

      const bySize = ['Amber Coast', 'The Copper Sky', 'Winter Harbor'];
      expect(await titles('')).toEqual(bySize);
      expect(await titles('&sortBy=size&sortOrder=asc')).toEqual([...bySize].reverse());
      expect(await titles('&sortBy=title&sortOrder=desc')).toEqual([
        'Winter Harbor',
        'The Copper Sky',
        'Amber Coast',
      ]);
      expect(await titles('&sortBy=title&sortOrder=asc&pageSize=2&page=2')).toEqual([
        'Winter Harbor',
      ]);
      const pastTheEnd = await requestDuplicates(app, [server.id], '&page=5');
      expect(pastTheEnd).toMatchObject({ duplicates: [], summary, pagination: { total: 3 } });
    });
  });

  describe('fuzzy matches between films without ids', () => {
    const ASKED = { duplicate: 0, possible: 1, version: 0 };

    /** Two films of one year, and how many groups they make */
    async function groupsOf(
      ...films: { title: string; file?: string; minutes?: number | null; year?: number }[]
    ): Promise<number> {
      return (await kindsOf(...films)).duplicate;
    }

    async function kindsOf(
      ...films: { title: string; file?: string; minutes?: number | null; year?: number }[]
    ): Promise<DuplicatesResponse['summary']['groupsByKind']> {
      const server = await createTestServer();
      for (const [index, film] of films.entries()) {
        await addFilm(server.id, { fileSize: 900_000_000 - index * 1000, ...film });
      }
      const body = await requestDuplicates(await buildApp(ownerUser()), [server.id]);
      return body.summary.groupsByKind;
    }

    const addFilm = (
      serverId: string,
      film: {
        title: string;
        fileSize: number;
        file?: string;
        minutes?: number | null;
        year?: number;
      }
    ) => {
      const { title, fileSize, file = title, minutes = 60, year = 2021 } = film;
      return seedItem(
        { serverId, title, year, fileSize },
        { filePath: `/films/${file}.mkv`, minutes }
      );
    };

    it('keeps titles apart whose numbers contradict each other', async () => {
      expect(
        await groupsOf({ title: 'Baking Contest Part 211' }, { title: 'Baking Contest Part 212' })
      ).toBe(0);
      expect(
        await groupsOf({ title: 'Harbor Watch 2024-01-05' }, { title: 'Harbor Watch 2024-05-01' })
      ).toBe(0);
    });

    it.each([
      ['The Granite Pass Part 2', 'The Granite Pass Part 02'],
      ['20,000 Miles Under the Ice', '20000 Miles Under the Ice'],
      ['20,000 Miles Under the Ice', '20000 Miles Under the Ice (2021)'],
      ['Mountain Rally 12.04.2019', 'Mountain Rally 2019-04-12'],
      ['Mountain Rally 12.04.2019', 'Mountain Rally 12/04/2019 x'],
      ['The Long Road to the Granite Pass', 'The Long Road to the Granite Pass Extended'],
      ['The Long Road to the Granite Pass', 'Long Road to the Granite Pass 2021 German'],
    ])('asks about %s and %s', async (first, second) => {
      expect(await kindsOf({ title: first }, { title: second })).toEqual(ASKED);
    });

    it('does not read a second bitrate for one file size as another length', async () => {
      const server = await createTestServer();
      const film = { title: 'Copper Sky', fileSize: 900_000_000 };
      const first = await addFilm(server.id, { ...film, minutes: 50 });
      const second = await addFilm(server.id, { ...film, minutes: 100 });
      await createTestLibraryItemVersion({ libraryItemId: first, fileSize: 400_000_000 });

      const body = await requestDuplicates(await buildApp(ownerUser()), [server.id]);

      expect(body.duplicates).toHaveLength(1);
      expect(body.duplicates[0]!.items.map((item) => item.id).sort()).toEqual(
        [first, second].sort()
      );
    });

    it('still lists a film with two files of its own beside a slightly similar title', async () => {
      const server = await createTestServer();
      const lisbon = await addFilm(server.id, { title: 'Harbour Towns: Lisbon', fileSize: 700 });
      await createTestLibraryItemVersion({ libraryItemId: lisbon, fileSize: 300 });
      // 0.67 similar: a match at 60, not at the default of 70
      await addFilm(server.id, { title: 'Harbour Towns: Lyon', fileSize: 600 });

      const body = await requestDuplicates(await buildApp(ownerUser()), [server.id]);

      expect(body.duplicates).toHaveLength(1);
      expect(body.duplicates[0]!.items.map((item) => item.id)).toEqual([lisbon]);
    });

    it('asks about a program recorded twice when both recordings are on two servers', async () => {
      const [first, second] = [await createTestServer(), await createTestServer()];
      for (const server of [first, second]) {
        const title = 'Evening Hills';
        await addFilm(server.id, { title, fileSize: 200, file: 'Evening Hills 2021-03-01' });
        await addFilm(server.id, { title, fileSize: 300, file: 'Evening Hills 2021-09-11' });
      }

      const app = await buildApp(ownerUser());
      const body = await requestDuplicates(app, [first.id, second.id], '&kind=possible');

      expect(body.duplicates).toHaveLength(1);
      expect(body.duplicates[0]!.items).toHaveLength(4);
    });

    it('compares every file of a film, not only its longest', async () => {
      const server = await createTestServer();
      const title = 'Copper Sky';
      const both = await addFilm(server.id, { title, fileSize: 500_000_000, minutes: 100 });
      await createTestLibraryItemVersion({
        libraryItemId: both,
        fileSize: 700_000_000,
        bitrate: Math.round((700_000_000 * 8) / 140 / 60_000),
      });
      await addFilm(server.id, { title, fileSize: 200_000_000, minutes: 100 });

      const body = await requestDuplicates(
        await buildApp(ownerUser()),
        [server.id],
        '&kind=possible'
      );

      // The two films together, and the one whose own files differ
      const found = body.duplicates.map(({ items, doubt }) => [items.length, doubt]);
      expect(found).toEqual([
        [2, 'length'],
        [1, 'length'],
      ]);
    });

    it('keeps four similar titles in one group, and splits one that holds a contradiction', async () => {
      const server = await createTestServer();
      const similar = [
        'Silent Bridge of Vesterland',
        'Silent Bridge of Vesterland (Extended Edition)',
        'Silent Bridge of Vesterland Extended',
        'Silent Bridge of Vesterland Remastered',
      ];
      const parts = ['Part 1', 'Part 2', 'Pt. 1', 'Pt. 2'].map(
        (part) => `The Long Drought ${part}`
      );
      await insertInOrder(
        [...similar, ...parts].map((title, index) => ({
          serverId: server.id,
          title,
          year: 2015,
          fileSize: index + 1,
        }))
      );

      const body = await requestDuplicates(
        await buildApp(ownerUser()),
        [server.id],
        '&kind=possible'
      );

      const groups = body.duplicates.map((group) => group.items.map((item) => item.title).sort());
      expect(groups).toHaveLength(3);
      expect(groups).toEqual(
        expect.arrayContaining([similar, [parts[0], parts[2]], [parts[1], parts[3]]])
      );
    });

    it('makes the same groups whatever the ids are', async () => {
      const titles = [
        'The Copper Orchard',
        'The Copper Orchard Extended',
        'Copper Orchard 1080p',
        'The Copper Orchard Part 1',
        'The Copper Orchard Part 2',
        'The Copper Meadow Extended',
        'The Copper Meadow',
      ];
      const orders = [titles, [...titles].reverse(), [...titles.slice(3), ...titles.slice(0, 3)]];
      const results: string[][][] = [];
      for (const order of orders) {
        const server = await createTestServer();
        await insertInOrder(
          order.map((title) => ({
            serverId: server.id,
            title,
            year: 2021,
            fileSize: 100 + titles.indexOf(title),
          }))
        );
        const app = await buildApp(ownerUser());
        const { duplicates } = await requestDuplicates(app, [server.id], '&kind=possible');
        results.push(duplicates.map(({ items }) => items.map((item) => item.title).sort()).sort());
        await db.execute(sql`DELETE FROM library_items`);
      }

      expect(results[0]!.length).toBeGreaterThan(0);
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
    });

    it('keeps a film and a show of one name in two groups', async () => {
      const server = await createTestServer();
      for (const mediaType of ['movie', 'show'] as const) {
        for (const fileSize of [100, 60]) {
          await createTestLibraryItem({
            serverId: server.id,
            title: 'Harbor Watch',
            mediaType,
            year: 2021,
            fileSize,
          });
        }
      }

      const body = await requestDuplicates(
        await buildApp(ownerUser()),
        [server.id],
        '&kind=possible'
      );

      expect(body.duplicates).toHaveLength(2);
      for (const { items } of body.duplicates) {
        expect(new Set(items.map((item) => item.mediaType)).size).toBe(1);
      }
    });

    it('keeps the same title of two years in two groups', async () => {
      const title = 'New Year Concert';
      expect(
        await groupsOf({ title }, { title }, { title, year: 2023 }, { title, year: 2023 })
      ).toBe(2);
    });

    it('finds more than a hundred pairs and serves later pages from the saved list', async () => {
      const server = await createTestServer();
      await db.execute(sql`
        INSERT INTO library_items (server_id, library_id, rating_key, title, media_type, year, file_size)
        SELECT ${server.id}::uuid, 'films', i || '-' || copy, concat_ws(' ', 'Travel Report', NULLIF(i, 0)), 'movie', 2021, (i * 10 + copy) * 1000000000::bigint
        FROM generate_series(0, 129) i, generate_series(1, 2) copy
      `);
      await addHourLongFiles();
      const app = await buildApp(ownerUser());

      const first = await requestDuplicates(app, [server.id], '&pageSize=100');
      await db.execute(sql`DELETE FROM library_items WHERE title = 'Travel Report 129'`);
      const second = await requestDuplicates(app, [server.id], '&pageSize=100&page=2');

      expect(first.summary.totalGroups).toBe(130);
      expect(first.duplicates).toHaveLength(100);
      expect(second.summary).toEqual(first.summary);
      expect(second.duplicates).toHaveLength(30);
      const titles = [...first.duplicates, ...second.duplicates].map((g) => g.items[0]?.title);
      expect(new Set(titles).size).toBe(130);
    });
  });
});
