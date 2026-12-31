/**
 * Activity's quality and platform cards end where a custom range ends, and the user page counts
 * every play of its picked days in them.
 *
 * Run with: pnpm --filter @tracearr/server test:integration statsCustomRange
 */

import { describe, it, expect } from 'vitest';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
  createTestSession,
} from '@tracearr/test-utils/factories';
import { initPreparedStatements } from '../../src/db/prepared.js';
import { platformsRoutes } from '../../src/routes/stats/platforms.js';
import { qualityRoutes } from '../../src/routes/stats/quality.js';
import {
  queryIdentityRangeStats,
  resolveIdentityWindow,
} from '../../src/services/stats/peopleStats.js';
import { ownerApp } from './ownerApp.js';

const RANGE = 'period=custom&startDate=2026-03-01T05:00:00.000Z&endDate=2026-03-04T05:00:00.000Z';

async function seedAroundTheRange(): Promise<string> {
  const server = await createTestServer({ type: 'plex' });
  const user = await createTestUser({ role: 'member' });
  const account = await createTestServerUser({ userId: user.id, serverId: server.id });
  for (const startedAt of [
    '2026-03-01T04:59:59.000Z',
    '2026-03-01T05:00:00.000Z',
    '2026-03-04T04:59:59.000Z',
    '2026-03-04T05:00:00.000Z',
    '2026-05-01T12:00:00.000Z',
  ]) {
    await createTestSession({
      serverId: server.id,
      serverUserId: account.id,
      mediaType: 'movie',
      platform: 'Roku',
      startedAt: new Date(startedAt),
      durationMs: 600_000,
    });
  }
  return server.id;
}

async function get(path: string) {
  initPreparedStatements();
  const app = await ownerApp(qualityRoutes, platformsRoutes);
  const response = await app.inject({ method: 'GET', url: path });
  await app.close();
  expect(response.statusCode).toBe(200);
  return response.json();
}

describe('custom range end', () => {
  it.each(['all servers', 'one server'])('leaves later plays out of quality, %s', async (scope) => {
    const serverId = await seedAroundTheRange();
    const servers = scope === 'one server' ? `&serverIds=${serverId}` : '';
    expect((await get(`/quality?${RANGE}${servers}`)).total).toBe(2);
  });

  it.each(['all servers', 'one server'])(
    'leaves later plays out of platforms, %s',
    async (scope) => {
      const serverId = await seedAroundTheRange();
      const servers = scope === 'one server' ? `&serverIds=${serverId}` : '';
      expect((await get(`/platforms?${RANGE}${servers}`)).data).toEqual([
        { platform: 'Roku', count: 2 },
      ]);
    }
  );
});

describe('one picked day on the user page', () => {
  // In the first two an older set of time zone rules puts the first or the last hour on the day
  // beside it, which is another week
  it.each([
    ['America/Edmonton', 'Monday', '2026-12-14', '2026-12-14T06:00:00Z'],
    ['Africa/Casablanca', 'Sunday', '2026-12-20', '2026-12-20T00:00:00Z'],
    ['America/New_York', 'Monday', '2026-12-14', '2026-12-14T05:00:00Z'],
  ])('holds every play of the day in %s, a %s', async (timezone, _, day, midnight) => {
    const server = await createTestServer({ type: 'plex' });
    const user = await createTestUser({ role: 'member' });
    const account = await createTestServerUser({ userId: user.id, serverId: server.id });
    const play = (minute: number, referenceId?: string) =>
      createTestSession({
        serverId: server.id,
        serverUserId: account.id,
        startedAt: new Date(Date.parse(midnight) + minute * 60_000),
        durationMs: 600_000,
        referenceId,
      });
    await play(-1);
    await play(0);
    // One play stopped and resumed an hour into the day, and one an hour before its end
    await play(70, (await play(50)).id);
    await play(23 * 60 + 10, (await play(22 * 60 + 50)).id);
    await play(23 * 60 + 59);
    await play(24 * 60);

    const stats = await queryIdentityRangeStats({
      serverUserIds: [account.id],
      hasProfiles: false,
      resolvedServerIds: undefined,
      window: resolveIdentityWindow({
        period: 'custom',
        startDate: `${day}T00:00:00Z`,
        endDate: `${day}T00:00:00Z`,
        timezone,
      }),
    });

    expect(stats).toMatchObject({ plays: 4, activeDays: 1, daysInRange: 1 });
    const week = [{ date: '2026-12-14 00:00:00', count: 4 }];
    expect(stats.playsByDay).toEqual(week);
    expect(stats.serverAvgPlaysByDay).toEqual(week);
  });
});
