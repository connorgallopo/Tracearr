/**
 * User Service Integration Tests
 *
 * Tests userService functions against a real database.
 * Uses global integration test setup for database management.
 *
 * Run with: pnpm test:integration
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { db } from '../../src/db/client.js';
import { servers, serverUsers, users } from '../../src/db/schema.js';
import { syncServerUsers } from '../../src/services/sync.js';
import * as revoke from '../../src/lib/revoke.js';
import * as userService from '../../src/services/userService.js';
import {
  applyTrustChange,
  syncUserFromMediaServer,
  getServerUserByExternalId,
} from '../../src/services/userService.js';
import type { MediaUser } from '../../src/services/userService.js';

describe('userService integration tests', () => {
  let testServerId: string;

  // Create a fresh server before each test (after global reset)
  beforeEach(async () => {
    const [server] = await db
      .insert(servers)
      .values({
        name: 'Integration Test Server',
        type: 'plex',
        url: 'http://localhost:32400',
        token: 'encrypted-test-token',
      })
      .returning();

    testServerId = server.id;
  });

  describe('syncUserFromMediaServer', () => {
    it('should create a new user and server user when none exists', async () => {
      const mediaUser: MediaUser = {
        id: `ext-${randomUUID().slice(0, 8)}`,
        username: 'newuser',
        email: 'newuser@example.com',
        thumb: 'https://example.com/thumb.jpg',
        isAdmin: false,
      };

      const result = await syncUserFromMediaServer(testServerId, mediaUser);

      expect(result.created).toBe(true);
      expect(result.serverUser.externalId).toBe(mediaUser.id);
      expect(result.serverUser.username).toBe(mediaUser.username);
      expect(result.user.username).toBe(mediaUser.username);

      // Verify in database
      const dbServerUser = await getServerUserByExternalId(testServerId, mediaUser.id);
      expect(dbServerUser).not.toBeNull();
      expect(dbServerUser?.username).toBe(mediaUser.username);
    });

    it('should update existing server user when already exists', async () => {
      const externalId = `ext-${randomUUID().slice(0, 8)}`;
      const mediaUser: MediaUser = {
        id: externalId,
        username: 'originalname',
        isAdmin: false,
      };

      // First create
      const createResult = await syncUserFromMediaServer(testServerId, mediaUser);
      expect(createResult.created).toBe(true);

      // Then update with new username
      const updatedMediaUser: MediaUser = {
        id: externalId,
        username: 'updatedname',
        email: 'updated@example.com',
        isAdmin: true,
      };

      const updateResult = await syncUserFromMediaServer(testServerId, updatedMediaUser);
      expect(updateResult.created).toBe(false);
      expect(updateResult.serverUser.username).toBe('updatedname');
    });

    it.each([
      { path: 'Plex', isPlexServer: true },
      { path: 'other servers', isPlexServer: false },
    ])(
      'carries a changed account picture to the person on sync ($path)',
      async ({ isPlexServer }) => {
        const mediaUser: MediaUser = {
          id: `ext-${randomUUID().slice(0, 8)}`,
          username: 'pictured',
          thumb: 'https://example.com/old.jpg',
          isAdmin: false,
        };
        const created = await syncUserFromMediaServer(testServerId, mediaUser, { isPlexServer });

        await syncUserFromMediaServer(
          testServerId,
          { ...mediaUser, thumb: 'https://example.com/new.jpg' },
          { isPlexServer }
        );

        const [person] = await db.select().from(users).where(eq(users.id, created!.user.id));
        expect(person?.thumbnail).toBe('https://example.com/new.jpg');
      }
    );

    describe.each([
      {
        lookup: 'one user',
        sync: (user: MediaUser) =>
          syncUserFromMediaServer(testServerId, user, { isPlexServer: true }),
      },
      {
        lookup: 'the whole server',
        sync: (user: MediaUser) => syncServerUsers(testServerId, [user], { isPlexServer: true }),
      },
    ])('a stored Plex account, syncing $lookup', ({ sync }) => {
      const kids: MediaUser = { id: '900', username: 'Kids', isAdmin: false };

      async function storeAccount(values: {
        externalId: string;
        plexAccountId: string | null;
        username?: string;
      }) {
        const [person] = await db.insert(users).values({ username: 'Kids' }).returning();
        const [account] = await db
          .insert(serverUsers)
          .values({ userId: person!.id, serverId: testServerId, username: 'Kids', ...values })
          .returning();
        return account!;
      }

      const accounts = () =>
        db
          .select({
            id: serverUsers.id,
            externalId: serverUsers.externalId,
            plexAccountId: serverUsers.plexAccountId,
          })
          .from(serverUsers)
          .where(eq(serverUsers.serverId, testServerId))
          .orderBy(serverUsers.externalId);

      it("links the server's owner to its account 1 before a namesake", async () => {
        const owner = await storeAccount({
          externalId: '1',
          plexAccountId: null,
          username: 'local-name',
        });
        const namesake = await storeAccount({
          externalId: '7',
          plexAccountId: null,
          username: 'plex-name',
        });

        await sync({ id: '150', username: 'plex-name', isAdmin: true });

        expect(await accounts()).toEqual([
          { id: owner.id, externalId: '1', plexAccountId: '150' },
          { id: namesake.id, externalId: '7', plexAccountId: null },
        ]);
      });

      it('leaves account 1 to the owner whose plex.tv id it holds when another owns the server', async () => {
        const former = await storeAccount({ externalId: '1', plexAccountId: '149' });

        // A second account 1 cannot be stored, which the whole-server sync reports as an error
        await Promise.allSettled([sync({ id: '150', username: 'new-owner', isAdmin: true })]);

        expect(await accounts()).toEqual([
          { id: former.id, externalId: '1', plexAccountId: '149' },
        ]);
      });

      it('adds a second account when another plex.tv id has the username', async () => {
        const old = await storeAccount({ externalId: '500', plexAccountId: '500' });

        await sync(kids);

        expect(await accounts()).toEqual([
          { id: old.id, externalId: '500', plexAccountId: '500' },
          { id: expect.any(String), externalId: '900', plexAccountId: '900' },
        ]);
      });

      it('links one without a plex.tv id by username, past another that has one', async () => {
        await storeAccount({ externalId: '500', plexAccountId: '500' });
        const unlinked = await storeAccount({ externalId: '7', plexAccountId: null });

        await sync(kids);

        expect(await accounts()).toEqual([
          { id: expect.any(String), externalId: '500', plexAccountId: '500' },
          { id: unlinked.id, externalId: '7', plexAccountId: '900' },
        ]);
      });
    });

    it('stores a Jellyfin or Emby username that is an email as the account email only', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({
          name: 'Integration Jellyfin',
          type: 'jellyfin',
          url: 'http://localhost:8096',
          token: 'encrypted-test-token',
        })
        .returning();
      const emailId = `ext-${randomUUID().slice(0, 8)}`;
      const plainId = `ext-${randomUUID().slice(0, 8)}`;

      const created = await syncUserFromMediaServer(jellyfin!.id, {
        id: emailId,
        username: 'Mixed.Case@Example.com',
        isAdmin: false,
      });
      const plain = await syncUserFromMediaServer(jellyfin!.id, {
        id: plainId,
        username: 'no-email-here',
        isAdmin: false,
      });
      const renamed = await syncUserFromMediaServer(jellyfin!.id, {
        id: plainId,
        username: 'renamed@example.com',
        isAdmin: false,
      });

      expect(created.serverUser.email).toBe('mixed.case@example.com');
      expect(created.user.email).toBeNull();
      expect(plain.serverUser.email).toBeNull();
      expect(renamed.serverUser.email).toBe('renamed@example.com');
      expect(renamed.user.email).toBeNull();
    });
  });

  describe('syncServerUsers', () => {
    /** Statistics land per backend, ~1 s after it goes idle; the pool spreads one sync over several. */
    async function counters(): Promise<{ updates: number }> {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await db.execute(sql`SELECT pg_stat_force_next_flush()`);
      const result = await db.execute<{ updates: string }>(sql`
        SELECT n_tup_upd AS updates FROM pg_stat_user_tables WHERE relname = 'server_users'
      `);
      return { updates: Number(result.rows[0]!.updates) };
    }

    describe('for Plex', () => {
      const owner: MediaUser = { id: '150', username: 'Sam', email: 'sam@x.org', isAdmin: true };
      const namesake: MediaUser = { id: '777', username: 'Sam', isAdmin: false };

      async function storeAccount(
        person: Partial<typeof users.$inferInsert>,
        account: { externalId: string; plexAccountId: string | null; email?: string }
      ) {
        const [user] = await db
          .insert(users)
          .values({ username: 'Sam', ...person })
          .returning();
        const [row] = await db
          .insert(serverUsers)
          .values({
            userId: user!.id,
            serverId: testServerId,
            username: user!.username,
            ...account,
          })
          .returning();
        return row!;
      }

      const sync = (list: MediaUser[]) =>
        syncServerUsers(testServerId, list, { isPlexServer: true });

      const accounts = () =>
        db
          .select({
            id: serverUsers.id,
            userId: serverUsers.userId,
            externalId: serverUsers.externalId,
            plexAccountId: serverUsers.plexAccountId,
            removedAt: serverUsers.removedAt,
          })
          .from(serverUsers)
          .where(eq(serverUsers.serverId, testServerId))
          .orderBy(serverUsers.externalId);

      it.each([
        { order: 'the owner first', list: [owner, namesake] },
        { order: 'the namesake first', list: [namesake, owner] },
      ])(
        'gives account 1 back to the owner a namesake took it from, listing $order',
        async ({ list }) => {
          const taken = await storeAccount({}, { externalId: '1', plexAccountId: '777' });
          const revoked = vi.spyOn(revoke, 'revokeSessionsForUsers').mockResolvedValue();

          const { errors } = await sync(list);

          expect(errors).toEqual([]);
          const [first, second] = await accounts();
          expect(first).toMatchObject({ id: taken.id, externalId: '1', plexAccountId: '150' });
          expect(second).toMatchObject({ externalId: '777', plexAccountId: '777' });
          expect(second!.userId).not.toBe(taken.userId);
          expect(revoked).toHaveBeenCalledWith([taken.userId]);
          expect(await accounts()).toHaveLength(2);
          expect((await sync(list)).errors).toEqual([]);
          expect(await accounts()).toEqual([first, second]);
          revoked.mockRestore();
        }
      );

      it('gives account 1 to the owner of its name when the server no longer lists its plex.tv id', async () => {
        const stored = await storeAccount(
          { email: 'old-address@x.org' },
          { externalId: '1', plexAccountId: '149', email: 'old-address@x.org' }
        );
        await db
          .update(serverUsers)
          .set({ removedAt: new Date() })
          .where(eq(serverUsers.id, stored.id));
        const revoked = vi.spyOn(revoke, 'revokeSessionsForUsers').mockResolvedValue();

        const { errors } = await sync([owner]);

        expect(errors).toEqual([]);
        expect(await accounts()).toMatchObject([
          { id: stored.id, externalId: '1', plexAccountId: '150', removedAt: null },
        ]);
        expect(revoked).toHaveBeenCalledWith([stored.userId]);
        revoked.mockRestore();
      });

      it.each([
        { who: 'of another name who has left', name: 'Alex', listed: false },
        { who: 'of another name who still has access', name: 'Alex', listed: true },
        { who: 'of the same name who still has access', name: 'Sam', listed: true },
      ])('leaves account 1 to a former owner $who', async ({ name, listed }) => {
        const former = await storeAccount(
          { username: name, email: 'former@x.org' },
          { externalId: '1', plexAccountId: '777', email: 'former@x.org' }
        );
        const revoked = vi.spyOn(revoke, 'revokeSessionsForUsers').mockResolvedValue();

        await sync(
          listed ? [owner, { ...namesake, username: name, email: 'former@x.org' }] : [owner]
        );

        expect(await accounts()).toMatchObject([{ id: former.id, plexAccountId: '777' }]);
        expect(revoked).not.toHaveBeenCalled();
        revoked.mockRestore();
      });

      const returned: MediaUser = {
        id: '901',
        username: 'Kim',
        email: 'kim@x.org',
        isAdmin: false,
      };
      const kim = { username: 'Kim', email: 'kim@x.org' };

      it('links a person who registered again with the same name and email', async () => {
        const old = await storeAccount(kim, {
          externalId: '900',
          plexAccountId: '900',
          email: 'kim@x.org',
        });
        await db
          .update(serverUsers)
          .set({ removedAt: new Date() })
          .where(eq(serverUsers.id, old.id));

        const { errors, restored } = await sync([owner, returned]);

        expect(errors).toEqual([]);
        expect(restored).toBe(1);
        expect(await accounts()).toMatchObject([
          { externalId: '1' },
          { id: old.id, externalId: '900', plexAccountId: '901', removedAt: null },
        ]);
      });

      it.each([
        { why: 'the old account is still on the server', listed: true, name: 'Kim' },
        { why: 'the name is another one', listed: false, name: 'Kimberly' },
      ])('adds an account under a new person when $why', async ({ listed, name }) => {
        const old = await storeAccount(kim, {
          externalId: '900',
          plexAccountId: '900',
          email: 'kim@x.org',
        });
        const list = [owner, { ...returned, username: name }];
        if (listed) list.push({ ...returned, id: '900' });

        const { errors } = await sync(list);

        expect(errors).toEqual([]);
        const [, first, second] = await accounts();
        expect(first).toMatchObject({ id: old.id, plexAccountId: '900' });
        expect(second).toMatchObject({ externalId: '901', plexAccountId: '901' });
        expect(second!.userId).not.toBe(old.userId);
        const [person] = await db.select().from(users).where(eq(users.id, second!.userId));
        expect(person).toMatchObject({ username: name, email: null });
        expect((await sync(list)).errors).toEqual([]);
        expect(await accounts()).toHaveLength(3);
      });
    });

    it('a second sync of unchanged accounts writes no server_users rows', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({
          name: 'Sync Jellyfin',
          type: 'jellyfin',
          url: 'http://localhost:8096',
          token: 'encrypted-test-token',
        })
        .returning();
      const mediaUsers: MediaUser[] = Array.from({ length: 50 }, (_, i) => ({
        id: `jf-${i}`,
        username: `viewer${i}`,
        isAdmin: i === 0,
        sharedLibraries: i % 2 === 0 ? ['b', 'a'] : undefined,
        lastActivityAt: new Date(Date.UTC(2026, 0, 1 + i)),
      }));

      const first = await syncServerUsers(jellyfin!.id, mediaUsers);
      expect(first.added).toBe(50);
      const before = await counters();

      const queries = vi.spyOn(pg.Client.prototype, 'query');
      const second = await syncServerUsers(jellyfin!.id, mediaUsers);
      const statements = queries.mock.calls.length;
      queries.mockRestore();
      const after = await counters();

      expect(second).toMatchObject({ added: 0, updated: 50, removed: 0, errors: [] });
      expect(after.updates - before.updates).toBe(0);
      // Statements on the sync's own connections; per-account statements would put 50 or more here.
      expect(statements).toBeLessThan(15);
    });

    it('writes an account whose activity advanced and restates its identity', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({ name: 'Sync Jellyfin', type: 'jellyfin', url: 'http://jf', token: 't' })
        .returning();
      const seen = new Date(Date.UTC(2026, 0, 1));
      const later = new Date(Date.UTC(2026, 5, 1));
      const viewers: MediaUser[] = ['a', 'b'].map((id) => ({
        id,
        username: `viewer-${id}`,
        isAdmin: false,
        lastActivityAt: seen,
      }));
      await syncServerUsers(jellyfin!.id, viewers);

      const second = await syncServerUsers(jellyfin!.id, [
        { ...viewers[0]!, lastActivityAt: later },
        viewers[1]!,
      ]);

      expect(second).toMatchObject({ updated: 2, errors: [] });
      const rows = await db
        .select({ externalId: serverUsers.externalId, identityActivity: users.lastActivityAt })
        .from(serverUsers)
        .innerJoin(users, eq(users.id, serverUsers.userId))
        .where(eq(serverUsers.serverId, jellyfin!.id))
        .orderBy(serverUsers.externalId);
      expect(rows).toEqual([
        { externalId: 'a', identityActivity: later },
        { externalId: 'b', identityActivity: seen },
      ]);
    });

    it('keeps the account writes when the identity recount after them fails', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({ name: 'Sync Jellyfin', type: 'jellyfin', url: 'http://jf', token: 't' })
        .returning();
      const viewer: MediaUser = {
        id: 'a',
        username: 'viewer-a',
        isAdmin: false,
        lastActivityAt: new Date(Date.UTC(2026, 0, 1)),
      };
      await syncServerUsers(jellyfin!.id, [viewer]);
      const later = new Date(Date.UTC(2026, 5, 1));
      const recount = vi
        .spyOn(userService, 'recomputeIdentityAggregates')
        .mockRejectedValueOnce(new Error('deadlock detected'));

      const second = await syncServerUsers(jellyfin!.id, [
        { ...viewer, username: 'viewer-renamed', lastActivityAt: later },
      ]);
      recount.mockRestore();

      expect(second.updated).toBe(1);
      expect(second.errors).toEqual(['Failed to recount 1 identities: deadlock detected']);
      const [row] = await db
        .select({ username: serverUsers.username, lastActivityAt: serverUsers.lastActivityAt })
        .from(serverUsers)
        .where(eq(serverUsers.serverId, jellyfin!.id));
      expect(row).toEqual({ username: 'viewer-renamed', lastActivityAt: later });
    });

    it('never moves activity back when the stored value advanced after the accounts loaded', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({ name: 'Sync Jellyfin', type: 'jellyfin', url: 'http://jf', token: 't' })
        .returning();
      const viewer: MediaUser = {
        id: 'a',
        username: 'viewer-a',
        isAdmin: false,
        lastActivityAt: new Date(Date.UTC(2026, 0, 1)),
      };
      await syncServerUsers(jellyfin!.id, [viewer]);
      const reported = new Date(Date.UTC(2026, 3, 1));
      const played = new Date(Date.UTC(2026, 5, 1));
      const load = userService.loadServerAccounts;
      const loads = vi
        .spyOn(userService, 'loadServerAccounts')
        .mockImplementationOnce(async (serverId) => {
          const accounts = await load(serverId);
          await db
            .update(serverUsers)
            .set({ lastActivityAt: played })
            .where(eq(serverUsers.serverId, serverId));
          return accounts;
        });

      const second = await syncServerUsers(jellyfin!.id, [{ ...viewer, lastActivityAt: reported }]);
      loads.mockRestore();

      expect(second.errors).toEqual([]);
      const [row] = await db
        .select({ lastActivityAt: serverUsers.lastActivityAt })
        .from(serverUsers)
        .where(eq(serverUsers.serverId, jellyfin!.id));
      expect(row?.lastActivityAt).toEqual(played);
    });

    it('runs two syncs of one server one after the other, creating each account once', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({ name: 'Sync Jellyfin', type: 'jellyfin', url: 'http://jf', token: 't' })
        .returning();
      // More than one commit batch, so the lock has to hold across a commit.
      const viewers: MediaUser[] = Array.from({ length: 260 }, (_, i) => ({
        id: `new-${i}`,
        username: `newcomer${i}`,
        isAdmin: false,
      }));

      const [first, second] = await Promise.all([
        syncServerUsers(jellyfin!.id, viewers),
        syncServerUsers(jellyfin!.id, viewers),
      ]);

      expect([first.errors, second.errors]).toEqual([[], []]);
      expect([first.added + second.added, first.updated + second.updated]).toEqual([260, 260]);
      const rows = await db
        .select({ externalId: serverUsers.externalId, userId: serverUsers.userId })
        .from(serverUsers)
        .where(eq(serverUsers.serverId, jellyfin!.id));
      expect(rows.map((r) => r.externalId).sort()).toEqual(viewers.map((v) => v.id).sort());
      expect(new Set(rows.map((r) => r.userId)).size).toBe(260);
    });

    it('recounts and revokes a committed batch when a later batch fails to commit', async () => {
      const [jellyfin] = await db
        .insert(servers)
        .values({ name: 'Sync Jellyfin', type: 'jellyfin', url: 'http://jf', token: 't' })
        .returning();
      const seen = new Date(Date.UTC(2026, 0, 1));
      const viewers: MediaUser[] = Array.from({ length: 260 }, (_, i) => ({
        id: `v-${i}`,
        username: `viewer${i}`,
        isAdmin: false,
        lastActivityAt: seen,
      }));
      await syncServerUsers(jellyfin!.id, viewers);
      const later = new Date(Date.UTC(2026, 5, 1));
      const changed = viewers.map((v, i) => {
        if (i === 0) return { ...v, isDisabled: true, lastActivityAt: later };
        if (i === 255) return { ...v, username: 'renamed-in-second-batch' };
        return v;
      });
      const revoked = vi.spyOn(revoke, 'revokeSessionsForServerUsers').mockResolvedValue();
      const query = pg.Client.prototype.query;
      let commits = 0;
      const failing = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        if (args[0] === 'COMMIT' && ++commits === 2) {
          return Promise.reject(new Error('connection lost'));
        }
        return (query as (...a: unknown[]) => unknown).apply(this, args);
      } as never);

      const synced = syncServerUsers(jellyfin!.id, changed);
      await expect(synced).rejects.toThrow('connection lost');
      failing.mockRestore();
      const revokedIds = revoked.mock.calls.flatMap(([ids]) => ids);
      revoked.mockRestore();

      const rows = await db
        .select({
          id: serverUsers.id,
          externalId: serverUsers.externalId,
          username: serverUsers.username,
          identityActivity: users.lastActivityAt,
        })
        .from(serverUsers)
        .innerJoin(users, eq(users.id, serverUsers.userId))
        .where(eq(serverUsers.serverId, jellyfin!.id));
      const first = rows.find((r) => r.externalId === 'v-0');
      expect(first?.identityActivity).toEqual(later);
      expect(revokedIds).toEqual([first?.id]);
      expect(rows.find((r) => r.externalId === 'v-255')?.username).toBe('viewer255');
    });
  });

  describe('applyTrustChange', () => {
    /** A fresh account on the test server, at the trust score the case needs. */
    async function account(trustScore: number): Promise<string> {
      const synced = await syncUserFromMediaServer(testServerId, {
        id: `trust-${randomUUID().slice(0, 8)}`,
        username: 'trustuser',
        isAdmin: false,
      });
      if (!synced) throw new Error('account was not created');
      const applied = await applyTrustChange(synced.serverUser.id, {
        mode: 'set',
        value: trustScore,
      });
      if (!applied) throw new Error('seed write found no row');
      return synced.serverUser.id;
    }

    it('returns the score the write replaced alongside the one it wrote', async () => {
      const id = await account(90);

      const applied = await applyTrustChange(id, { mode: 'adjust', amount: -15 });

      expect(applied?.previous).toBe(90);
      expect(applied?.serverUser.trustScore).toBe(75);
      expect(applied?.serverUser.id).toBe(id);
      expect(applied?.serverUser.serverId).toBe(testServerId);
    });

    it.each([
      ['adjust', { mode: 'adjust', amount: -50 } as const, 20, 0],
      ['adjust', { mode: 'adjust', amount: 50 } as const, 80, 100],
      ['set', { mode: 'set', value: -10 } as const, 50, 0],
      ['set', { mode: 'set', value: 500 } as const, 50, 100],
    ])('a %s past the ends clamps to 0-100', async (_mode, change, from, expected) => {
      const id = await account(from);

      const applied = await applyTrustChange(id, change);

      expect(applied?.previous).toBe(from);
      expect(applied?.serverUser.trustScore).toBe(expected);
    });

    it('resets to the baseline and reports no move when it was already there', async () => {
      const id = await account(100);

      const applied = await applyTrustChange(id, { mode: 'reset' });

      // previous === next is what tells the producer this write announced nothing.
      expect(applied?.previous).toBe(100);
      expect(applied?.serverUser.trustScore).toBe(100);
    });

    it('returns null for an account that is not there', async () => {
      expect(await applyTrustChange(randomUUID(), { mode: 'reset' })).toBeNull();
    });
  });
});
