/**
 * topWatched used to pick server_id, rating_key, and thumb_path with three
 * independent MAX()s alongside the play count, so a title streamed on two
 * servers could mix identity columns from different sessions and point the
 * newsletter's deep link at the wrong server. Those three columns now come
 * from one row: a library copy of the title, or its most recent counted session
 * inside the window. Titles are told apart as Library > Most watched does.
 *
 * Run with: pnpm --filter @tracearr/server test:integration topContent
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { seedBasicOwner } from '@tracearr/test-utils';
import {
  buildSession,
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems, media, servers, sessions } from '../../src/db/schema.js';
import { buildTopContentQuery } from '../../src/routes/library/topContent.js';
import { topWatched } from '../../src/services/stats/topContent.js';

const START = new Date('2026-08-26T00:00:00Z');
const END = new Date('2026-09-02T00:00:00Z');
const older = new Date('2026-08-28T00:00:00Z');
const newer = new Date('2026-08-30T00:00:00Z');
const HOUR = 3_600_000;

describe('topWatched', () => {
  let serverAId: string;
  let serverBId: string;
  let serverUserAId: string;

  beforeEach(async () => {
    const ownerA = await seedBasicOwner();
    serverAId = ownerA.serverId;
    serverUserAId = ownerA.serverUserId;

    const serverB = await createTestServer({ type: 'jellyfin' });
    const userB = await createTestUser();
    const serverUserB = await createTestServerUser({ serverId: serverB.id, userId: userB.id });
    serverBId = serverB.id;

    await db.insert(sessions).values([
      // Older play of the shared title, on server A.
      buildSession({
        serverId: serverAId,
        serverUserId: ownerA.serverUserId,
        mediaTitle: 'Shared Movie',
        ratingKey: 'a-1',
        thumbPath: '/thumb/a-1',
        startedAt: older,
        lastSeenAt: older,
        durationMs: HOUR,
      }),
      // Newer play of the same title, on server B: this session should win
      // the identity columns, not an independent MAX() per column.
      buildSession({
        serverId: serverBId,
        serverUserId: serverUserB.id,
        mediaTitle: 'Shared Movie',
        ratingKey: 'b-9',
        thumbPath: '/thumb/b-9',
        startedAt: newer,
        lastSeenAt: newer,
        durationMs: HOUR,
      }),
      // A second movie, only ever played on server A.
      buildSession({
        serverId: serverAId,
        serverUserId: ownerA.serverUserId,
        mediaTitle: 'Solo Movie',
        ratingKey: 'a-2',
        thumbPath: '/thumb/a-2',
        startedAt: older,
        lastSeenAt: older,
        durationMs: HOUR,
      }),
    ]);
  });

  it('takes server_id, rating_key, and thumb_path from the most recent session in scope', async () => {
    const { movies } = await topWatched({
      start: START,
      end: END,
      serverIds: [],
      libraries: [],
      limit: 10,
    });
    expect(movies).toHaveLength(2);
    expect(movies[0]).toMatchObject({
      title: 'Shared Movie',
      plays: 2,
      serverId: serverBId,
      ratingKey: 'b-9',
      thumbPath: '/thumb/b-9',
    });
    expect(movies[1]).toMatchObject({
      title: 'Solo Movie',
      plays: 1,
      serverId: serverAId,
      ratingKey: 'a-2',
    });
  });

  it('applies server scope to both the play count and the identity columns', async () => {
    const { movies } = await topWatched({
      start: START,
      end: END,
      serverIds: [serverAId],
      libraries: [],
      limit: 10,
    });
    expect(movies).toHaveLength(2);
    expect(movies.every((m) => m.serverId === serverAId)).toBe(true);
    const shared = movies.find((m) => m.title === 'Shared Movie');
    expect(shared).toMatchObject({ plays: 1, serverId: serverAId, ratingKey: 'a-1' });
  });

  it('scopes plays by the server and library pair, not the bare library id', async () => {
    await db.insert(libraryItems).values([
      {
        serverId: serverAId,
        libraryId: '1',
        ratingKey: 'a-1',
        title: 'Shared Movie',
        mediaType: 'movie',
      },
      {
        serverId: serverBId,
        libraryId: '1',
        ratingKey: 'b-9',
        title: 'Shared Movie',
        mediaType: 'movie',
      },
    ]);
    const { movies } = await topWatched({
      start: START,
      end: END,
      serverIds: [],
      libraries: [{ serverId: serverBId, libraryId: '1' }],
      limit: 10,
    });
    expect(movies).toEqual([
      expect.objectContaining({
        title: 'Shared Movie',
        plays: 1,
        serverId: serverBId,
        ratingKey: 'b-9',
      }),
    ]);
  });

  it('counts only plays that reach the counted threshold', async () => {
    await db.insert(sessions).values([
      buildSession({
        serverId: serverAId,
        serverUserId: serverUserAId,
        mediaTitle: 'Solo Movie',
        ratingKey: 'a-2',
        startedAt: newer,
        lastSeenAt: newer,
        durationMs: 60_000,
      }),
      buildSession({
        serverId: serverAId,
        serverUserId: serverUserAId,
        mediaTitle: 'Brief Movie',
        ratingKey: 'a-3',
        startedAt: newer,
        lastSeenAt: newer,
        durationMs: 60_000,
      }),
    ]);
    const { movies } = await topWatched({
      start: START,
      end: END,
      serverIds: [],
      libraries: [],
      limit: 10,
    });
    expect(movies.find((m) => m.title === 'Solo Movie')).toMatchObject({
      plays: 1,
      ratingKey: 'a-2',
    });
    expect(movies.find((m) => m.title === 'Brief Movie')).toBeUndefined();
  });
});

describe('topWatched by title', () => {
  const at = new Date('2026-08-30T12:00:00Z');
  let first: { id: string };
  let second: { id: string };
  let accounts: Map<string, string>;

  beforeEach(async () => {
    first = await createTestServer({ type: 'plex' });
    second = await createTestServer({ type: 'jellyfin' });
    const user = await createTestUser();
    accounts = new Map();
    for (const { id } of [first, second]) {
      const account = await createTestServerUser({ serverId: id, userId: user.id });
      accounts.set(id, account.id);
    }
  });

  async function title(
    mediaType: 'movie' | 'show',
    name: string,
    year: number,
    mergedInto?: string
  ) {
    const [row] = await db
      .insert(media)
      .values({
        mediaType,
        matchKey: crypto.randomUUID(),
        title: name,
        year,
        mergedIntoId: mergedInto,
      })
      .returning({ id: media.id });
    return row!.id;
  }

  const copy = (
    server: { id: string },
    mediaType: 'movie' | 'show' | 'episode',
    ratingKey: string,
    fields: Partial<typeof libraryItems.$inferInsert> & { title: string }
  ) =>
    db.insert(libraryItems).values({
      serverId: server.id,
      libraryId: '1',
      ratingKey,
      mediaType,
      thumbPath: `/library/${ratingKey}`,
      ...fields,
    });

  const play = (
    server: { id: string },
    plays: number,
    fields: Partial<typeof sessions.$inferInsert>
  ) =>
    db.insert(sessions).values(
      Array.from({ length: plays }, () => ({
        ...buildSession({ serverId: server.id, serverUserId: accounts.get(server.id)! }),
        startedAt: at,
        lastSeenAt: at,
        durationMs: HOUR,
        thumbPath: '/played',
        ...fields,
      }))
    );

  const top = (scope: Partial<Parameters<typeof topWatched>[0]> = {}) =>
    topWatched({ start: START, end: END, serverIds: [], libraries: [], limit: 10, ...scope });

  it('lists a remake apart, a renamed or merged title once, and agrees with Most watched', async () => {
    const dune1984 = await title('movie', 'Dune', 1984);
    const dune2021 = await title('movie', 'Dune', 2021);
    const seven = await title('movie', 'Seven', 1995);
    const alias = await title('movie', 'Se7en', 1995, seven);
    await copy(first, 'movie', 'd84', { title: 'Dune', year: 1984, mediaId: dune1984 });
    await copy(first, 'movie', 'd21', { title: 'Dune', year: 2021, mediaId: dune2021 });
    await copy(first, 'movie', 's1', {
      title: 'Seven',
      year: 1995,
      mediaId: seven,
      createdAt: new Date('2020-01-01T00:00:00Z'),
    });
    await copy(second, 'movie', 's2', { title: 'Se7en', year: 1995, mediaId: seven });
    await play(first, 3, { mediaTitle: 'Dune', year: 1984, mediaId: dune1984, ratingKey: 'd84' });
    await play(first, 5, { mediaTitle: 'Dune', year: 2021, mediaId: dune2021, ratingKey: 'd21' });
    await play(first, 1, { mediaTitle: 'Seven', year: 1995, mediaId: seven, ratingKey: 's1' });
    await play(second, 1, { mediaTitle: 'Se7en', year: 1995, mediaId: alias, ratingKey: 's2' });
    await db.execute(
      sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
    );

    const { movies } = await top();
    expect(movies).toEqual([
      {
        title: 'Dune',
        year: 2021,
        plays: 5,
        serverId: first.id,
        ratingKey: 'd21',
        thumbPath: '/library/d21',
      },
      expect.objectContaining({ title: 'Dune', year: 1984, plays: 3, ratingKey: 'd84' }),
      expect.objectContaining({ title: 'Seven', year: 1995, plays: 2, ratingKey: 's1' }),
    ]);

    const mostWatched = await db.execute(
      buildTopContentQuery('movie', {
        window: { startDate: START, endDate: END },
        serverIds: undefined,
        sortBy: 'plays',
        sortOrder: 'desc',
        limit: 10,
        offset: 0,
      })
    );
    expect(
      mostWatched.rows.map((row) => [row.title, row.year, Number(row.total_plays), row.thumb_path])
    ).toEqual(movies.map((row) => [row.title, row.year, row.plays, row.thumbPath]));
  });

  it('counts a play without a media id for the title of its name and year, or by name alone', async () => {
    const dune2021 = await title('movie', 'Dune', 2021);
    const wire = await title('show', 'The Wire', 2002);
    await play(first, 2, { mediaTitle: 'Dune', year: 2021, mediaId: dune2021 });
    await play(first, 1, { mediaTitle: 'dune', year: 2021 });
    await play(first, 1, { mediaTitle: 'Dune', year: 1984 });
    const episode = { mediaType: 'episode' as const, mediaTitle: 'Pilot' };
    await play(first, 2, {
      ...episode,
      grandparentTitle: 'The Wire',
      year: 2003,
      showMediaId: wire,
    });
    await play(first, 1, { ...episode, grandparentTitle: 'The Wire', year: 2004 });
    await play(first, 1, { ...episode, grandparentTitle: 'Lost', year: 2005 });

    const { movies, shows } = await top();
    expect(movies.map((row) => [row.title, row.year, row.plays])).toEqual([
      ['Dune', 2021, 3],
      ['Dune', 1984, 1],
    ]);
    expect(shows.map((row) => [row.title, row.year, row.plays])).toEqual([
      ['The Wire', 2002, 3],
      ['Lost', null, 1],
    ]);
  });

  it('links to a copy in scope that a live server still has, or else to what was played', async () => {
    const heat = await title('movie', 'Heat', 1995);
    await copy(first, 'movie', 'old', { title: 'Heat', mediaId: heat, removedAt: at });
    await copy(first, 'movie', 'new', { title: 'Heat', mediaId: heat, libraryId: '4k' });
    await copy(second, 'movie', 'other', {
      title: 'Heat (1995)',
      mediaId: heat,
      createdAt: new Date('2020-01-01T00:00:00Z'),
    });
    await play(first, 1, { mediaTitle: 'Heat', mediaId: heat, ratingKey: 'old' });
    const linked = async (scope?: Parameters<typeof top>[0]) => {
      const [movie] = (await top(scope)).movies;
      return [movie?.title, movie?.serverId, movie?.ratingKey, movie?.thumbPath];
    };

    expect(await linked()).toEqual(['Heat (1995)', second.id, 'other', '/library/other']);
    expect(await linked({ serverIds: [first.id] })).toEqual([
      'Heat',
      first.id,
      'new',
      '/library/new',
    ]);
    expect(await linked({ libraries: [{ serverId: first.id, libraryId: '1' }] })).toEqual([
      'Heat',
      first.id,
      'old',
      '/played',
    ]);
    await db.update(servers).set({ historicalAt: at }).where(eq(servers.id, second.id));
    expect(await linked()).toEqual(['Heat', first.id, 'new', '/library/new']);
  });

  it("takes the last play's image for a copy without one, from the same server only", async () => {
    const heat = await title('movie', 'Heat', 1995);
    await copy(first, 'movie', 'h1', { title: 'Heat', mediaId: heat, thumbPath: null });
    await play(first, 1, { mediaTitle: 'Heat', mediaId: heat, ratingKey: 'h1' });
    const poster = async () => (await top()).movies[0]?.thumbPath;

    expect(await poster()).toBe('/played');
    await db.update(libraryItems).set({ thumbPath: '/Items/h1/Images/Primary' });
    expect(await poster()).toBe('/played');
    await play(second, 1, {
      mediaTitle: 'Heat',
      mediaId: heat,
      startedAt: new Date(at.getTime() + HOUR),
    });
    expect(await poster()).toBe('/Items/h1/Images/Primary');
  });
});
