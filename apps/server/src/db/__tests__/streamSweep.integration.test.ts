import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { LOCAL_NETWORK_COUNTRY } from '@tracearr/shared';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../client.js';
import { scopedServerFragment } from '../../lib/scope.js';
import {
  queryConcurrentStreams,
  queryHoursByBitrate,
  queryPeakBitrate,
} from '../../routes/stats/queries.js';

async function seedServer() {
  const server = await createTestServer();
  const user = await createTestUser();
  const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
  return { serverId: server.id, serverUserId: serverUser.id };
}

type Base = Awaited<ReturnType<typeof seedServer>>;

function stream(
  base: Base,
  from: string | Date,
  to: string | Date | null,
  extra: Partial<Parameters<typeof createTestSession>[0]> = {}
) {
  const startedAt = new Date(from);
  const stoppedAt = to === null ? null : new Date(to);
  return createTestSession({
    ...base,
    startedAt,
    stoppedAt,
    // Played straight through unless a test says otherwise
    durationMs: stoppedAt && stoppedAt.getTime() - startedAt.getTime(),
    ...extra,
  });
}

const HOUR_MS = 3_600_000;

function concurrent(
  rangeStart: string | Date | null,
  rangeEnd: string | Date,
  interval: string,
  tz = 'UTC'
) {
  return queryConcurrentStreams({
    rangeStart: rangeStart === null ? null : new Date(rangeStart),
    rangeEnd: new Date(rangeEnd),
    bucketInterval: interval,
    timezone: tz,
    serverFilter: sql``,
  });
}

function peak(
  rangeStart: string | Date,
  rangeEnd: string | Date,
  remoteOnly = true,
  interval = '1 day'
) {
  return queryPeakBitrate({
    rangeStart: new Date(rangeStart),
    rangeEnd: new Date(rangeEnd),
    bucketInterval: interval,
    timezone: 'UTC',
    serverFilter: sql``,
    remoteOnly,
  });
}

describe('concurrent streams over the shared sweep', () => {
  it('gives every bucket a stream runs straight through its level', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:10:00Z', '2025-05-10T23:20:00Z');

    const rows = await concurrent('2025-05-10T18:00:00Z', '2025-05-11T00:00:00Z', '1 hour');

    expect(rows.map(({ hour, total }) => ({ hour, total }))).toEqual([
      { hour: '2025-05-10 18:00:00+00', total: 0 },
      { hour: '2025-05-10 19:00:00+00', total: 0 },
      { hour: '2025-05-10 20:00:00+00', total: 1 },
      { hour: '2025-05-10 21:00:00+00', total: 1 },
      { hour: '2025-05-10 22:00:00+00', total: 1 },
      { hour: '2025-05-10 23:00:00+00', total: 1 },
    ]);
  });

  it('counts a stream still playing up to now', async () => {
    const base = await seedServer();
    const now = new Date();
    await stream(base, new Date(now.getTime() - 10 * 60_000), null);

    const rows = await concurrent(new Date(now.getTime() - 24 * HOUR_MS), now, '1 hour');

    expect(rows.at(-1)?.total).toBe(1);
  });

  it('ignores a never-stopped row older than the active-session floor', async () => {
    const base = await seedServer();
    const now = new Date();
    // Inside the 24 hour reach of a 7 day range, so only the floor keeps it out
    await stream(base, new Date(now.getTime() - 7.5 * 24 * HOUR_MS), null);

    const rows = await concurrent(new Date(now.getTime() - 7 * 24 * HOUR_MS), now, '1 hour');

    expect(rows.filter((row) => row.total > 0)).toEqual([]);
  });

  it('cuts day buckets in the request timezone', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-11T03:30:00Z', '2025-05-11T04:00:00Z');

    // New York midnights, May 10 to May 12
    const rows = await concurrent(
      '2025-05-10T04:00:00Z',
      '2025-05-12T04:00:00Z',
      '1 day',
      'America/New_York'
    );

    expect(rows.map(({ hour, total }) => ({ hour, total }))).toEqual([
      { hour: '2025-05-10 04:00:00+00', total: 1 },
      { hour: '2025-05-11 04:00:00+00', total: 0 },
    ]);
  });

  it('counts a stream that starts as another stops once', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z');
    await stream(base, '2025-05-10T21:00:00Z', '2025-05-10T22:00:00Z');

    const rows = await concurrent('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', '1 day');

    expect(rows.map(({ total }) => total)).toEqual([1]);
  });

  it('keeps the Concurrent Streams split by playback decision', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T22:00:00Z');
    await stream(base, '2025-05-10T21:00:00Z', '2025-05-10T23:00:00Z', { isTranscode: true });

    const rows = await concurrent('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', '1 day');

    expect(rows).toEqual([
      {
        hour: '2025-05-10 00:00:00+00',
        total: 2,
        direct: 1,
        directStream: 0,
        transcode: 1,
        audioTranscode: 0,
      },
    ]);
  });

  it('counts a stream for 24 hours from its start at most', async () => {
    const base = await seedServer();
    const rangeStart = new Date('2025-05-10T18:00:00Z');
    const hoursBefore = (hours: number) => new Date(rangeStart.getTime() - hours * HOUR_MS);
    await stream(base, hoursBefore(24), '2025-05-10T20:00:00Z');
    await stream(base, hoursBefore(23), '2025-05-10T20:00:00Z');

    const rows = await concurrent(rangeStart, '2025-05-11T00:00:00Z', '1 hour');

    expect(rows.map(({ total }) => total)).toEqual([1, 0, 0, 0, 0, 0]);
  });

  it('leaves music out', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z');
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { mediaType: 'track' });

    const rows = await concurrent('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', '1 day');

    expect(rows.map(({ total }) => total)).toEqual([1]);
  });
});

