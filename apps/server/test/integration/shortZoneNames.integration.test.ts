/**
 * A short zone name means what it means in Node: IST is India, where Postgres reads it as +02.
 *
 * Run with: pnpm --filter @tracearr/server test:integration shortZoneNames
 */

import { describe, it, expect } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import sensible from '@fastify/sensible';
import { TIME_MS, type AuthUser } from '@tracearr/shared';
import {
  createTestOwner,
  createTestServer,
  createTestServerUser,
  createTestSession,
} from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { db } from '../../src/db/client.js';
import { media } from '../../src/db/schema.js';
import { permissionGuard } from '../../src/lib/scope.js';
import { libraryGenresRoute } from '../../src/routes/library/genres.js';
import { publicRoutes } from '../../src/routes/public.js';
import { meRoutes } from '../../src/routes/stats/me.js';
import { resolveMediaForItem } from '../../src/services/library/mediaResolutionService.js';

/** Yesterday, 20:10 UTC: past midnight in India, before it at +02. */
const PLAYED_AT = new Date(
  Math.floor(Date.now() / TIME_MS.DAY) * TIME_MS.DAY - TIME_MS.DAY + (20 * 60 + 10) * 60_000
);

async function seedPlays(): Promise<string> {
  const server = await createTestServer({ type: 'plex' });
  const owner = await createTestOwner();
  const account = await createTestServerUser({ serverId: server.id, userId: owner.id });
  const film = await resolveMediaForItem({
    mediaType: 'movie',
    tmdbId: 1,
    title: 'Film',
    year: 2020,
    serverId: server.id,
    ratingKey: 'film',
  });
  await db
    .update(media)
    .set({ genres: ['Drama'] })
    .where(eq(media.id, film));
  // 20 hours apart, so two days in India and one at +02
  for (const startedAt of [PLAYED_AT, new Date(PLAYED_AT.getTime() - 20 * TIME_MS.HOUR)]) {
    await createTestSession({
      serverId: server.id,
      serverUserId: account.id,
      mediaType: 'movie',
      mediaId: film,
      ratingKey: 'film',
      startedAt,
      durationMs: 1_800_000,
    });
  }
  await db.execute(
    sql`CALL refresh_continuous_aggregate('user_media_plays_daily'::regclass, NULL, NULL)`
  );
  return owner.id;
}

async function ownerApp(routes: FastifyPluginAsync, userId: string): Promise<FastifyInstance> {
  const owner: AuthUser = { userId, username: 'owner', role: 'owner', serverIds: [] };
  const app = Fastify({ logger: false });
  await app.register(sensible);
  const signIn = async (request: { user: AuthUser }) => {
    request.user = owner;
  };
  app.decorate('authenticate', signIn);
  app.decorate('authenticatePublicApi', signIn);
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', createMockRedis() as never);
  await app.register(routes);
  return app;
}

describe('a short zone name', () => {
  it.each<[string, FastifyPluginAsync, string, (body: Record<string, unknown>) => unknown]>([
    ['/stats/me', meRoutes, '/me?', (body) => body],
    ['a genre', libraryGenresRoute, '/genres/Drama?type=movie&', (body) => body],
    [
      'the public activity',
      publicRoutes,
      '/activity?period=week&',
      ({ byHourOfDay, byDayOfWeek }) => [byHourOfDay, byDayOfWeek],
    ],
  ])('is the zone of Node on %s', async (_name, routes, path, read) => {
    const app = await ownerApp(routes, await seedPlays());
    const answer = async (zone: string) => {
      const response = await app.inject({ url: `${path}timezone=${zone}` });
      expect(response.statusCode).toBe(200);
      return read(response.json());
    };

    const [short, india, plusTwo] = [
      await answer('IST'),
      await answer('Asia/Kolkata'),
      await answer('Africa/Johannesburg'),
    ];
    await app.close();

    expect(short).toEqual(india);
    expect(short).not.toEqual(plusTwo);
  });
});
