/**
 * Hour and 6-hour buckets of a short custom range on GET /stats/plays, in local time across a
 * clock change.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playsShortRange
 */

import { describe, it, expect } from 'vitest';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
  createTestSession,
} from '@tracearr/test-utils/factories';
import { playsRoutes } from '../../src/routes/stats/plays.js';
import { ownerApp } from './ownerApp.js';

async function plays(start: string, end: string, playAt: string, timezone = 'America/New_York') {
  const server = await createTestServer({ type: 'plex' });
  const user = await createTestUser({ role: 'member' });
  const account = await createTestServerUser({ userId: user.id, serverId: server.id });
  await createTestSession({
    serverId: server.id,
    serverUserId: account.id,
    mediaType: 'movie',
    startedAt: new Date(playAt),
    durationMs: 1_800_000,
  });
  const app = await ownerApp(playsRoutes);
  const response = await app.inject({
    url: `/plays?period=custom&startDate=${start}&endDate=${end}&timezone=${timezone}&buckets=range`,
  });
  await app.close();
  expect(response.statusCode).toBe(200);
  const { data, meta } = response.json() as {
    data: { date: string; count: number }[];
    meta: { bucket: string };
  };
  return {
    bucket: meta.bucket,
    times: data.map((row) => row.date.slice(5, 16)),
    withPlays: data.filter((row) => row.count > 0).map((row) => row.date.slice(5, 16)),
  };
}

const hours = (day: string, skipped: number[] = []) =>
  Array.from({ length: 24 }, (_, hour) => hour)
    .filter((hour) => !skipped.includes(hour))
    .map((hour) => `${day} ${String(hour).padStart(2, '0')}:00`);

describe('GET /stats/plays, short custom ranges', () => {
  it('leaves out the hour the clocks skip', async () => {
    const result = await plays(
      '2026-03-08T05:00:00.000Z',
      '2026-03-09T04:00:00.000Z',
      '2026-03-08T07:30:00.000Z'
    );
    expect(result).toEqual({
      bucket: 'hour',
      times: hours('03-08', [2]),
      withPlays: ['03-08 03:00'],
    });
  });

  it('reads a short zone name as Node does, for which IST is India and not +02', async () => {
    const [start, end] = ['2026-12-10T00:00:00.000Z', '2026-12-11T00:00:00.000Z'];
    const result = await plays(start, end, '2026-12-10T10:10:00.000Z', 'IST');
    expect(result.withPlays).toEqual(['12-10 15:00']);
  });

  it('puts both passes of a repeated hour in one bucket', async () => {
    const result = await plays(
      '2026-11-01T04:00:00.000Z',
      '2026-11-02T05:00:00.000Z',
      '2026-11-01T06:30:00.000Z'
    );
    expect(result).toEqual({
      bucket: 'hour',
      times: hours('11-01'),
      withPlays: ['11-01 01:00'],
    });
  });

  it.each([
    ['one short day', '2026-03-06T05:00:00.000Z', '2026-03-13T04:00:00.000Z'],
    ['one long day', '2026-10-30T04:00:00.000Z', '2026-11-06T05:00:00.000Z'],
  ])('draws 7 days with %s in 28 buckets', async (_name, start, end) => {
    const result = await plays(start, end, start);
    expect(result.bucket).toBe('6hours');
    expect(new Set(result.times).size).toBe(28);
    expect(result.times).toHaveLength(28);
  });
});
