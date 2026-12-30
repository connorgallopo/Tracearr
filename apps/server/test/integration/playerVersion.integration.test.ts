/**
 * The app version and connection of a live play reach its sessions row, the app's own API shows
 * the version, and the public API leaves both out.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playerVersion
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { asc, eq } from 'drizzle-orm';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { sessions } from '../../src/db/schema.js';
import { createSessionWithRulesAtomic } from '../../src/jobs/poller/sessionLifecycle.js';
import { mapMediaSession } from '../../src/jobs/poller/sessionMapper.js';
import type { ProcessedSession } from '../../src/jobs/poller/types.js';
import { publicRoutes } from '../../src/routes/public.js';
import { publicV2Routes } from '../../src/routes/publicV2/index.js';
import { sessionRoutes } from '../../src/routes/sessions/index.js';
import { userRoutes } from '../../src/routes/users/index.js';
import { createOwnerPayload, createTestApp, generateTestToken } from '../../src/test/helpers.js';
import { fakePlexClient } from '../../src/test/mediaServerFakes.js';

const VERSION = '1.115.0.426-4e960a1d';
const HOUR_MS = 3_600_000;

const NULL_GEO = {
  city: null,
  region: null,
  country: null,
  countryCode: null,
  continent: null,
  postal: null,
  lat: null,
  lon: null,
  asnNumber: null,
  asnOrganization: null,
  isLocal: false,
};

async function seedAccount() {
  const server = await createTestServer({ type: 'plex' });
  const user = await createTestUser();
  const account = await createTestServerUser({ userId: user.id, serverId: server.id });
  return { server, user, account };
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('the app version and connection of a play', () => {
  it('are stored on a live play and on the row a quality change starts', async () => {
    const { server, user, account } = await seedAccount();
    const [recorded] = await fakePlexClient().getSessions();
    if (!recorded) throw new Error('no recorded session');
    const play = (processed: ProcessedSession) =>
      createSessionWithRulesAtomic({
        processed,
        server: { id: server.id, name: server.name, type: 'plex' },
        serverUser: {
          id: account.id,
          userId: user.id,
          username: account.username,
          thumbUrl: null,
          identityName: null,
          trustScore: 100,
          lastActivityAt: null,
          createdAt: new Date(),
          identityServerUserIds: [account.id],
        },
        geo: NULL_GEO,
        activeAutomations: [],
        activeSessions: [],
        recentSessions: [],
      });

    const processed = mapMediaSession(recorded, 'plex');
    await play(processed);
    const { qualityChange } = await play({ ...processed, sessionKey: 'after', quality: '720p' });
    expect(qualityChange).not.toBeNull();

    const rows = await db
      .select({ version: sessions.playerVersion, details: sessions.playerDetails })
      .from(sessions)
      .where(eq(sessions.serverId, server.id))
      .orderBy(asc(sessions.startedAt));
    const stored = {
      version: VERSION,
      details: {
        location: 'wan',
        relayed: false,
        secure: true,
        bandwidthKbps: 3942,
        profile: 'Plex Desktop',
      },
    };
    expect(rows).toEqual([stored, stored]);
  });

  it("show the version on the app's own API and nothing on the public one", async () => {
    const { server, user, account } = await seedAccount();
    const startedAt = new Date(Date.now() - 2 * HOUR_MS);
    const session = await createTestSession({
      serverId: server.id,
      serverUserId: account.id,
      state: 'stopped',
      startedAt,
      stoppedAt: new Date(startedAt.getTime() + HOUR_MS),
      durationMs: HOUR_MS,
    });
    await db
      .update(sessions)
      .set({ playerVersion: VERSION, playerDetails: { profile: 'Plex Desktop' } })
      .where(eq(sessions.id, session.id));

    app = await createTestApp();
    await app.register(sessionRoutes, { prefix: '/sessions' });
    await app.register(userRoutes, { prefix: '/users' });
    app.decorate('authenticatePublicApi', async (request: FastifyRequest) => {
      request.publicApiContext = { userId: user.id };
    });
    await app.register(publicRoutes, { prefix: '/api/v1/public' });
    await app.register(publicV2Routes, { prefix: '/api/v2/public' });
    const token = generateTestToken(app, createOwnerPayload({ serverIds: [] }));
    const read = async (url: string) => {
      const response = await app!.inject({ url, headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(200);
      return response.body;
    };

    for (const url of [
      `/sessions/${session.id}`,
      '/sessions/history',
      `/users/${account.id}/sessions`,
      `/users/${account.id}/devices`,
    ]) {
      expect(await read(url)).toContain(`"playerVersion":"${VERSION}"`);
    }
    for (const url of ['/api/v1/public/history', '/api/v2/public/history']) {
      const body = await read(url);
      expect(body).toContain(server.id);
      expect(body).not.toContain(VERSION);
      expect(body).not.toContain('Plex Desktop');
    }
  });
});