describe('the sweep over all time and one server', () => {
  it('starts all time at the first stream with a row for every bucket to now', async () => {
    const base = await seedServer();
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const dayBefore = (days: number) => new Date(today.getTime() - days * 24 * HOUR_MS);
    const firstStart = new Date(dayBefore(3).getTime() + HOUR_MS);
    await stream(base, firstStart, new Date(firstStart.getTime() + HOUR_MS), { bitrate: 8_000 });
    const days = [3, 2, 1, 0].map((back) => dayBefore(back).toISOString().slice(0, 10));

    const now = new Date();
    const [streams, bitrate] = await Promise.all([
      concurrent(null, now, '1 day'),
      queryPeakBitrate({
        rangeStart: null,
        rangeEnd: now,
        bucketInterval: '1 day',
        timezone: 'UTC',
        serverFilter: sql``,
        remoteOnly: true,
      }),
    ]);

    expect(streams.map(({ hour, total }) => ({ hour, total }))).toEqual(
      days.map((day, index) => ({ hour: `${day} 00:00:00+00`, total: index === 0 ? 1 : 0 }))
    );
    expect(bitrate.combined.map(({ date, peakKbps }) => ({ date, peakKbps }))).toEqual(
      days.map((day, index) => ({ date: `${day} 00:00:00`, peakKbps: index === 0 ? 8_000 : 0 }))
    );
  });

  it('counts only the streams of the servers asked for', async () => {
    const a = await seedServer();
    const b = await seedServer();
    await stream(a, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { bitrate: 10_000 });
    await stream(b, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { bitrate: 4_000 });
    await stream(b, '2025-05-10T20:10:00Z', '2025-05-10T20:50:00Z', { bitrate: 4_000 });
    const range = {
      rangeStart: new Date('2025-05-10T00:00:00Z'),
      rangeEnd: new Date('2025-05-11T00:00:00Z'),
      bucketInterval: '1 day',
      timezone: 'UTC',
      serverFilter: scopedServerFragment([a.serverId], 'all'),
    };

    const [streams, bitrate] = await Promise.all([
      queryConcurrentStreams(range),
      queryPeakBitrate({ ...range, remoteOnly: true }),
    ]);

    expect(streams.map(({ total }) => total)).toEqual([1]);
    expect(bitrate.combined.map(({ peakKbps, streams }) => ({ peakKbps, streams }))).toEqual([
      { peakKbps: 10_000, streams: 1 },
    ]);
    expect(bitrate.byServer).toEqual([]);
  });
});

