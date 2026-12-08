/**
 * Plays over time returns a zero row for every empty bucket in the range, for each server and
 * media group that has plays, so the chart line drops to zero on a day without plays.
 *
 * Run with: pnpm test:integration playsOverTimeGapFill
 */

import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
  createTestSession,
} from '@tracearr/test-utils/factories';
import { queryPlaysOverTime } from '../../src/routes/stats/queries.js';

describe('queryPlaysOverTime gap fill', () => {
  async function seed() {
    const server = await createTestServer({ type: 'jellyfin' });
    const user = await createTestUser();
    const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
    const play = (startedAt: string, mediaType: 'movie' | 'episode') =>
      createTestSession({
        serverId: server.id,
        serverUserId: serverUser.id,
        mediaType,
        durationMs: 600_000,
        totalDurationMs: 7_200_000,
        startedAt: new Date(startedAt),
      });
    await play('2026-03-02T10:00:00Z', 'movie');
    await play('2026-03-04T10:00:00Z', 'episode');
    return sql`AND server_id = ${server.id}`;
  }

  it('fills the empty days of a bounded range with zero', async () => {
    const serverFilter = await seed();
    const rows = await queryPlaysOverTime({
      rangeStart: new Date('2026-03-01T00:00:00Z'),
      endDate: new Date('2026-03-06T00:00:00Z'),
      timezone: 'UTC',
      bucketInterval: '1 day',
      serverFilter,
    });

    expect(rows.map((r) => [r.date.slice(0, 10), r.count])).toEqual([
      ['2026-03-01', 0],
      ['2026-03-02', 1],
      ['2026-03-03', 0],
      ['2026-03-04', 1],
      ['2026-03-05', 0],
    ]);
  });

  it('fills from the first play when the range has no start, per media group', async () => {
    const serverFilter = await seed();
    const rows = await queryPlaysOverTime({
      rangeStart: null,
      endDate: new Date('2026-03-05T00:00:00Z'),
      timezone: 'UTC',
      bucketInterval: '1 day',
      serverFilter,
      groupByMediaType: true,
    });

    expect(rows.map((r) => [r.date.slice(0, 10), r.mediaType, r.count])).toEqual([
      ['2026-03-02', 'movie', 1],
      ['2026-03-02', 'show', 0],
      ['2026-03-03', 'movie', 0],
      ['2026-03-03', 'show', 0],
      ['2026-03-04', 'movie', 0],
      ['2026-03-04', 'show', 1],
    ]);
  });

  it('returns nothing when the range has no plays', async () => {
    const serverFilter = await seed();
    const rows = await queryPlaysOverTime({
      rangeStart: new Date('2025-01-01T00:00:00Z'),
      endDate: new Date('2025-01-05T00:00:00Z'),
      timezone: 'UTC',
      bucketInterval: '1 day',
      serverFilter,
    });

    expect(rows).toEqual([]);
  });
});
