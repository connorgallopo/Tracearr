/**
 * The outage list and the version dates of the servers routes against the real database: where the
 * 30 days end, and which version change counts.
 *
 * Run with: pnpm --filter @tracearr/server test:integration serverOutagesRoute
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import sensible from '@fastify/sensible';
import { TIME_MS, type AuthUser, type Server, type ServerOutage } from '@tracearr/shared';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { serverOutages, servers } from '../../src/db/schema.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { serverRoutes } from '../../src/routes/servers.js';
import { recordServerVersion } from '../../src/services/serverVersionHistory.js';

const owner: AuthUser = {
  userId: randomUUID(),
  username: 'owner',
  role: 'owner',
  serverIds: [],
};

describe('outages and version dates of the servers routes', () => {
  let app: FastifyInstance;
  let serverId: string;

  beforeEach(async () => {
    serverId = (await createTestServer({ type: 'plex' })).id;
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async (request: FastifyRequest) => {
      (request as FastifyRequest & { user: AuthUser }).user = owner;
    });
    app.decorate('requirePermission', permissionGuard(app));
    await app.register(serverRoutes, { prefix: '/servers' });
  });

  afterEach(async () => {
    await app.close();
  });

  it('lists the open outage and those that reach into the last 30 days, newest first', async () => {
    const ago = (days: number, hours = 0) =>
      new Date(Date.now() - days * TIME_MS.DAY - hours * TIME_MS.HOUR);
    const outage = (startedAt: Date, endedAt: Date | null) => ({
      serverId,
      startedAt,
      markedDownAt: startedAt,
      endedAt,
      reason: 'unreachable' as const,
    });
    const reachesIn = outage(ago(31), ago(29, 23));
    const endedBefore = outage(ago(31, 2), ago(30, 1));
    const recent = outage(ago(2), ago(1));
    const open = outage(ago(0, 1), null);
    await db.insert(serverOutages).values([endedBefore, recent, reachesIn, open]);

    const response = await app.inject({ method: 'GET', url: '/servers/outages' });

    expect(
      response.json<{ data: ServerOutage[] }>().data.map(({ startedAt }) => startedAt)
    ).toEqual([open, recent, reachesIn].map(({ startedAt }) => startedAt.toISOString()));
  });

  it('dates a version from its latest change, and never from the first one on record', async () => {
    const other = (await createTestServer({ type: 'jellyfin' })).id;
    await db.update(servers).set({ version: '2' });
    for (const [version, day] of [
      ['2', '01'],
      ['1', '05'],
      ['2', '09'],
    ] as const) {
      await recordServerVersion(serverId, version, new Date(`2026-12-${day}T04:00:00Z`));
    }
    await recordServerVersion(other, '2', new Date('2026-12-01T04:00:00Z'));

    const response = await app.inject({ method: 'GET', url: '/servers' });

    const since = new Map(
      response.json<{ data: Server[] }>().data.map((s) => [s.id, s.versionSince])
    );
    expect(since.get(serverId)).toBe('2026-12-09T04:00:00.000Z');
    expect(since.get(other)).toBeUndefined();
  });
});
