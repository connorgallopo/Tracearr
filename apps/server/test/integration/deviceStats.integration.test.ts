/**
 * Devices page numbers: shares are of every transcode in the range, the summary covers every
 * session in the range, and device health lists the most transcoded devices first.
 *
 * Run with: pnpm --filter @tracearr/server test:integration deviceStats
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { sessions } from '../../src/db/schema.js';
import { devicesRoutes } from '../../src/routes/stats/devices.js';
import { ownerApp } from './ownerApp.js';

type Decision = 'directplay' | 'transcode';

let serverId: string;

beforeEach(async () => {
  serverId = (await createTestServer({ type: 'plex' })).id;
});

async function account(): Promise<string> {
  const user = await createTestUser({ role: 'member' });
  return (await createTestServerUser({ userId: user.id, serverId })).id;
}

async function play(
  serverUserId: string,
  platform: string | null,
  counts: Partial<Record<Decision, number>>
): Promise<void> {
  const startedAt = new Date(Date.now() - 3_600_000);
  const rows = (Object.entries(counts) as [Decision, number][]).flatMap(([decision, count]) =>
    Array.from({ length: count }, () => ({
      serverId,
      serverUserId,
      sessionKey: crypto.randomUUID(),
      state: 'stopped' as const,
      mediaType: 'movie' as const,
      mediaTitle: 'Harbor Lights',
      ipAddress: '10.0.0.1',
      startedAt,
      lastSeenAt: startedAt,
      platform,
      sourceVideoCodec: 'hevc',
      sourceAudioCodec: 'aac',
      videoDecision: decision,
      audioDecision: 'directplay',
    }))
  );
  await db.insert(sessions).values(rows);
}

async function get(path: string) {
  const app = await ownerApp(devicesRoutes);
  const response = await app.inject({ method: 'GET', url: `${path}?period=week` });
  await app.close();
  expect(response.statusCode).toBe(200);
  return response.json();
}

describe('share of transcodes', () => {
  it('divides a hotspot by every transcode, not only the ones listed', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 3 });
    for (let i = 0; i < 11; i++) await play(user, `Player ${i}`, { transcode: 1 });

    const body = await get('/device-compatibility/hotspots');

    expect(body.data).toHaveLength(10);
    expect(body.totalTranscodes).toBe(14);
    expect(body.data[0]).toMatchObject({ device: 'Roku', pctOfTotalTranscodes: 21.4 });
  });

  it('divides a person by every transcode, not only the ones listed', async () => {
    await play(await account(), 'Roku', { transcode: 3 });
    for (let i = 0; i < 11; i++) await play(await account(), 'Roku', { transcode: 1 });

    const body = await get('/device-compatibility/top-transcoding-users');

    expect(body.data).toHaveLength(10);
    expect(body.totalTranscodes).toBe(14);
    expect(body.data[0]).toMatchObject({ transcodeCount: 3, pctOfTotalTranscodes: 21.4 });
  });
});

describe('device health order', () => {
  it('puts the device with the most transcoded sessions first', async () => {
    const user = await account();
    await play(user, 'Direct', { directplay: 9 });
    await play(user, 'Rare', { transcode: 2 });
    await play(user, 'Busy', { directplay: 20, transcode: 5 });

    const body = await get('/device-compatibility/health');

    expect(body.data.map((row: { device: string }) => row.device)).toEqual([
      'Busy',
      'Rare',
      'Direct',
    ]);
  });
});

describe('sessions with no platform', () => {
  it('are one row with the ones named Unknown', async () => {
    const user = await account();
    await play(user, null, { directplay: 2, transcode: 2 });
    await play(user, 'Unknown', { transcode: 3 });

    const health = await get('/device-compatibility/health');
    expect(health.data).toMatchObject([
      { device: 'Unknown', sessions: 7, directPlayCount: 2, transcodeCount: 5 },
    ]);

    const hotspots = await get('/device-compatibility/hotspots');
    expect(hotspots.data).toMatchObject([
      { device: 'Unknown', transcodeCount: 5, pctOfTotalTranscodes: 100 },
    ]);

    // Fewer than five sessions of a pair are left out, and each half here has fewer
    const matrix = await get('/device-compatibility/matrix');
    expect(matrix.devices).toMatchObject([
      { device: 'Unknown', codecs: { hevc: { sessions: 7 } } },
    ]);
  });
});

describe('device summary', () => {
  it('counts every session in the range, rare combinations included', async () => {
    const user = await account();
    await play(user, 'Chrome', { directplay: 6 });
    await play(user, 'Roku', { directplay: 2, transcode: 4 });
    await play(user, 'Kodi', { transcode: 3 });

    const { summary, data } = await get('/device-compatibility');

    expect(summary).toMatchObject({ totalSessions: 15, directPlayPct: 53, uniqueDevices: 3 });
    expect(
      data.map((row: { deviceType: string; sessionCount: number }) => [
        row.deviceType,
        row.sessionCount,
      ])
    ).toEqual(
      expect.arrayContaining([
        ['Chrome', 6],
        ['Roku', 6],
      ])
    );
    expect(data).toHaveLength(2);
  });
});
