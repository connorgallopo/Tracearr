/**
 * Searching Browse, History, Users and People without typing accents. Only a real database can say which rows
 * the pattern and the regular expression behind it find.
 *
 * Run with: pnpm --filter @tracearr/server test:integration titleSearch
 */

import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { historyQuerySchema, type AuthUser } from '@tracearr/shared';
import {
  createTestLibraryItem,
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { media } from '../../src/db/schema.js';
import { buildCatalogPageQuery } from '../../src/routes/library/catalog.js';
import {
  buildHistoryFilterConditions,
  fetchHistoryPage,
} from '../../src/routes/sessions/history.js';
import { buildUserRosterPageQuery, buildUserRosterSql } from '../../src/routes/users/list.js';
import { normalizeTitle } from '../../src/services/library/mediaMatchKey.js';
import { queryPeopleRanked, resolvePeopleWindow } from '../../src/services/stats/peopleStats.js';
import { containsText } from '../../src/utils/listQuery.js';

const owner: AuthUser = { userId: 'owner', username: 'owner', role: 'owner', serverIds: [] };

async function finds(text: string, search: string): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT ${containsText(sql`t.text`, search)} AS found FROM (VALUES (${text}::text)) AS t(text)`);
  return (result.rows[0] as { found: boolean }).found;
}

describe('title search', () => {
  it.each([
    ['Tést', 'Test'],
    ['Tést', 'tést'],
    ['Test', 'Tést'],
    ['LES MISÉRABLES', 'miserables'],
    ['Ame\u0301lie', 'amelie'],
    ['Amélie', 'Ame\u0301lie'],
    ['Smørrebrød', 'smorrebrod'],
    ['Łódź', 'lodz'],
    ['Ελλάδα', 'ελλαδα'],
    ['Que Horas São?', 'sao?'],
    ['進撃の巨人', '巨人'],
    ['100% Wolf', '100%'],
    ['नेहा शर्मा', 'शर्मा'],
    ['สมชาย ใจดี', 'ใจดี'],
    ['田中さくら', 'さくら'],
    ['under_score', 'r_s'],
  ])('finds %s by %s', async (text, search) => {
    expect(await finds(text, search)).toBe(true);
  });

  it.each([
    ['Tést', 'tast'],
    ['Мой', 'мои'],
    ['ガンダム', 'カンタム'],
    ['1000 Wölfe', '100%'],
    ['underscore', 'r_s'],
    ['नेहा', 'नेही'],
    ['Amélie', 'a.*e'],
  ])('does not find %s by %s', async (text, search) => {
    expect(await finds(text, search)).toBe(false);
  });

  it('finds a title in Browse and its plays in History, however the accents are typed', async () => {
    const server = await createTestServer();
    // History searches names too
    const user = await createTestUser({ role: 'owner', username: 'viewer', name: 'Viewer' });
    const account = await createTestServerUser({
      userId: user.id,
      serverId: server.id,
      username: 'viewer',
    });
    for (const title of ['Tést', 'Test Pilot', 'Heat']) {
      const [row] = await db
        .insert(media)
        .values({
          mediaType: 'movie',
          matchKey: `movie:title:${title}`,
          title,
          normalizedTitle: normalizeTitle(title),
          sortTitle: normalizeTitle(title),
        })
        .returning({ id: media.id });
      await createTestLibraryItem({ serverId: server.id, title, mediaId: row!.id });
      await createTestSession({
        serverId: server.id,
        serverUserId: account.id,
        mediaType: 'movie',
        mediaTitle: title,
        state: 'stopped',
      });
    }

    for (const search of ['test', 'Tést']) {
      const page = await db.execute(
        buildCatalogPageQuery({
          type: 'movie',
          sort: 'title',
          offset: 0,
          genre: null,
          yearFrom: null,
          yearTo: null,
          searchNormalized: normalizeTitle(search),
          resolution: null,
          libraryServerId: null,
          libraryId: null,
          hdr: false,
          atmos: false,
          sizeGbMin: null,
          sizeGbMax: null,
          serverIds: undefined,
          scope: 'all',
          pageSize: 60,
        })
      );
      const browse = (page.rows as { title: string }[]).map((row) => row.title);
      expect(browse.sort(), search).toEqual(['Test Pilot', 'Tést']);

      const input = historyQuerySchema.parse({ search });
      const filters = buildHistoryFilterConditions(input, owner, 'all');
      const plays = await fetchHistoryPage({
        conditions: filters!.conditions,
        orderBy: input.orderBy,
        orderDir: input.orderDir,
        pageSize: input.pageSize,
        cursor: null,
      });
      expect(plays.map((row) => row.media_title).sort(), search).toEqual(['Test Pilot', 'Tést']);
    }
  });

  it('finds a person on Users and People by their name or an account name', async () => {
    const server = await createTestServer();
    for (const [name, username] of [
      ['José', 'one'],
      ['Ana', 'andré_1'],
      ['Joséphine', 'andrex1'],
    ] as const) {
      const user = await createTestUser({ role: 'member', username: `login ${username}`, name });
      await createTestServerUser({ userId: user.id, serverId: server.id, username });
    }

    const onUsers = async (search: string) => {
      const page = await db.execute(
        buildUserRosterPageQuery({
          roster: buildUserRosterSql({ search, includeRemoved: false }, owner),
          orderBy: 'username',
          orderDir: undefined,
          pageSize: 10,
          offset: 0,
        })
      );
      return (page.rows as { personName: string }[]).map((row) => row.personName).sort();
    };
    const onPeople = async (search: string) => {
      const { data } = await queryPeopleRanked({
        authUser: owner,
        resolvedServerIds: undefined,
        window: resolvePeopleWindow({ period: 'week' }),
        rank: 'plays',
        page: 1,
        pageSize: 10,
        search,
        includeRequests: false,
      });
      return data.map((row) => row.identityName).sort();
    };

    for (const find of [onUsers, onPeople]) {
      expect(await find('jose')).toEqual(['José', 'Joséphine']);
      expect(await find('andre_')).toEqual(['Ana']);
    }
  });

  it('takes the player name in a History filter literally', async () => {
    const server = await createTestServer();
    const user = await createTestUser({ role: 'member' });
    const account = await createTestServerUser({ userId: user.id, serverId: server.id });
    for (const playerName of ['TV_1', 'TVX1']) {
      await createTestSession({ serverId: server.id, serverUserId: account.id, playerName });
    }

    const input = historyQuerySchema.parse({ playerName: 'tv_' });
    const plays = await fetchHistoryPage({
      conditions: buildHistoryFilterConditions(input, owner, 'all')!.conditions,
      orderBy: input.orderBy,
      orderDir: input.orderDir,
      pageSize: input.pageSize,
      cursor: null,
    });
    expect(plays.map((row) => row.player_name)).toEqual(['TV_1']);
  });
});
