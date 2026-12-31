/**
 * Whose plays a Tautulli import stores: the Plex owner, whose account is 1 on the server and a
 * plex.tv id in Tautulli, a person the user sync could not store, and one who has left.
 *
 * Run with: pnpm --filter @tracearr/server test:integration tautulliPeople
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { servers, serverUsers, sessions, users } from '../../src/db/schema.js';
import { PlexClient, type MediaUser } from '../../src/services/mediaServer/index.js';
import { setSettings } from '../../src/services/settings.js';
import { syncServer } from '../../src/services/sync.js';
import { TautulliService } from '../../src/services/tautulli.js';

const PMS_ID = 'pms-this-server';
const OWNER: MediaUser = {
  id: '150112024',
  username: 'plex-owner',
  email: 'owner@example.com',
  isAdmin: true,
};
const FRIEND: MediaUser = { id: '9001', username: 'friend', isAdmin: false };

function historyRow(id: number, userId: number, user: string, started: string) {
  const at = Date.parse(started) / 1000;
  return {
    reference_id: id,
    row_id: id,
    id,
    date: at,
    started: at,
    stopped: at + 3600,
    duration: 3600,
    play_duration: 3600,
    paused_counter: 0,
    user_id: userId,
    user,
    friendly_name: `${user} at home`,
    user_thumb: null,
    platform: 'Roku',
    product: 'Plex for Roku',
    player: 'Den',
    ip_address: '192.168.1.20',
    live: 0,
    machine_id: 'roku-1',
    location: 'lan',
    secure: 1,
    relayed: 0,
    media_type: 'movie',
    rating_key: 100 + id,
    parent_rating_key: '',
    grandparent_rating_key: '',
    full_title: 'Arrival',
    title: 'Arrival',
    parent_title: '',
    grandparent_title: '',
    original_title: '',
    year: 2016,
    media_index: '',
    parent_media_index: '',
    thumb: '',
    originally_available_at: '',
    guid: '',
    transcode_decision: 'direct play',
    percent_complete: 90,
    watched_status: 1,
    group_count: 1,
    group_ids: String(id),
    state: null,
    session_key: null,
  };
}

/** Newest first, as Tautulli lists them */
const HISTORY = [
  historyRow(5, 555, 'gone', '2024-05-05T18:00:00Z'),
  historyRow(4, Number(FRIEND.id), 'friend', '2024-05-04T18:00:00Z'),
  historyRow(3, 555, 'gone', '2024-05-03T18:00:00Z'),
  historyRow(2, Number(OWNER.id), 'plex-owner', '2024-05-02T18:00:00Z'),
];

function answer(url: string): unknown {
  const params = new URL(url).searchParams;
  switch (params.get('cmd')) {
    case null:
      return { MediaContainer: { machineIdentifier: PMS_ID } };
    case 'get_server_info':
      return { response: { result: 'success', data: { pms_identifier: PMS_ID } } };
    case 'get_history': {
      const start = Number(params.get('start'));
      return {
        response: {
          result: 'success',
          message: null,
          data: {
            recordsFiltered: HISTORY.length,
            recordsTotal: HISTORY.length,
            data: HISTORY.slice(start, start + Number(params.get('length'))),
            draw: 1,
            filter_duration: '',
            total_duration: '',
          },
        },
      };
    }
    case 'get_users':
      return { response: { result: 'success', message: null, data: [] } };
    default:
      return { response: { result: 'success' } };
  }
}

let serverId: string;

function accounts() {
  return db
    .select({
      id: serverUsers.id,
      externalId: serverUsers.externalId,
      plexAccountId: serverUsers.plexAccountId,
      removedAt: serverUsers.removedAt,
    })
    .from(serverUsers)
    .where(eq(serverUsers.serverId, serverId))
    .orderBy(asc(serverUsers.externalId));
}

/** The plays' Tautulli ids by the external id of the account they are stored under */
async function playsByAccount() {
  const rows = await db
    .select({ account: serverUsers.externalId, play: sessions.externalSessionId })
    .from(sessions)
    .innerJoin(serverUsers, eq(serverUsers.id, sessions.serverUserId))
    .where(eq(sessions.serverId, serverId))
    .orderBy(asc(sessions.startedAt));
  return Object.fromEntries(
    [...Map.groupBy(rows, (row) => row.account)].map(([account, plays]) => [
      account,
      plays.map((row) => row.play),
    ])
  );
}

beforeEach(async () => {
  serverId = (await createTestServer({ type: 'plex' })).id;
  await db.update(servers).set({ machineIdentifier: PMS_ID }).where(eq(servers.id, serverId));
  // The poller met the owner before the first sync: account 1, by its name on the server
  const [person] = await db.insert(users).values({ username: 'local-owner' }).returning();
  await db.insert(serverUsers).values({
    userId: person!.id,
    serverId,
    externalId: '1',
    username: 'local-owner',
  });
  await setSettings({ tautulliUrl: 'http://tautulli.test:8181', tautulliApiKey: 'key' });
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string | URL) => Promise.resolve(Response.json(answer(String(url)))))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a Tautulli import', () => {
  it("stores the owner's plays under account 1 and a departed person's under one removed account", async () => {
    vi.spyOn(PlexClient, 'getAllUsersWithLibraries').mockResolvedValue([OWNER, FRIEND]);

    const result = await TautulliService.importHistory(serverId);
    await syncServer(serverId, { syncUsers: true, syncLibraries: false });

    expect(result).toMatchObject({ imported: 4, departedAccounts: 1, skippedUsers: undefined });
    expect(await accounts()).toEqual([
      { id: expect.any(String), externalId: '1', plexAccountId: OWNER.id, removedAt: null },
      {
        id: expect.any(String),
        externalId: '555',
        plexAccountId: '555',
        removedAt: expect.any(Date),
      },
      { id: expect.any(String), externalId: '9001', plexAccountId: '9001', removedAt: null },
    ]);
    expect(await playsByAccount()).toEqual({ '1': ['2'], '555': ['3', '5'], '9001': ['4'] });
  });

  it('gives a departed person the dates of their first and last play', async () => {
    vi.spyOn(PlexClient, 'getAllUsersWithLibraries').mockResolvedValue([OWNER, FRIEND]);

    await TautulliService.importHistory(serverId);

    const [person] = await db
      .select({ joined: users.firstJoinedAt, active: users.lastActivityAt })
      .from(users)
      .innerJoin(serverUsers, eq(serverUsers.userId, users.id))
      .where(eq(serverUsers.externalId, '555'));
    expect(person).toEqual({
      joined: new Date('2024-05-03T18:00:00Z'),
      active: new Date('2024-05-05T19:00:00Z'),
    });
  });

  it('skips and reports a person the server lists but the sync could not store', async () => {
    // Account 1 is a former owner's, so there is no room for the account of the present one
    await db
      .update(serverUsers)
      .set({ plexAccountId: '149' })
      .where(eq(serverUsers.serverId, serverId));
    vi.spyOn(PlexClient, 'getAllUsersWithLibraries').mockResolvedValue([OWNER, FRIEND]);

    const result = await TautulliService.importHistory(serverId);

    expect(result).toMatchObject({ imported: 3, departedAccounts: 1 });
    expect(result.skippedUsers).toEqual([
      { tautulliUserId: Number(OWNER.id), username: expect.any(String), recordCount: 1 },
    ]);
    expect(result.message).not.toContain('not added');
    expect((await accounts()).map((account) => account.externalId)).toEqual(['1', '555', '9001']);
  });
});
