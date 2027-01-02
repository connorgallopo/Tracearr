/**
 * Packed plays: chunks that an earlier release packed by account are packed by server in the
 * background, and the old plays of a combined account follow it a chunk at a time. Neither may lose,
 * double or change a play, and the person has all of them at any moment.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playHistoryPacking
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import type { Redis } from 'ioredis';
import type { AuthUser } from '@tracearr/shared';
import {
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import { serverUsers } from '../../src/db/schema.js';
import {
  newPlaysPackByServer,
  packNewPlaysByServer,
  packedSessionChunks,
  unpackSessionChunk,
} from '../../src/db/sessionPacking.js';
import { workStretch } from '../../src/jobs/playHistoryPacking.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { sessionRoutes } from '../../src/routes/sessions/index.js';
import { deleteServer } from '../../src/services/serverDelete.js';
import { mergeUsers, splitServerUser } from '../../src/services/mergeService.js';
import { compressSessionChunks } from '../../src/test/compressChunks.js';

// The disk of the test database is as full as the suites before left it
vi.mock('../../src/services/restoreDatabase.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/restoreDatabase.js')>()),
  freeBytesOnServer: async () => null,
}));

/** One play a minute for each account, going back from the given number of days ago */
async function addPlays(serverId: string, accountIds: string[], count: number, daysAgo: number) {
  for (const accountId of accountIds) {
    await db.execute(sql`
      INSERT INTO sessions (server_id, server_user_id, session_key, state, media_type, media_title,
        started_at, stopped_at, last_seen_at, duration_ms, ip_address, quality)
      SELECT ${serverId}::uuid, ${accountId}::uuid, 'k' || i, 'stopped', 'movie', 'Movie ' || i % 50,
        at, at + INTERVAL '20 minutes', at, 1200000, '10.0.0.1', '1080p'
      FROM generate_series(1, ${count}::int) i,
        LATERAL (SELECT now() - ${daysAgo} * INTERVAL '1 day' - i * INTERVAL '1 minute' AS at) t
    `);
  }
}

async function plays(): Promise<unknown> {
  const { rows } = await db.execute(
    sql`SELECT count(*)::int AS plays, md5(string_agg(md5(s::text), '' ORDER BY id)) AS sum FROM sessions s`
  );
  return rows[0];
}

async function playsOf(userId: string): Promise<number> {
  const { rows } = await db.execute<{ plays: number }>(sql`
    SELECT count(*)::int AS plays FROM sessions
    WHERE server_user_id IN (SELECT id FROM server_users WHERE user_id = ${userId})
  `);
  return rows[0]!.plays;
}

async function workUntilDone(): Promise<void> {
  for (let i = 0; i < 50; i++) if ((await workStretch()) >= 60 * 60 * 1000) return;
  throw new Error('still at it');
}

afterEach(packNewPlaysByServer);

describe('chunks packed by an earlier release', () => {
  it('are packed by server with every play as it was', async () => {
    const server = await createTestServer({ type: 'plex' });
    const accounts = await Promise.all(
      [1, 2, 3].map(async () => {
        const user = await createTestUser();
        return (await createTestServerUser({ serverId: server.id, userId: user.id })).id;
      })
    );
    await db.execute(sql`
      ALTER TABLE sessions SET (timescaledb.compress,
        timescaledb.compress_segmentby = 'server_user_id, server_id',
        timescaledb.compress_orderby = 'started_at DESC, id')
    `);
    await addPlays(server.id, accounts, 200, 60);
    await addPlays(server.id, accounts, 200, 120);
    await compressSessionChunks(10);
    expect(await newPlaysPackByServer()).toBe(false);
    const before = await plays();
    const old = (await packedSessionChunks()).toRepack.length;
    expect(old).toBeGreaterThanOrEqual(2);

    await packNewPlaysByServer();
    await workUntilDone();

    expect(await packedSessionChunks()).toMatchObject({ toRepack: [], total: old });
    expect(await plays()).toEqual(before);
    const { rows } = await db.execute(sql`
      SELECT 1 FROM _timescaledb_catalog.compression_settings s
      JOIN pg_class p ON p.oid = s.compress_relid WHERE p.reltuples < 0
    `);
    expect(rows).toEqual([]);
  });

  it('can be left unpacked halfway', async () => {
    const server = await createTestServer({ type: 'plex' });
    const user = await createTestUser();
    const account = await createTestServerUser({ serverId: server.id, userId: user.id });
    await addPlays(server.id, [account.id], 50, 60);
    await compressSessionChunks(10);
    const before = await plays();
    const { rows } = await db.execute<{ chunk: string }>(sql`
      SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk
      FROM timescaledb_information.chunks WHERE hypertable_name = 'sessions' AND is_compressed
    `);
    for (const { chunk } of rows) await unpackSessionChunk(chunk);

    expect(await plays()).toEqual(before);
    await compressSessionChunks(10);
    expect(await plays()).toEqual(before);
  });
});

