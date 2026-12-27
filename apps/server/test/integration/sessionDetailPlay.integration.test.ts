/**
 * GET /sessions/:id shows the whole play a session belongs to: the user page, title pages and
 * links open their details from it, and must show what History shows for the same play.
 *
 * Run with: pnpm --filter @tracearr/server test:integration sessionDetailPlay
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { HistorySessionResponse, SessionWithDetails } from '@tracearr/shared';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { sessionRoutes } from '../../src/routes/sessions/index.js';
import { createOwnerPayload, createTestApp, generateTestToken } from '../../src/test/helpers.js';

const MINUTE_MS = 60_000;
const LENGTH_MS = 62 * MINUTE_MS;

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** GET as the owner, through the session routes */
async function get<T>(url: string): Promise<T> {
  if (!app) {
    app = await createTestApp();
    await app.register(sessionRoutes, { prefix: '/sessions' });
  }
  const token = generateTestToken(app, createOwnerPayload({ serverIds: [] }));
  const response = await app.inject({
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${token}` },
  });
  return response.json<T>();
}

/** An episode watched in three sittings, beside another play of the same account */
async function seedPlay() {
  const server = await createTestServer({ type: 'plex' });
  const user = await createTestUser();
  const account = await createTestServerUser({ userId: user.id, serverId: server.id });
  const noon = Date.now() - 3 * 24 * 60 * MINUTE_MS;

  const sitting = (start: number, watched: number, extra: Record<string, unknown> = {}) =>
    createTestSession({
      serverId: server.id,
      serverUserId: account.id,
      state: 'stopped',
      mediaType: 'episode',
      mediaTitle: 'The Night Ferry',
      startedAt: new Date(noon + start * MINUTE_MS),
      stoppedAt: new Date(noon + (start + watched) * MINUTE_MS),
      durationMs: watched * MINUTE_MS,
      totalDurationMs: LENGTH_MS,
      geoContinent: 'Europe',
      ...extra,
    });

  const first = await sitting(0, 1, { progressMs: MINUTE_MS, ipAddress: '203.0.113.10' });
  const second = await sitting(10, 20, {
    referenceId: first.id,
    progressMs: 21 * MINUTE_MS,
    pausedDurationMs: 2 * MINUTE_MS,
    ipAddress: '203.0.113.20',
  });
  await sitting(60, 40, { referenceId: first.id, progressMs: 61 * MINUTE_MS, watched: true });
  await sitting(200, 5, { mediaTitle: 'Low Water', progressMs: 5 * MINUTE_MS });
  return { first, second };
}

describe('GET /sessions/:id for a play of several segments', () => {
  it('shows the play as History does, with its totals and its segments', async () => {
    const { first } = await seedPlay();

    const detail = await get<SessionWithDetails>(`/sessions/${first.id}`);

    expect(detail).toMatchObject({
      durationMs: 61 * MINUTE_MS,
      pausedDurationMs: 2 * MINUTE_MS,
      progressMs: 61 * MINUTE_MS,
      watched: true,
      segmentCount: 3,
    });
    expect(detail.segments?.map((segment) => segment.durationMs)).toEqual([
      MINUTE_MS,
      20 * MINUTE_MS,
      40 * MINUTE_MS,
    ]);
    const history = await get<HistorySessionResponse>('/sessions/history');
    expect(detail).toMatchObject({ ...history.data.find((row) => row.id === first.id) });
  });

  it("keeps a later segment's own address when a link opens that one", async () => {
    const { first, second } = await seedPlay();

    expect(
      await get(`/sessions/${second.id}?startedAt=${second.startedAt.toISOString()}`)
    ).toMatchObject({
      id: second.id,
      ipAddress: '203.0.113.20',
      startedAt: first.startedAt.toISOString(),
      durationMs: 61 * MINUTE_MS,
      segmentCount: 3,
    });
  });

  it('counts a play of one sitting as one segment, with none to list', async () => {
    const server = await createTestServer({ type: 'plex' });
    const user = await createTestUser();
    const account = await createTestServerUser({ userId: user.id, serverId: server.id });
    const only = await createTestSession({ serverId: server.id, serverUserId: account.id });

    const detail = await get<SessionWithDetails>(`/sessions/${only.id}`);

    expect(detail.segmentCount).toBe(1);
    expect(detail.segments).toBeUndefined();
  });
});
