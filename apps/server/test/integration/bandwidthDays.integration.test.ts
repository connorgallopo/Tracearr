/**
 * Daily bandwidth against a real database: days are the viewer's own, the chart adds up to the
 * card beside it, and the timezone it sets stays inside its transaction.
 *
 * Run with: pnpm --filter @tracearr/server test:integration bandwidthDays
 */

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import type { BandwidthSummary, DailyBandwidthRow, PeopleResponse } from '@tracearr/shared';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
} from '@tracearr/test-utils/factories';
import { createRawPgClient, db, getPoolMax } from '../../src/db/client.js';
import { sessions } from '../../src/db/schema.js';
import { bandwidthRoutes } from '../../src/routes/stats/bandwidth.js';
import { peopleRoutes } from '../../src/routes/stats/people.js';
import { ownerApp } from './ownerApp.js';

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function inject(url: string) {
  app ??= await ownerApp(bandwidthRoutes, peopleRoutes);
  return app.inject({ method: 'GET', url });
}

async function get<T>(url: string): Promise<T> {
  const response = await inject(url);
  expect(response.statusCode).toBe(200);
  return response.json() as T;
}

interface Play {
  at: number;
  bitrate: number | null;
  durationMs: number | null;
}

/** One play every `everyMinutes` between two instants, on two servers in turn. */
async function seedPlays(from: number, to: number, everyMinutes = 97): Promise<Play[]> {
  const accounts: { serverId: string; serverUserId: string }[] = [];
  for (const type of ['plex', 'jellyfin'] as const) {
    const server = await createTestServer({ type });
    const user = await createTestUser({ role: 'member' });
    const account = await createTestServerUser({ userId: user.id, serverId: server.id });
    accounts.push({ serverId: server.id, serverUserId: account.id });
  }
  const plays: Play[] = [];
  for (let at = from; at < to; at += everyMinutes * MIN_MS) {
    const n = plays.length;
    plays.push({
      at,
      bitrate: n % 11 === 0 ? null : 8 * (100 + (n % 37)),
      durationMs: n % 13 === 0 ? null : (n % 50) * MIN_MS,
    });
  }
  await db.insert(sessions).values(
    plays.map((play, n) => ({
      ...accounts[n % 2]!,
      sessionKey: `play-${n}`,
      state: 'stopped' as const,
      mediaType: 'movie' as const,
      mediaTitle: 'Harbor Lights',
      ipAddress: '10.0.0.1',
      startedAt: new Date(play.at),
      lastSeenAt: new Date(play.at),
      bitrate: play.bitrate,
      durationMs: play.durationMs,
    }))
  );
  return plays;
}

function byLocalDay(plays: Play[], timezone: string) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  const days = new Map<string, { sessions: number; bytes: number; peak: number }>();
  for (const play of plays) {
    const day = format.format(play.at);
    const entry = days.get(day) ?? { sessions: 0, bytes: 0, peak: 0 };
    entry.sessions += 1;
    entry.bytes += ((play.bitrate ?? 0) * (play.durationMs ?? 0)) / 8;
    entry.peak = Math.max(entry.peak, play.bitrate ?? 0);
    days.set(day, entry);
  }
  return Object.fromEntries(days);
}

function chartDays(rows: DailyBandwidthRow[]) {
  const days: ReturnType<typeof byLocalDay> = {};
  for (const row of rows) {
    const entry = (days[row.date] ??= { sessions: 0, bytes: 0, peak: 0 });
    entry.sessions += row.sessions;
    entry.bytes += row.totalBytes;
    entry.peak = Math.max(entry.peak, row.peakBitrate);
  }
  return days;
}

async function expectChart(url: string, plays: Play[], timezone: string) {
  const { data } = await get<{ data: DailyBandwidthRow[] }>(`/bandwidth/daily?${url}`);
  const card = await get<BandwidthSummary>(`/bandwidth/summary?${url}`);
  expect(chartDays(data)).toEqual(byLocalDay(plays, timezone));
  expect(data.map((row) => row.date)).toEqual(data.map((row) => row.date).toSorted());
  expect(card.totalSessions).toBe(plays.length);
  expect(data.reduce((sum, row) => sum + row.sessions, 0)).toBe(card.totalSessions);
  expect(data.reduce((sum, row) => sum + row.totalBytes, 0)).toBe(card.totalBytes);
  expect(Math.max(...data.map((row) => row.peakBitrate))).toBe(card.peakBitrate);
  return data;
}