describe('combining an account with a long history', () => {
  const combine = async () => {
    const admin = await createTestUser({ role: 'owner' });
    const server = await createTestServer({ type: 'plex' });
    const [source, target] = [
      await createTestUser({ role: 'member' }),
      await createTestUser({ role: 'member' }),
    ];
    const account = await createTestServerUser({ serverId: server.id, userId: source.id });
    const kept = await createTestServerUser({ serverId: server.id, userId: target.id });
    await addPlays(server.id, [account.id], 20_001, 60);
    await addPlays(server.id, [account.id, kept.id], 10, 1);
    await compressSessionChunks(10);
    await mergeUsers(source.id, target.id, admin.id, { confirmSameServerCombine: true });
    return { admin, server, target, account, kept };
  };
  const accountRow = async (id: string) =>
    (await db.select().from(serverUsers).where(eq(serverUsers.id, id)))[0];

  it('gives the person every play at once and moves the old ones after', async () => {
    const { target, account, kept } = await combine();

    expect(await playsOf(target.id)).toBe(20_021);
    expect(await accountRow(account.id)).toMatchObject({
      userId: target.id,
      foldingIntoId: kept.id,
    });

    await workUntilDone();
    expect(await playsOf(target.id)).toBe(20_021);
    expect(await accountRow(account.id)).toBeUndefined();

    // Moving them filled the indexes of the chunks, which are empty again
    await db.execute(sql`VACUUM sessions`);
    await workUntilDone();
    const { rows } = await db.execute<{ largest: number }>(sql`
      SELECT max(pg_indexes_size(format('%I.%I', chunk_schema, chunk_name)::regclass))::int AS largest
      FROM timescaledb_information.chunks WHERE hypertable_name = 'sessions' AND is_compressed
    `);
    expect(rows[0]!.largest).toBeLessThan(500_000);
  });

  it('follows the account when that is combined or split off before it is done', async () => {
    const { admin, server, account, kept } = await combine();
    const last = await createTestUser({ role: 'member' });
    const lastAccount = await createTestServerUser({ serverId: server.id, userId: last.id });
    const [keptRow] = await db.select().from(serverUsers).where(eq(serverUsers.id, kept.id));
    await mergeUsers(keptRow!.userId, last.id, admin.id, { confirmSameServerCombine: true });
    expect((await accountRow(account.id))?.foldingIntoId).toBe(lastAccount.id);
    expect(await playsOf(last.id)).toBe(20_021);

    const other = await createTestServer({ type: 'jellyfin' });
    await createTestServerUser({ serverId: other.id, userId: last.id });
    const { newUserId } = await splitServerUser(lastAccount.id, admin.id);
    expect(await playsOf(newUserId)).toBe(20_021);

    await workUntilDone();
    expect(await playsOf(newUserId)).toBe(20_021);
    expect(await accountRow(account.id)).toBeUndefined();
  });

  it('goes with its server', async () => {
    const { server } = await combine();
    const redis = createMockRedis() as unknown as Redis;
    await deleteServer(server.id, redis);
    expect(await plays()).toMatchObject({ plays: 0 });
  });
});

it('deletes plays from all over a long history without unpacking what lies between them', async () => {
  const server = await createTestServer({ type: 'plex' });
  const user = await createTestUser();
  const account = await createTestServerUser({ serverId: server.id, userId: user.id });
  for (const daysAgo of [60, 120, 180]) await addPlays(server.id, [account.id], 50, daysAgo);
  await compressSessionChunks(10);
  const { rows } = await db.execute<{ id: string }>(sql`
    (SELECT id FROM sessions ORDER BY started_at LIMIT 1)
    UNION ALL (SELECT id FROM sessions ORDER BY started_at DESC LIMIT 1)
  `);
  const app = Fastify({ logger: false });
  await app.register(sensible);
  const signIn = async (request: { user: AuthUser }) => {
    request.user = { userId: user.id, username: 'owner', role: 'owner', serverIds: [] };
  };
  app.decorate('authenticate', signIn);
  app.decorate('requireOwner', signIn);
  app.decorate('requirePermission', permissionGuard(app));
  await app.register(sessionRoutes);

  const response = await app.inject({
    method: 'DELETE',
    url: '/bulk',
    payload: { ids: rows.map(({ id }) => id) },
  });
  await app.close();

  expect(response.json()).toEqual({ success: true, deleted: 2 });
  expect(await plays()).toMatchObject({ plays: 148 });
  const { rows: between } = await db.execute<{ chunk: string }>(sql`
    SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions' AND is_compressed
      AND now() - INTERVAL '120 days 25 minutes' >= range_start
      AND now() - INTERVAL '120 days 25 minutes' < range_end
  `);
  expect(between).toHaveLength(1);
  const unpackedRows = await db.execute(sql.raw(`SELECT 1 FROM ONLY ${between[0]!.chunk}`));
  expect(unpackedRows.rows).toEqual([]);
});
