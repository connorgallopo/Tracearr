import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../client.js';
import { countedSessionSql } from '../sessions/rules.js';
import { queryBucketEdges, queryPlaysOverTime } from '../../routes/stats/queries.js';
import { SERIES_BUCKET_INTERVAL } from '../../routes/stats/utils.js';

async function seedOwner() {
  const server = await createTestServer();
  const user = await createTestUser();
  const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
  return { serverId: server.id, serverUserId: serverUser.id };
}

function playsWithDuration(rangeStart: Date, endDate: Date, bucketInterval: string) {
  return queryPlaysOverTime({
    rangeStart,
    timezone: 'UTC',
    bucketInterval,
    serverFilter: sql``,
    endDate,
    withDuration: true,
  });
}

describe('queryPlaysOverTime with watch time', () => {
  it('sums watch time over counted sessions only', async () => {
    const base = await seedOwner();
    await createTestSession({
      ...base,
      startedAt: new Date('2025-05-10T10:00:00Z'),
      durationMs: 1_800_000,
    });
    await createTestSession({
      ...base,
      startedAt: new Date('2025-05-10T12:00:00Z'),
      durationMs: 60_000,
      watched: false,
    });

    const rows = await playsWithDuration(
      new Date('2025-05-10T00:00:00Z'),
      new Date('2025-05-11T00:00:00Z'),
      SERIES_BUCKET_INTERVAL.day
    );

    expect(rows).toEqual([
      { date: '2025-05-10 00:00:00', serverId: base.serverId, count: 1, durationMs: 1_800_000 },
    ]);
  });

  it('counts a null duration as zero', async () => {
    const base = await seedOwner();
    await createTestSession({
      ...base,
      startedAt: new Date('2025-05-10T10:00:00Z'),
      durationMs: null,
      watched: true,
    });

    const rows = await playsWithDuration(
      new Date('2025-05-10T00:00:00Z'),
      new Date('2025-05-11T00:00:00Z'),
      SERIES_BUCKET_INTERVAL.day
    );

    expect(rows).toEqual([
      { date: '2025-05-10 00:00:00', serverId: base.serverId, count: 1, durationMs: 0 },
    ]);
  });

  it('fills every month in the range with zero rows', async () => {
    const base = await seedOwner();
    await createTestSession({
      ...base,
      startedAt: new Date('2025-01-20T10:00:00Z'),
      durationMs: 600_000,
    });
    await createTestSession({
      ...base,
      startedAt: new Date('2025-03-05T10:00:00Z'),
      durationMs: 900_000,
    });

    const rows = await playsWithDuration(
      new Date('2025-01-01T00:00:00Z'),
      new Date('2025-04-01T00:00:00Z'),
      SERIES_BUCKET_INTERVAL.month
    );

    expect(rows.map(({ date, count, durationMs }) => ({ date, count, durationMs }))).toEqual([
      { date: '2025-01-01 00:00:00', count: 1, durationMs: 600_000 },
      { date: '2025-02-01 00:00:00', count: 0, durationMs: 0 },
      { date: '2025-03-01 00:00:00', count: 1, durationMs: 900_000 },
    ]);
  });

  it('splits watch time by media type to the sum of counted sessions', async () => {
    const base = await seedOwner();
    const startedAt = new Date('2025-05-10T10:00:00Z');
    await createTestSession({ ...base, startedAt, mediaType: 'movie', durationMs: 5_400_000 });
    await createTestSession({ ...base, startedAt, mediaType: 'episode', durationMs: 1_500_000 });
    await createTestSession({ ...base, startedAt, mediaType: 'episode', durationMs: 1_200_000 });
    await createTestSession({
      ...base,
      startedAt,
      mediaType: 'track',
      durationMs: 90_000,
      watched: true,
    });
    await createTestSession({ ...base, startedAt, mediaType: 'track', durationMs: 30_000 });

    const rows = await queryPlaysOverTime({
      rangeStart: new Date('2025-05-10T00:00:00Z'),
      timezone: 'UTC',
      bucketInterval: SERIES_BUCKET_INTERVAL.day,
      serverFilter: sql``,
      endDate: new Date('2025-05-11T00:00:00Z'),
      groupByMediaType: true,
      withDuration: true,
    });
    const direct = await db.execute(
      sql`SELECT SUM(duration_ms)::bigint AS ms FROM sessions WHERE ${countedSessionSql()}`
    );

    expect(
      rows.map(({ mediaType, count, durationMs }) => ({ mediaType, count, durationMs }))
    ).toEqual([
      { mediaType: 'movie', count: 1, durationMs: 5_400_000 },
      { mediaType: 'music', count: 1, durationMs: 90_000 },
      { mediaType: 'show', count: 2, durationMs: 2_700_000 },
    ]);
    expect(rows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0)).toBe(
      Number((direct.rows[0] as { ms: string }).ms)
    );
  });
});

describe('queryBucketEdges', () => {
  it('marks a first bucket the range starts inside and a last bucket still in progress', async () => {
    const edges = await queryBucketEdges({
      bucketInterval: SERIES_BUCKET_INTERVAL.month,
      timezone: 'America/New_York',
      rangeStart: new Date('2025-06-15T16:00:00Z'),
      rangeEnd: new Date(),
    });

    expect(edges).toEqual({ first: true, last: true });
  });

  it('marks nothing for whole past days at day buckets', async () => {
    // New York midnights on either side of the March DST change
    const edges = await queryBucketEdges({
      bucketInterval: SERIES_BUCKET_INTERVAL.day,
      timezone: 'America/New_York',
      rangeStart: new Date('2025-03-01T05:00:00Z'),
      rangeEnd: new Date('2025-03-15T04:00:00Z'),
    });

    expect(edges).toEqual({ first: false, last: false });
  });
});