// First local midnight and the one after the last picked day
const PICKED: Record<string, [string, string][]> = {
  'America/New_York': [
    ['2026-12-10T05:00:00Z', '2026-12-15T05:00:00Z'],
    ['2026-03-06T05:00:00Z', '2026-03-11T04:00:00Z'],
    ['2026-10-30T04:00:00Z', '2026-11-04T05:00:00Z'],
  ],
  'Asia/Tokyo': [
    ['2026-12-09T15:00:00Z', '2026-12-14T15:00:00Z'],
    ['2026-03-05T15:00:00Z', '2026-03-10T15:00:00Z'],
    ['2026-10-29T15:00:00Z', '2026-11-03T15:00:00Z'],
  ],
  'Asia/Kolkata': [
    ['2026-12-09T18:30:00Z', '2026-12-14T18:30:00Z'],
    ['2026-03-05T18:30:00Z', '2026-03-10T18:30:00Z'],
    ['2026-10-29T18:30:00Z', '2026-11-03T18:30:00Z'],
  ],
  UTC: [
    ['2026-12-10T00:00:00Z', '2026-12-15T00:00:00Z'],
    ['2026-03-06T00:00:00Z', '2026-03-11T00:00:00Z'],
    ['2026-10-30T00:00:00Z', '2026-11-04T00:00:00Z'],
  ],
};

describe('GET /bandwidth/daily', () => {
  it.each(
    Object.entries(PICKED).flatMap(([timezone, ranges]) =>
      ranges.map(([start, end]) => ({ timezone, start, end }))
    )
  )('puts plays on their own day in $timezone from $start', async ({ timezone, start, end }) => {
    const [from, to] = [Date.parse(start), Date.parse(end)];
    const plays = await seedPlays(from - 2 * DAY_MS, to + 2 * DAY_MS);

    await expectChart(
      `period=custom&startDate=${new Date(from).toISOString()}&endDate=${new Date(to).toISOString()}&timezone=${timezone}`,
      plays.filter((play) => play.at >= from && play.at < to),
      timezone
    );
  });

  it.each(Object.keys(PICKED))(
    'keeps the first partial day of a preset and today in %s',
    async (timezone) => {
      const now = Date.now();
      // Clear of the start by a minute, since the route reads the clock again
      const plays = await seedPlays(now - 9 * DAY_MS + MIN_MS, now);
      const lastPlay = plays.at(-1)!.at;

      const data = await expectChart(
        `period=week&timezone=${timezone}`,
        plays.filter((play) => play.at >= now - 7 * DAY_MS),
        timezone
      );

      expect(data.at(-1)?.date).toBe(
        new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(lastPlay)
      );
    }
  );

  // Each entered 2027 on other clocks than an older set of time zone rules says
  it.each([
    ['America/Edmonton', '2026-12-10T06:00:00Z', '2026-12-15T06:00:00Z'],
    ['America/Winnipeg', '2026-12-10T05:00:00Z', '2026-12-15T05:00:00Z'],
  ])('returns no day outside the range in %s', async (timezone, start, end) => {
    const [from, to] = [Date.parse(start), Date.parse(end)];
    const plays = await seedPlays(from - DAY_MS, to + DAY_MS, 23);

    const { data } = await get<{ data: DailyBandwidthRow[] }>(
      `/bandwidth/daily?period=custom&startDate=${start}&endDate=${end}&timezone=${timezone}`
    );

    expect([...new Set(data.map((row) => row.date))]).toEqual([
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
    ]);
    expect(data.reduce((sum, row) => sum + row.sessions, 0)).toBe(
      plays.filter((play) => play.at >= from && play.at < to).length
    );
  });

  it.each([
    ['PST', 'America/Los_Angeles'],
    ['IST', 'Asia/Kolkata'],
    ['AET', 'Australia/Sydney'],
    ['US/Pacific-New', 'America/Los_Angeles'],
    ['america/new_york', 'America/New_York'],
  ])('reads %s as %s', async (name, timezone) => {
    await seedPlays(Date.parse('2026-12-09T00:00:00Z'), Date.parse('2026-12-16T00:00:00Z'));
    const range = 'period=custom&startDate=2026-12-10T00:00:00Z&endDate=2026-12-15T00:00:00Z';

    expect(await get(`/bandwidth/daily?${range}&timezone=${name}`)).toEqual(
      await get(`/bandwidth/daily?${range}&timezone=${timezone}`)
    );
  });
});

