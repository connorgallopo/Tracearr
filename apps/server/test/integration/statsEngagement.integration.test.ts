/**
 * GET /stats/engagement against a real database: tiers, per-account profiles and the summary
 * all come from one statement over daily_content_engagement.
 *
 * Run with: pnpm --filter @tracearr/server test:integration statsEngagement
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import type { EngagementStats } from '@tracearr/shared';
import {
  createTestServer,
  createTestUser,
  createTestServerUser,
  createTestSession,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { engagementRoutes } from '../../src/routes/stats/engagement.js';
import { ownerApp } from './ownerApp.js';

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

describe('GET /stats/engagement', () => {
  it('classifies tiers, profiles and the summary from counted sessions', async () => {
    const server = await createTestServer({ type: 'plex' });
    const account = async (username: string) =>
      (
        await createTestServerUser({
          userId: (await createTestUser({ role: 'member' })).id,
          serverId: server.id,
          username,
        })
      ).id;
    const alice = await account('alice');
    const bob = await account('bob');
    const startedAt = new Date(Date.now() - 2 * DAY_MS);
    const watch = (
      serverUserId: string,
      ratingKey: string,
      mediaType: 'movie' | 'episode',
      totalMinutes: number,
      minutes: number,
      watched = false
    ) =>
      createTestSession({
        serverId: server.id,
        serverUserId,
        ratingKey,
        mediaType,
        state: 'stopped',
        startedAt,
        stoppedAt: new Date(startedAt.getTime() + minutes * MIN_MS),
        durationMs: minutes * MIN_MS,
        progressMs: minutes * MIN_MS,
        totalDurationMs: totalMinutes * MIN_MS,
        watched,
      });

    // Alice watches 90% of a movie, samples 25% of an episode, and opens it again for a minute
    await watch(alice, 'eng-movie', 'movie', 100, 90, true);
    await watch(alice, 'eng-episode', 'episode', 40, 10);
    await watch(alice, 'eng-episode', 'episode', 40, 1);
    // Bob watches the movie through twice
    await watch(bob, 'eng-movie', 'movie', 100, 100, true);
    await watch(bob, 'eng-movie', 'movie', 100, 100, true);
    await db.execute(
      sql`CALL refresh_continuous_aggregate('daily_content_engagement'::regclass, NULL, NULL)`
    );

    const app = await ownerApp(engagementRoutes);
    const res = await app.inject({ method: 'GET', url: '/engagement?period=month' });
    await app.close();

    expect(res.statusCode).toBe(200);
    const body = res.json<EngagementStats>();
    expect([...body.engagementBreakdown].sort((a, b) => a.tier.localeCompare(b.tier))).toEqual([
      { tier: 'rewatched', count: 1, percentage: 33.3 },
      { tier: 'sampled', count: 1, percentage: 33.3 },
      { tier: 'watched', count: 1, percentage: 33.3 },
    ]);
    expect(body.userProfiles.map((p) => p.serverUserId)).toEqual([bob, alice]);
    expect(body.userProfiles[0]).toMatchObject({
      username: 'bob',
      contentStarted: 1,
      totalPlays: 2,
      totalWatchHours: 3.3,
      validSessionCount: 2,
      totalSessionCount: 2,
      rewatchedCount: 1,
      completionRate: 100,
      behaviorType: 'rewatcher',
      favoriteMediaType: 'movie',
    });
    expect(body.userProfiles[1]).toMatchObject({
      username: 'alice',
      contentStarted: 2,
      totalPlays: 1,
      totalWatchHours: 1.7,
      validSessionCount: 2,
      totalSessionCount: 3,
      watchedCount: 1,
      sampledCount: 1,
      abandonedCount: 0,
      completionRate: 50,
      behaviorType: 'casual',
    });
    expect(body.summary).toEqual({
      totalPlays: 3,
      totalValidSessions: 4,
      totalAllSessions: 5,
      sessionInflationPct: 66.7,
      avgCompletionRate: 105,
    });
  });

  describe('one account', () => {
    afterEach(() => vi.useRealTimers());

    async function account() {
      const server = await createTestServer({ type: 'plex' });
      const user = await createTestUser({ role: 'member' });
      const { id } = await createTestServerUser({ userId: user.id, serverId: server.id });
      return (ratingKey: string, startedAt: Date, minutes: number, watched = false) =>
        createTestSession({
          serverId: server.id,
          serverUserId: id,
          ratingKey,
          mediaType: 'movie',
          state: 'stopped',
          startedAt,
          durationMs: minutes * MIN_MS,
          progressMs: minutes * MIN_MS,
          totalDurationMs: 100 * MIN_MS,
          watched,
        });
    }

    async function engagement(query: string): Promise<EngagementStats> {
      await db.execute(
        sql`CALL refresh_continuous_aggregate('daily_content_engagement'::regclass, NULL, NULL)`
      );
      const app = await ownerApp(engagementRoutes);
      const res = await app.inject({ method: 'GET', url: `/engagement?${query}` });
      await app.close();
      return res.json<EngagementStats>();
    }

    it('takes watched from the stored flag, not from how much was played', async () => {
      const play = await account();
      const startedAt = new Date(Date.now() - 2 * DAY_MS);
      await play('marked-at-75', startedAt, 75, true);
      await play('unmarked-at-90', startedAt, 90);

      const { engagementBreakdown, summary } = await engagement('period=month');
      expect(engagementBreakdown.map((t) => [t.tier, t.count]).sort()).toEqual([
        ['engaged', 1],
        ['watched', 1],
      ]);
      expect(summary.totalPlays).toBe(1);

      const view = await db.execute(sql`
        SELECT rating_key, engagement_tier AS tier, plays FROM content_engagement_summary ORDER BY 1
      `);
      expect(view.rows).toEqual([
        { rating_key: 'marked-at-75', tier: 'watched', plays: 1 },
        { rating_key: 'unmarked-at-90', tier: 'engaged', plays: 0 },
      ]);
    });

    it('covers 24 hours for a day, seven UTC days for a week, and picked days to the instant', async () => {
      const play = await account();
      for (const [key, startedAt] of [
        ['a', '2026-11-03T23:00:00Z'],
        ['b', '2026-11-04T01:00:00Z'],
        ['c', '2026-11-09T19:00:00Z'],
        ['d', '2026-11-09T21:00:00Z'],
        ['e', '2026-11-10T10:00:00Z'],
      ] as const) {
        await play(key, new Date(startedAt), 60);
      }
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-10T20:00:00Z') });

      const sessions = async (query: string) => (await engagement(query)).summary.totalAllSessions;
      expect(await sessions('period=day')).toBe(2);
      expect(await sessions('period=week')).toBe(4);
      expect(await sessions('period=all')).toBe(5);
      const picked = 'startDate=2026-11-09T20:00:00.000Z&endDate=2026-11-10T09:00:00.000Z';
      expect(await sessions(`period=custom&${picked}`)).toBe(1);
    });
  });
});