describe('peak combined bitrate', () => {
  it('adds bitrates of streams running at the same moment', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { bitrate: 12_000 });
    await stream(base, '2025-05-10T20:30:00Z', '2025-05-10T21:30:00Z', { bitrate: 8_000 });

    const { combined } = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z');

    expect(combined).toEqual([
      {
        date: '2025-05-10 00:00:00',
        peakKbps: 20_000,
        peakAt: '2025-05-10T20:30:00.000Z',
        streams: 2,
      },
    ]);
  });

  it('treats a missing bitrate as zero', async () => {
    const base = await seedServer();
    const session = await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z');
    await db.execute(sql`UPDATE sessions SET bitrate = NULL WHERE id = ${session.id}`);

    const { combined } = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z');

    expect(combined.map(({ peakKbps, streams }) => ({ peakKbps, streams }))).toEqual([
      { peakKbps: 0, streams: 1 },
    ]);
  });

  it('leaves local streams out when asked', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T22:00:00Z', {
      bitrate: 50_000,
      geoCountry: LOCAL_NETWORK_COUNTRY,
    });
    await stream(base, '2025-05-10T21:00:00Z', '2025-05-10T23:00:00Z', { bitrate: 5_000 });

    const remote = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', true);
    const all = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', false);

    expect(remote.combined.map((point) => point.peakKbps)).toEqual([5_000]);
    expect(all.combined.map((point) => point.peakKbps)).toEqual([55_000]);
  });

  it('gives the peak of the sum, not the sum of each server peak', async () => {
    const a = await seedServer();
    const b = await seedServer();
    await stream(a, '2025-05-10T20:00:00Z', '2025-05-10T20:30:00Z', { bitrate: 10_000 });
    await stream(b, '2025-05-10T21:00:00Z', '2025-05-10T21:30:00Z', { bitrate: 10_000 });

    const { combined, byServer } = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z');

    expect(combined.map((point) => point.peakKbps)).toEqual([10_000]);
    expect(
      byServer
        .map(({ serverId, points }) => ({ serverId, peaks: points.map((p) => p.peakKbps) }))
        .sort((x, y) => x.serverId.localeCompare(y.serverId))
    ).toEqual([a.serverId, b.serverId].sort().map((serverId) => ({ serverId, peaks: [10_000] })));
  });

  it('counts music', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { bitrate: 10_000 });
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', {
      bitrate: 320,
      mediaType: 'track',
    });

    const { combined } = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z');

    expect(combined.map(({ peakKbps, streams }) => ({ peakKbps, streams }))).toEqual([
      { peakKbps: 10_320, streams: 2 },
    ]);
  });

  it('returns no byServer entries for one server', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z');

    const { combined, byServer } = await peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z');

    expect(combined).toHaveLength(1);
    expect(byServer).toEqual([]);
  });

  it('adds up the hours spent at each bitrate', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T21:00:00Z', '2025-05-10T22:00:00Z', { bitrate: 10_000 });

    const hours = await queryHoursByBitrate({
      rangeStart: new Date('2025-05-10T20:00:00Z'),
      rangeEnd: new Date('2025-05-11T00:00:00Z'),
      serverFilter: sql``,
      remoteOnly: true,
    });

    expect(hours.streamingSeconds).toBe(3600);
    expect(hours.stepKbps).toBe(1_000);
    expect(hours.bands).toHaveLength(10);
    expect(hours.bands.filter((band) => band.seconds > 0)).toEqual([
      { fromKbps: 9_000, seconds: 3600 },
    ]);
  });

  it('has no bands when no stream in the range has a bitrate', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T21:00:00Z', '2025-05-10T22:00:00Z', { bitrate: 0 });

    const hours = await queryHoursByBitrate({
      rangeStart: new Date('2025-05-10T20:00:00Z'),
      rangeEnd: new Date('2025-05-11T00:00:00Z'),
      serverFilter: sql``,
      remoteOnly: true,
    });

    expect(hours.bands).toEqual([]);
    expect(hours.streamingSeconds).toBe(3600);
  });

  it('returns empty series and no bands when there are no sessions', async () => {
    const range = {
      rangeStart: new Date('2025-05-10T20:00:00Z'),
      rangeEnd: new Date('2025-05-11T00:00:00Z'),
      serverFilter: sql``,
      remoteOnly: true,
    };

    const [series, hours] = await Promise.all([
      queryPeakBitrate({ ...range, bucketInterval: '1 hour', timezone: 'UTC' }),
      queryHoursByBitrate(range),
    ]);

    expect(series).toEqual({ combined: [], byServer: [] });
    expect(hours).toEqual({ stepKbps: 1_000, bands: [], streamingSeconds: 0 });
  });
});

/** Per UTC hour from `lo` up to `hi`, `level` where the hour overlaps [from, to), else 0. */
function hourlyLevels(lo: Date, hi: Date, from: Date, to: Date, level: number): number[] {
  const levels: number[] = [];
  for (
    let hour = Math.floor(lo.getTime() / HOUR_MS) * HOUR_MS;
    hour < hi.getTime();
    hour += HOUR_MS
  ) {
    const start = Math.max(hour, lo.getTime());
    const end = Math.min(hour + HOUR_MS, hi.getTime());
    levels.push(from.getTime() < end && to.getTime() > start ? level : 0);
  }
  return levels;
}