describe('GET /bandwidth/summary', () => {
  it('reads each server on its own and counts a person on both once', async () => {
    const user = await createTestUser({ role: 'member' });
    const startedAt = new Date('2026-12-10T12:00:00Z');
    const seedServer = async (bitrates: (number | null)[], userIds: string[]) => {
      const server = await createTestServer({ type: 'plex' });
      const accounts = await Promise.all(
        userIds.map((userId) => createTestServerUser({ userId, serverId: server.id }))
      );
      await db.insert(sessions).values(
        bitrates.map((bitrate, n) => ({
          serverId: server.id,
          serverUserId: accounts[n % accounts.length]!.id,
          sessionKey: `${server.id}-${n}`,
          state: 'stopped' as const,
          mediaType: 'movie' as const,
          mediaTitle: 'Harbor Lights',
          ipAddress: '10.0.0.1',
          startedAt,
          lastSeenAt: startedAt,
          bitrate,
          durationMs: 3_600_000,
        }))
      );
      return server.id;
    };
    const other = await createTestUser({ role: 'member' });
    const first = await seedServer([null, 1000, 2001, 9000], [user.id, other.id]);
    const second = await seedServer([4000, 5000, 6000], [user.id]);

    const { byServer, ...all } = await get<BandwidthSummary>('/bandwidth/summary?period=all');

    expect(all).toMatchObject({
      totalSessions: 7,
      totalBytes: ((1000 + 2001 + 9000 + 15_000) * 3_600_000) / 8,
      avgBitrate: 3857,
      minBitrate: 1000,
      medianBitrate: 4000,
      peakBitrate: 9000,
      totalHours: 7,
      uniqueUsers: 2,
    });
    expect(byServer?.[first]).toMatchObject({
      totalSessions: 4,
      avgBitrate: 3000,
      minBitrate: 1000,
      medianBitrate: 1500,
      peakBitrate: 9000,
      uniqueUsers: 2,
    });
    expect(byServer?.[second]).toMatchObject({
      totalSessions: 3,
      medianBitrate: 5000,
      uniqueUsers: 1,
    });
  });

  it('answers zeros and no servers for a range with no plays', async () => {
    const summary = await get<BandwidthSummary>('/bandwidth/summary?period=week');
    expect(summary).toMatchObject({
      totalSessions: 0,
      totalBytes: 0,
      medianBitrate: 0,
      uniqueUsers: 0,
    });
    expect(summary.byServer).toEqual({});
  });
});

describe('top people beside the cards', () => {
  it.each([
    ['America/New_York', '2026-12-10T05:00:00Z', '2026-12-15T05:00:00Z'],
    ['Asia/Kolkata', '2026-12-09T18:30:00Z', '2026-12-14T18:30:00Z'],
  ])('count the plays of the picked days in %s', async (timezone, start, end) => {
    await seedPlays(Date.parse(start) - DAY_MS, Date.parse(end) + DAY_MS);

    const card = await get<BandwidthSummary>(
      `/bandwidth/summary?period=custom&startDate=${start}&endDate=${end}&timezone=${timezone}`
    );
    const { data } = await get<PeopleResponse>(
      `/people?rank=data&period=custom&startDate=2026-12-10T00:00:00Z&endDate=2026-12-14T00:00:00Z&timezone=${timezone}`
    );

    expect(data).toHaveLength(2);
    expect(data.reduce((sum, person) => sum + person.bytes, 0)).toBe(card.totalBytes);
  });

  it('count a preset back from now', async () => {
    const now = Date.now();
    await seedPlays(now - 9 * DAY_MS + MIN_MS, now);
    const query = 'period=week&timezone=America/New_York';

    const card = await get<BandwidthSummary>(`/bandwidth/summary?${query}`);
    const { data } = await get<PeopleResponse>(`/people?rank=data&${query}`);

    expect(data.reduce((sum, person) => sum + person.bytes, 0)).toBe(card.totalBytes);
  });
});

describe('the timezone of the connection', () => {
  /** Settings changed on every pooled connection, but for the one the pool sets on opening it. */
  async function changedSettings(): Promise<string[]> {
    const results = await Promise.all(
      Array.from({ length: getPoolMax() }, () =>
        db.execute(sql`
          SELECT pg_backend_pid() AS pid, pg_sleep(0.05)::text,
            ARRAY(
              SELECT name FROM pg_settings
              WHERE source = 'session' AND name <> 'enable_presorted_aggregate'
            ) AS changed
        `)
      )
    );
    const rows = results.flatMap((r) => r.rows as { pid: number; changed: string[] }[]);
    expect(new Set(rows.map((row) => row.pid)).size).toBe(getPoolMax());
    return rows.flatMap((row) => row.changed);
  }

  it('leaves no setting behind after the chart is read', async () => {
    await seedPlays(Date.now() - DAY_MS, Date.now());
    await get('/bandwidth/daily?period=week&timezone=Asia/Tokyo');
    expect(await changedSettings()).toEqual([]);
  });

  it('leaves no setting behind after the query fails', async () => {
    await seedPlays(Date.now() - 97 * MIN_MS, Date.now());
    await db.execute(sql`UPDATE sessions SET bitrate = 2000000000, duration_ms = 9000000000000000`);
    const response = await inject('/bandwidth/daily?period=week&timezone=Asia/Tokyo');
    expect(response.statusCode).toBe(500);
    expect(await changedSettings()).toEqual([]);
  });

  it('leaves no setting behind after the query is canceled', async () => {
    await seedPlays(Date.now() - DAY_MS, Date.now());
    const blocker = createRawPgClient('bandwidth-test');
    await blocker.connect();
    try {
      await blocker.query('BEGIN; LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE');
      const pending = inject('/bandwidth/daily?period=week&timezone=Asia/Tokyo');
      await expect
        .poll(async () => {
          const { rows } = await blocker.query(
            `SELECT pg_cancel_backend(pid) AS canceled FROM pg_locks
             WHERE relation = 'sessions'::regclass AND NOT granted
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
          );
          return rows.length;
        })
        .toBeGreaterThan(0);
      expect((await pending).statusCode).toBe(500);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(await changedSettings()).toEqual([]);
  });
});