describe('time a stream was playing', () => {
  const day = {
    rangeStart: new Date('2025-05-10T00:00:00Z'),
    rangeEnd: new Date('2025-05-11T00:00:00Z'),
    serverFilter: sql``,
    remoteOnly: true,
  };

  it('leaves paused time out of bitrate but not out of concurrent streams', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T23:00:00Z', {
      bitrate: 10_000,
      durationMs: HOUR_MS,
      pausedDurationMs: 2 * HOUR_MS,
    });
    const range = ['2025-05-10T20:00:00Z', '2025-05-10T23:00:00Z'] as const;

    const [streams, bitrate, hours] = await Promise.all([
      concurrent(...range, '1 hour'),
      peak(...range, true, '1 hour'),
      queryHoursByBitrate(day),
    ]);

    expect(streams.map(({ total }) => total)).toEqual([1, 1, 1]);
    expect(bitrate.combined.map(({ peakKbps }) => peakKbps)).toEqual([10_000, 0, 0]);
    expect(hours.streamingSeconds).toBe(3600);
  });

  it('counts a stopped row with no watch time in concurrent streams only', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T20:00:00Z', '2025-05-10T21:00:00Z', { durationMs: null });

    const [streams, bitrate, hours] = await Promise.all([
      concurrent('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z', '1 day'),
      peak('2025-05-10T00:00:00Z', '2025-05-11T00:00:00Z'),
      queryHoursByBitrate(day),
    ]);

    expect(streams.map(({ total }) => total)).toEqual([1]);
    expect(bitrate).toEqual({ combined: [], byServer: [] });
    expect(hours).toEqual({ stepKbps: 1_000, bands: [], streamingSeconds: 0 });
  });

  it('counts a row three days long for its first 24 hours', async () => {
    const base = await seedServer();
    await stream(base, '2025-05-10T00:00:00Z', '2025-05-13T00:00:00Z', { bitrate: 10_000 });
    const range = ['2025-05-09T00:00:00Z', '2025-05-14T00:00:00Z'] as const;

    const [streams, bitrate, hours] = await Promise.all([
      concurrent(...range, '1 day'),
      peak(...range),
      queryHoursByBitrate({ ...day, rangeStart: new Date(range[0]), rangeEnd: new Date(range[1]) }),
    ]);

    expect(streams.map(({ total }) => total)).toEqual([0, 1, 0, 0, 0]);
    expect(bitrate.combined.map(({ peakKbps }) => peakKbps)).toEqual([0, 10_000, 0, 0, 0]);
    expect(hours.streamingSeconds).toBe(24 * 3600);
  });

  it('counts a paused stream still open in bitrate up to its pause and in concurrent up to now', async () => {
    const base = await seedServer();
    const now = new Date();
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    // Paused for over an hour, so at least one whole hourly bucket lies after the pause
    await stream(base, minutesAgo(180), null, {
      state: 'paused',
      lastPausedAt: minutesAgo(90),
      pausedDurationMs: 0,
      bitrate: 10_000,
    });
    const range = { ...day, rangeStart: minutesAgo(240), rangeEnd: now };

    const [streams, bitrate, hours] = await Promise.all([
      concurrent(range.rangeStart, now, '1 hour'),
      peak(range.rangeStart, now, true, '1 hour'),
      queryHoursByBitrate(range),
    ]);

    expect(streams.at(-1)?.total).toBe(1);
    expect(bitrate.combined.map(({ peakKbps }) => peakKbps)).toEqual(
      hourlyLevels(range.rangeStart, now, minutesAgo(180), minutesAgo(90), 10_000)
    );
    expect(hours.streamingSeconds).toBeCloseTo(90 * 60, 3);
  });

  it('counts a row still playing no further than its progress and a minute', async () => {
    const base = await seedServer();
    const now = new Date();
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    const startedAt = minutesAgo(180);
    await stream(base, startedAt, null, {
      state: 'playing',
      progressMs: 30 * 60_000,
      totalDurationMs: 45 * 60_000,
      bitrate: 10_000,
    });
    const range = { ...day, rangeStart: minutesAgo(240), rangeEnd: now };

    const [streams, bitrate, hours] = await Promise.all([
      concurrent(range.rangeStart, now, '1 hour'),
      peak(range.rangeStart, now, true, '1 hour'),
      queryHoursByBitrate(range),
    ]);

    const capped = new Date(startedAt.getTime() + 31 * 60_000);
    expect(hours.streamingSeconds).toBeCloseTo(31 * 60, 3);
    expect(bitrate.combined.map(({ peakKbps }) => peakKbps)).toEqual(
      hourlyLevels(range.rangeStart, now, startedAt, capped, 10_000)
    );
    expect(streams.map(({ total }) => total)).toEqual(
      hourlyLevels(range.rangeStart, now, startedAt, now, 1)
    );
  });
});
