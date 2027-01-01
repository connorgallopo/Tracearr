/**
 * Devices page numbers: plays by device type and format, the devices that transcode, the devices
 * behind one format with what changed, and the hours by what was transcoded. History lists the
 * plays they count.
 *
 * Run with: pnpm --filter @tracearr/server test:integration deviceStats
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  classifyByDimensions,
  DIMENSION_LADDER,
  jellystatPlaybackActivitySchema,
  type DeviceFormatPlays,
  type FormatDevice,
  type HistoryAggregates,
  type HistoryFilterOptions,
  type HistorySessionResponse,
  type LocationStats,
  type PlaybackDevice,
  type PlaybackHoursPoint,
  type PlaybackHoursResponse,
  type TranscodingDevice,
  type UserDevice,
} from '@tracearr/shared';
import {
  createTestUser,
  createTestServer,
  createTestServerUser,
} from '@tracearr/test-utils/factories';
import { createMockRedis } from '@tracearr/test-utils/mocks';
import { devicePlaysHref, type DeviceCell } from '../../../web/src/lib/deviceStats.js';
import { db } from '../../src/db/client.js';
import { sessions } from '../../src/db/schema.js';
import { scopedServerFragment } from '../../src/lib/scope.js';
import { sessionRoutes } from '../../src/routes/sessions/index.js';
import { devicesRoutes } from '../../src/routes/stats/devices.js';
import { locationsRoutes } from '../../src/routes/stats/locations.js';
import { playsRoutes } from '../../src/routes/stats/plays.js';
import { queryUserDevices } from '../../src/routes/users/queries/index.js';
import { geoipService } from '../../src/services/geoip.js';
import { transformActivityToSession } from '../../src/services/jellystat.js';
import {
  queryDeviceFormats,
  queryFormatDevices,
  queryPlaybackHours,
  queryTranscodingDevices,
} from '../../src/services/stats/deviceStats.js';
import {
  queryIdentityRangeStats,
  resolveIdentityWindow,
} from '../../src/services/stats/peopleStats.js';
import { dimensionTierSql } from '../../src/utils/resolutionBuckets.js';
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
  counts: Partial<Record<Decision, number>>,
  fields: Partial<typeof sessions.$inferInsert> = {}
): Promise<string[]> {
  const startedAt = fields.startedAt ?? new Date(Date.now() - 3_600_000);
  const audioDecision = fields.audioDecision ?? 'directplay';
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
      durationMs: 1_800_000,
      platform,
      sourceVideoCodec: 'hevc',
      sourceAudioCodec: 'aac',
      isTranscode: decision === 'transcode' || audioDecision === 'transcode',
      videoDecision: decision,
      audioDecision,
      ...fields,
    }))
  );
  const inserted = await db.insert(sessions).values(rows).returning({ id: sessions.id });
  return inserted.map((row) => row.id);
}

async function get(path: string, query = 'period=week') {
  const app = await ownerApp(devicesRoutes);
  const response = await app.inject({ method: 'GET', url: `${path}?${query}` });
  await app.close();
  expect(response.statusCode).toBe(200);
  return response.json();
}

const rowsOf =
  <T>(path: string) =>
  async (query?: string): Promise<T[]> =>
    ((await get(path, query)) as { data: T[] }).data;

const formatPlays = rowsOf<DeviceFormatPlays>('/devices/formats');
const transcodingDevices = rowsOf<TranscodingDevice>('/devices/transcoding');

const formatDevices = (platform = 'Roku', codec = 'hevc', range = 'period=week') =>
  rowsOf<FormatDevice>('/devices/format')(`${range}&platform=${platform}&codec=${codec}`);

/** The buckets that hold any time; the rest of the range is there as zeros. */
async function filledHours(query: string): Promise<PlaybackHoursPoint[]> {
  const { data } = (await get('/devices/hours', query)) as PlaybackHoursResponse;
  return data.filter(
    (point) => point.videoMs + point.audioOnlyMs + point.eitherMs + point.otherMs > 0
  );
}

describe('plays by device type and format', () => {
  it('counts a play resumed twice once, and as transcoded when one part was', async () => {
    const user = await account();
    const [first] = await play(user, 'Roku', { directplay: 1 });
    await play(user, 'Roku', { transcode: 1 }, { referenceId: first });
    await play(user, 'Roku', { directplay: 1 }, { referenceId: first, audioDecision: 'transcode' });

    expect(await formatPlays()).toEqual([
      { platform: 'Roku', codec: 'hevc', plays: 1, videoTranscoded: 1, audioOnly: 0 },
    ]);
  });

  it('counts a play as audio only when no part transcoded the video', async () => {
    const user = await account();
    const [first] = await play(user, 'Roku', { directplay: 1 }, { audioDecision: 'transcode' });
    await play(user, 'Roku', { directplay: 2 }, { referenceId: first });
    await play(user, 'Roku', { directplay: 1 });

    expect(await formatPlays()).toMatchObject([{ plays: 2, videoTranscoded: 0, audioOnly: 1 }]);
  });

  it('counts a resumed play whose first part is out of range', async () => {
    const user = await account();
    const [old] = await play(
      user,
      'Roku',
      { transcode: 1 },
      { startedAt: new Date(Date.now() - 10 * 86_400_000) }
    );
    await play(user, 'Roku', { directplay: 2 }, { referenceId: old });

    expect(await formatPlays()).toMatchObject([{ plays: 1, videoTranscoded: 0 }]);
  });

  it('lists the most played first, and calls a missing platform Unknown', async () => {
    const user = await account();
    await play(user, 'Roku', { directplay: 2 });
    await play(user, null, { directplay: 2 });
    await play(user, 'Unknown', { directplay: 1 });
    await play(user, 'Roku', { transcode: 1 }, { sourceVideoCodec: 'h264' });

    const rows = await formatPlays();

    expect(rows.map((row) => [row.platform, row.codec, row.plays])).toEqual([
      ['Unknown', 'hevc', 3],
      ['Roku', 'hevc', 2],
      ['Roku', 'h264', 1],
    ]);
  });
});

describe('which plays count', () => {
  const everyRead = async (query: string) => [
    await formatPlays(query),
    await transcodingDevices(query),
    await formatDevices('Roku', 'hevc', query),
    await filledHours(query),
  ];

  it('leaves out plays under two minutes and trailers', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1 }, { durationMs: 119_999 });
    await play(user, 'Roku', { transcode: 1 }, { mediaType: 'trailer' });

    expect(await everyRead('period=week')).toEqual([[], [], [], []]);
    expect((await get('/devices/hours')).data).toEqual([]);
  });

  it('reads only the picked servers and the picked days', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1 }, { startedAt: new Date('2026-12-05T12:00:00Z') });
    await play(user, 'Roku', { transcode: 1 }, { startedAt: new Date('2026-12-08T00:00:00Z') });
    const other = await createTestServer({ type: 'plex' });
    const days = 'period=custom&startDate=2026-12-05T00:00:00Z&endDate=2026-12-08T00:00:00Z';

    expect(await everyRead(`${days}&serverIds=${other.id}&serverIds=${serverId}`)).toMatchObject([
      [{ plays: 1 }],
      [{ transcodedMs: 1_800_000 }],
      [{ plays: 1 }],
      [{ videoMs: 1_800_000 }],
    ]);
    expect(await everyRead(`${days}&serverIds=${other.id}`)).toEqual([[], [], [], []]);
  });

  it('hides plays of accounts outside the scope', async () => {
    const [mine, theirs] = [await account(), await account()];
    await play(mine, 'Roku', { transcode: 1 });
    await play(theirs, 'Roku', { transcode: 3 });
    const read = {
      dateRange: { start: null, end: new Date() },
      timezone: 'UTC',
      serverFilter: scopedServerFragment(
        undefined,
        { userId: crypto.randomUUID(), serverUserIds: [mine], serverIds: [serverId] },
        's.server_id',
        sql`s.server_user_id`
      ),
    };

    expect(await queryDeviceFormats(read)).toMatchObject([{ plays: 1 }]);
    expect(await queryTranscodingDevices(read)).toMatchObject([{ person: { serverUserId: mine } }]);
    expect(await queryFormatDevices({ ...read, platform: 'Roku', codecs: ['hevc'] })).toMatchObject(
      [{ person: { serverUserId: mine } }]
    );
    const filled = (await queryPlaybackHours(read)).filter((bucket) => bucket.videoMs > 0);
    expect(filled).toMatchObject([{ videoMs: 1_800_000 }]);
  });
});

describe('devices that transcode video', () => {
  it('adds up the video transcoded time of each device, the most first', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1, directplay: 1 }, { deviceId: 'den' });
    await play(user, 'Roku', { transcode: 1 }, { deviceId: 'attic', durationMs: 3_600_000 });
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { deviceId: 'attic', sourceVideoCodec: 'h264', durationMs: 600_000 }
    );
    await play(user, 'Roku', { directplay: 1 }, { deviceId: 'hall', audioDecision: 'transcode' });

    const rows = await transcodingDevices();

    expect(rows.map((row) => [row.deviceId, row.transcodedMs])).toEqual([
      ['attic', 4_200_000],
      ['den', 1_800_000],
    ]);
  });

  it('keeps two devices of one person apart when the server sends no device id', async () => {
    const user = await account();
    const app = { product: 'Infuse', deviceId: '' };
    await play(user, 'Roku', { transcode: 2 }, { ...app, playerName: 'Bedroom' });
    await play(user, 'Roku', { transcode: 1 }, { ...app, playerName: 'Kitchen' });
    await play(user, 'Roku', { transcode: 2 }, { ...app, playerName: 'Kitchen', deviceId: null });

    for (const rows of [await transcodingDevices(), await formatDevices()]) {
      expect(rows.map((row) => [row.deviceName, row.product, row.deviceId])).toEqual([
        ['Kitchen', 'Infuse', null],
        ['Bedroom', 'Infuse', null],
      ]);
      expect(new Set(rows.map((row) => row.deviceKey)).size).toBe(2);
    }
  });

  it('calls a device by the name it had last', async () => {
    const user = await account();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    const last = hoursAgo(3);
    const named = (playerName: string, startedAt: Date) =>
      play(user, 'Roku', { transcode: 1 }, { deviceId: 'tv', playerName, startedAt });
    await named('Living Room', last);
    await named('Den', hoursAgo(4));

    for (const rows of [await transcodingDevices(), await formatDevices()]) {
      expect(rows).toMatchObject([
        { deviceName: 'Living Room', lastTranscodedAt: last.toISOString() },
      ]);
    }
  });

  it('dates a device by its last transcoded play, not its last play', async () => {
    const user = await account();
    const monday = new Date('2026-12-07T20:00:00Z');
    const tv = { deviceId: 'tv', playerName: 'Den', product: 'Plex for Roku' };
    await play(user, 'Roku', { transcode: 1 }, { ...tv, startedAt: monday });
    await play(
      user,
      'Roku',
      { directplay: 1 },
      { deviceId: 'tv', playerName: 'Attic', startedAt: new Date('2026-12-11T20:00:00Z') }
    );
    const week = 'period=custom&startDate=2026-12-07T00:00:00Z&endDate=2026-12-14T00:00:00Z';
    const device = {
      lastTranscodedAt: monday.toISOString(),
      deviceName: 'Den',
      product: 'Plex for Roku',
    };

    expect(await transcodingDevices(week)).toMatchObject([device]);
    expect(await formatDevices('Roku', 'hevc', week)).toMatchObject([{ ...device, plays: 2 }]);
  });

  it('keeps the last name and app a device had when its newest play has none', async () => {
    const user = await account();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    const tv = (playerName: string, product: string | null, hours: number) => ({
      deviceId: 'tv',
      playerName,
      product,
      startedAt: hoursAgo(hours),
    });
    await play(user, 'Roku', { transcode: 1 }, tv('Den', 'Plex Web', 30));
    await play(user, 'Roku', { transcode: 1 }, tv('Living Room', 'Plex for Roku', 24));
    await play(user, 'Roku', { transcode: 1 }, tv('', '', 1));
    await play(user, 'Roku', { transcode: 1 }, tv('', null, 0.5));

    for (const rows of [await transcodingDevices(), await formatDevices()]) {
      expect(rows).toMatchObject([
        {
          deviceName: 'Living Room',
          product: 'Plex for Roku',
          lastTranscodedAt: expect.any(String),
        },
      ]);
    }
  });

  it('takes a name the transcoded plays lack from a play that has one', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1 }, { deviceId: 'tv' });
    await play(
      user,
      'Roku',
      { directplay: 1 },
      { deviceId: 'tv', playerName: 'Den', product: 'Plex for Roku' }
    );

    expect(await formatDevices()).toMatchObject([{ deviceName: 'Den', product: 'Plex for Roku' }]);
  });

  it('gives one row to a person whose two accounts are linked', async () => {
    const person = await createTestUser({ role: 'member', name: 'Ada' });
    const other = await createTestServer({ type: 'jellyfin' });
    const first = await createTestServerUser({ userId: person.id, serverId, username: 'ada_plex' });
    const second = await createTestServerUser({
      userId: person.id,
      serverId: other.id,
      username: 'ada_jf',
    });
    const earlier = { deviceId: 'tv', startedAt: new Date(Date.now() - 7_200_000) };
    await play(first.id, 'Roku', { directplay: 1, transcode: 1 }, earlier);
    await play(second.id, 'Roku', { transcode: 1 }, { deviceId: 'tv', serverId: other.id });

    const devices = await transcodingDevices();
    const inCell = await formatDevices();

    for (const rows of [devices, inCell]) {
      expect(rows).toHaveLength(1);
      expect(rows[0]!.person).toMatchObject({
        userId: person.id,
        serverUserId: second.id,
        name: 'Ada',
      });
      expect(rows[0]!.person.serverUserIds.toSorted()).toEqual([first.id, second.id].toSorted());
    }
    expect(devices[0]!.transcodedMs).toBe(3_600_000);
    expect(inCell[0]).toMatchObject({
      plays: 3,
      videoTranscoded: 2,
      changes: [{ kind: 'unknown', plays: 2 }],
    });
  });
});

describe('devices behind a format', () => {
  it('gives a cell and its devices the same totals', async () => {
    const [user, guest] = [await account(), await account()];
    await play(user, 'Roku', { transcode: 1, directplay: 1 }, { deviceId: 'den' });
    const [first] = await play(guest, 'Roku', { directplay: 1 }, { deviceId: 'attic' });
    await play(guest, 'Roku', { transcode: 1 }, { deviceId: 'attic', referenceId: first });
    await play(guest, 'Roku', { transcode: 1, directplay: 1 }, { deviceId: 'attic' });
    await play(user, 'Roku', { transcode: 1 }, { deviceId: 'den', sourceVideoCodec: 'h264' });
    await play(user, 'tvOS', { transcode: 1 }, { deviceId: 'tv' });

    const cell = (await formatPlays()).find(
      (row) => row.platform === 'Roku' && row.codec === 'hevc'
    );
    const devices = await formatDevices();

    expect(cell).toMatchObject({ plays: 5, videoTranscoded: 3 });
    expect(devices.map((row) => [row.deviceId, row.plays, row.videoTranscoded])).toEqual([
      ['attic', 3, 2],
      ['den', 2, 1],
    ]);
  });

  it('counts a play resumed on another device once in the cell and once for each device', async () => {
    const user = await account();
    const [first] = await play(user, 'Roku', { transcode: 1 }, { deviceId: 'den' });
    await play(user, 'Roku', { transcode: 1 }, { deviceId: 'attic', referenceId: first });

    expect(await formatPlays()).toMatchObject([{ plays: 1, videoTranscoded: 1 }]);
    expect(await formatDevices()).toMatchObject([
      { plays: 1, videoTranscoded: 1 },
      { plays: 1, videoTranscoded: 1 },
    ]);
  });

  it('leaves out devices that never transcoded the video, and finds a missing platform', async () => {
    const user = await account();
    await play(user, null, { transcode: 1 }, { deviceId: 'box' });
    await play(user, null, { directplay: 1 }, { deviceId: 'pc', audioDecision: 'transcode' });

    expect(await formatDevices('Unknown')).toMatchObject([{ deviceId: 'box', plays: 1 }]);
  });

  it('reads every codec of a cell together', async () => {
    const user = await account();
    const [first] = await play(user, 'Roku', { transcode: 1 }, { sourceVideoCodec: 'VC1' });
    await play(user, 'Roku', { transcode: 1 }, { sourceVideoCodec: 'WMV3', referenceId: first });
    await play(user, 'Roku', { transcode: 2 }, { sourceVideoCodec: 'WMV3' });
    await play(user, 'Roku', { transcode: 1 });

    expect(await formatDevices('Roku', 'VC1,WMV3')).toMatchObject([{ plays: 3 }]);
    expect(await formatDevices('Roku', 'WMV3')).toMatchObject([{ plays: 3 }]);
    expect(await formatDevices('Roku', 'VC1')).toMatchObject([{ plays: 1 }]);
  });

  it('needs a platform and a codec', async () => {
    const app = await ownerApp(devicesRoutes);
    const status = async (query: string) =>
      (await app.inject({ method: 'GET', url: `/devices/format?${query}` })).statusCode;

    expect(await status('platform=Roku')).toBe(400);
    expect(await status('platform=Roku&codec=,')).toBe(400);
    expect(await status('codec=hevc')).toBe(400);
    expect(await status(`platform=${'x'.repeat(101)}&codec=hevc`)).toBe(400);
    expect(await status(`platform=Roku&codec=${'x'.repeat(51)}`)).toBe(400);
    await app.close();
  });
});

// The History page's own names for what it sends on
const HISTORY_FILTERS: Record<string, string> = {
  userIds: 'serverUserIds',
  devices: 'deviceKeys',
  formats: 'videoCodecs',
};

const historyApp = () =>
  ownerApp(async (scope) => {
    scope.decorate('redis', createMockRedis());
    scope.decorate('requireOwner', async () => undefined);
    await scope.register(sessionRoutes);
  });

/** The plays and their time in History with these filters. */
async function history(filters: URLSearchParams) {
  const app = await historyApp();
  const get = async <T>(path: string): Promise<T> => {
    const response = await app.inject({ method: 'GET', url: `${path}?${filters}` });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  const { data } = await get<HistorySessionResponse>('/history');
  const { playCount, totalWatchTimeMs } = await get<HistoryAggregates>('/history/aggregates');
  await app.close();
  expect(data).toHaveLength(playCount);
  return { plays: playCount, watchedMs: totalWatchTimeMs };
}

/** What History shows after a press on the device's row. */
async function openedPlays(device: PlaybackDevice, cell: DeviceCell | null) {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const filters = new URLSearchParams({ startDate: weekAgo.toISOString() });
  for (const [name, value] of new URL(devicePlaysHref(device, cell), 'http://web').searchParams) {
    if (name === 'minLength') filters.set('excludeShortSessions', String(value === '2m'));
    else filters.set(HISTORY_FILTERS[name] ?? name, value);
  }
  return history(filters);
}

describe('opening the plays of a device in History', () => {
  const tv = { playerName: 'TV', product: 'Plex' };

  it.each<[string, (user: string) => Promise<unknown>, number[], { platform?: string }?]>([
    [
      'a device with direct, short and old plays beside another device',
      async (user) => {
        const old = { deviceId: 'den', startedAt: new Date(Date.now() - 10 * 86_400_000) };
        await play(user, 'Roku', { transcode: 1 }, old);
        await play(user, 'Roku', { transcode: 5, directplay: 2 }, { deviceId: 'den' });
        await play(user, 'Roku', { transcode: 1 }, { deviceId: 'den', durationMs: 60_000 });
        await play(user, 'Roku', { transcode: 2 }, { deviceId: 'attic' });
      },
      [5, 2],
    ],
    [
      'a play under two minutes that was watched to its end',
      (user) =>
        play(
          user,
          'Roku',
          { transcode: 1 },
          { durationMs: 60_000, watched: true, shortSession: true }
        ),
      [1],
    ],
    [
      'a play resumed twice and transcoded in one part',
      async (user) => {
        const den = { deviceId: 'den' };
        const [first] = await play(user, 'Roku', { directplay: 1 }, den);
        await play(user, 'Roku', { transcode: 1 }, { ...den, referenceId: first });
        await play(user, 'Roku', { directplay: 1 }, { ...den, referenceId: first });
      },
      [1],
    ],
    [
      'a play transcoded only after it moved to another device',
      async (user) => {
        const [first] = await play(user, 'Roku', { directplay: 1 }, { deviceId: 'den' });
        await play(user, 'Roku', { transcode: 1 }, { deviceId: 'attic', referenceId: first });
        await play(user, 'Roku', { transcode: 2 }, { deviceId: 'den' });
      },
      [2, 1],
    ],
    [
      'a device without an id beside one with a longer name and one with an id',
      async (user) => {
        await play(user, 'Roku', { transcode: 3 }, tv);
        await play(user, 'Roku', { transcode: 2 }, { ...tv, playerName: 'TV 2' });
        await play(user, 'Roku', { transcode: 1 }, { ...tv, deviceId: 'tv' });
      },
      [3, 2, 1],
    ],
    [
      'a device without an id and without an app',
      async (user) => {
        await play(user, 'Roku', { transcode: 2 }, { ...tv, product: null });
        await play(user, 'Roku', { transcode: 1 }, tv);
      },
      [2, 1],
    ],
    [
      'names with a comma and a percent sign',
      async (user) => {
        const kids = { playerName: 'Kids, 50%2C', product: 'Infuse' };
        await play(user, 'TV, 2019', { transcode: 2 }, kids);
        await play(user, 'TV', { transcode: 1 }, kids);
      },
      [2],
      { platform: 'TV, 2019' },
    ],
    [
      'a device seen under two platforms',
      async (user) => {
        await play(user, 'Roku', { transcode: 2 }, { deviceId: 'den' });
        await play(user, 'Roku TV', { transcode: 1 }, { deviceId: 'den' });
      },
      [2],
    ],
    [
      'a device seen in two formats',
      async (user) => {
        await play(user, 'Roku', { transcode: 2 }, { deviceId: 'den' });
        await play(user, 'Roku', { transcode: 1 }, { deviceId: 'den', sourceVideoCodec: 'h264' });
      },
      [2],
    ],
    [
      'plays without a platform and with one named Unknown',
      async (user) => {
        await play(user, null, { transcode: 2 }, { deviceId: 'den' });
        await play(user, 'Unknown', { transcode: 1 }, { deviceId: 'den' });
        await play(user, 'Roku', { transcode: 1 }, { deviceId: 'den' });
      },
      [3],
      { platform: 'Unknown' },
    ],
    [
      'plays without a video format and trailers',
      async (user) => {
        const den = { deviceId: 'den' };
        await play(user, 'Roku', { transcode: 2 }, den);
        await play(user, 'Roku', { transcode: 1 }, { ...den, sourceVideoCodec: null });
        await play(user, 'Roku', { transcode: 1 }, { ...den, mediaType: 'trailer' });
      },
      [2],
    ],
  ])(
    'lists as many as the page counted: %s',
    async (_, seed, counted, { platform = 'Roku' } = {}) => {
      await seed(await account());
      // Someone else on the same devices
      await seed(await account());

      const inCell = await formatDevices(encodeURIComponent(platform));
      expect(inCell.map((row) => row.videoTranscoded)).toEqual(
        counted.flatMap((plays) => [plays, plays])
      );
      for (const row of inCell) {
        const opened = await openedPlays(row, {
          device: platform,
          codec: 'HEVC',
          rawCodecs: ['hevc'],
        });
        expect(opened.plays).toBe(row.videoTranscoded);
      }
      for (const row of await transcodingDevices()) {
        expect((await openedPlays(row, null)).watchedMs).toBe(row.transcodedMs);
      }
    }
  );

  it('counts and lists a film transcoded without a format, in no cell, and no music', async () => {
    const user = await account();
    const imported = { deviceId: 'den', sourceVideoCodec: null, externalSessionId: 'import-1' };
    await play(user, 'Roku', { transcode: 1, directplay: 1 }, imported);
    await play(user, 'Roku', { directplay: 1 }, { ...imported, audioDecision: 'transcode' });
    const track = { deviceId: 'speaker', sourceVideoCodec: null, mediaType: 'track' as const };
    await play(user, 'Roku', { transcode: 1 }, track);

    const devices = await transcodingDevices();

    expect(devices).toMatchObject([{ deviceId: 'den', transcodedMs: 1_800_000 }]);
    expect(await openedPlays(devices[0]!, null)).toEqual({ plays: 1, watchedMs: 1_800_000 });
    expect(await filledHours('period=week')).toMatchObject([
      { videoMs: 1_800_000, audioOnlyMs: 3_600_000, eitherMs: 0, otherMs: 1_800_000 },
    ]);
    expect(await formatPlays()).toEqual([]);
    expect(await formatDevices()).toEqual([]);
  });

  it('lists the plays of both accounts of a person', async () => {
    const person = await createTestUser({ role: 'member' });
    const other = await createTestServer({ type: 'jellyfin' });
    for (const id of [serverId, other.id]) {
      const { id: accountId } = await createTestServerUser({ userId: person.id, serverId: id });
      await play(accountId, 'Roku', { transcode: 2 }, { deviceId: 'den', serverId: id });
    }

    const [row] = await formatDevices();

    expect(row!.videoTranscoded).toBe(4);
    expect(
      await openedPlays(row!, { device: 'Roku', codec: 'HEVC', rawCodecs: ['hevc'] })
    ).toMatchObject({ plays: 4 });
  });

  it('filters by several devices and several formats', async () => {
    const user = await account();
    for (const deviceId of ['den', 'attic', 'hall']) {
      for (const sourceVideoCodec of ['hevc', 'h264', 'av1']) {
        await play(user, 'Roku', { transcode: 1 }, { deviceId, sourceVideoCodec });
      }
    }
    const filters = (query: string) => history(new URLSearchParams(query));

    expect(await filters('deviceKeys=den,attic')).toMatchObject({ plays: 6 });
    expect(await filters('videoCodecs=hevc,h264')).toMatchObject({ plays: 6 });
    expect(await filters('deviceKeys=den,attic&videoCodecs=hevc,h264')).toMatchObject({ plays: 4 });
  });

  it('says in the platform menu how many plays Unknown lists', async () => {
    const user = await account();
    await play(user, 'Unknown', { directplay: 1 });
    await play(user, null, { directplay: 2 });
    const app = await historyApp();
    const options = await app.inject({ method: 'GET', url: '/filter-options' });
    await app.close();

    expect(options.json<HistoryFilterOptions>().platforms).toEqual([
      { value: 'Unknown', count: 3 },
    ]);
    expect(await history(new URLSearchParams('platforms=Unknown'))).toMatchObject({ plays: 3 });
  });
});

describe('what a transcode changed', () => {
  const uhd = { sourceVideoWidth: 3840, sourceVideoHeight: 2160 };
  const uhdOut = { width: 3840, height: 2160 };

  it('names what changed', async () => {
    const user = await account();
    const transcode = (device: string, fields: Partial<typeof sessions.$inferInsert>) =>
      play(user, 'Roku', { transcode: 1 }, { ...uhd, deviceId: device, ...fields });
    await transcode('smaller', {
      streamVideoDetails: { width: 1920, height: 1080, bitrate: 8000 },
    });
    await transcode('lower', {
      sourceVideoDetails: { bitrate: 20_000 },
      streamVideoDetails: { ...uhdOut, bitrate: 8000 },
    });
    await transcode('same', {
      sourceVideoDetails: { bitrate: 8000 },
      streamVideoCodec: 'H264',
      streamVideoDetails: { ...uhdOut, bitrate: 7900 },
    });
    await transcode('burned', {
      subtitleInfo: { decision: 'burn' },
      streamVideoDetails: { width: 1920, height: 1080 },
    });

    const rows = await formatDevices();

    expect(Object.fromEntries(rows.map((row) => [row.deviceId, row.changes]))).toEqual({
      smaller: [{ kind: 'resolution', from: '4K', to: '1080p', plays: 1 }],
      lower: [{ kind: 'bitrate', plays: 1 }],
      same: [{ kind: 'sameQuality', plays: 1 }],
      burned: [{ kind: 'subtitles', plays: 1 }],
    });
  });

  it('says unknown when the server sent no output bitrate', async () => {
    const user = await account();
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...uhd, sourceVideoDetails: { bitrate: 20_000 }, streamVideoDetails: uhdOut }
    );

    expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 1 }]);
  });

  it.each([
    ['is the same', 'HEVC'],
    ['is not reported', null],
  ])('says unknown at the same quality when the output format %s', async (_, streamVideoCodec) => {
    const user = await account();
    await play(
      user,
      'Roku',
      { transcode: 1 },
      {
        ...uhd,
        streamVideoCodec,
        sourceVideoDetails: { bitrate: 8000 },
        streamVideoDetails: { ...uhdOut, bitrate: 7900 },
      }
    );

    expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 1 }]);
  });

  describe('on a server that reports only the total it sends', () => {
    const live = { ...uhd, sourceVideoDetails: { bitrate: 20_000 }, streamVideoDetails: uhdOut };
    let user: string;

    beforeEach(async () => {
      serverId = (await createTestServer({ type: 'jellyfin' })).id;
      user = await account();
    });

    it('proves a lower bitrate by a total under the source video', async () => {
      await play(user, 'Roku', { transcode: 1 }, { ...live, bitrate: 4000 });

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'bitrate', plays: 1 }]);
    });

    it('proves nothing by a total the sound alone could reach', async () => {
      await play(user, 'Roku', { transcode: 1 }, { ...live, bitrate: 384 });
      await play(user, 'Roku', { transcode: 1 }, { ...live, bitrate: 640 });
      await play(
        user,
        'Roku',
        { transcode: 1 },
        { ...live, sourceAudioDetails: { bitrate: 4000 }, bitrate: 4000 }
      );

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 3 }]);
    });

    it('proves a lower bitrate by a total above the sound', async () => {
      const sound = { sourceAudioDetails: { bitrate: 4000 } };
      await play(user, 'Roku', { transcode: 1 }, { ...live, ...sound, bitrate: 8000 });

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'bitrate', plays: 1 }]);
    });

    it('reads the total an import keeps beside the video details', async () => {
      const imported = (id: string, total: number) => ({
        ...live,
        externalSessionId: id,
        streamVideoDetails: { ...uhdOut, bitrate: total },
        bitrate: total,
      });
      await play(user, 'Roku', { transcode: 1 }, imported('jellystat-3', 8000));
      await play(user, 'Roku', { transcode: 1 }, imported('jellystat-4', 384));

      const [device] = await formatDevices();

      expect(device!.changes).toHaveLength(2);
      expect(device!.changes).toEqual(
        expect.arrayContaining([
          { kind: 'bitrate', plays: 1 },
          { kind: 'unknown', plays: 1 },
        ])
      );
    });

    it('never proves the same quality', async () => {
      await play(user, 'Roku', { transcode: 1 }, { ...live, bitrate: 20_000 });
      await play(
        user,
        'Roku',
        { transcode: 1 },
        {
          ...uhd,
          externalSessionId: 'jellystat-1',
          sourceVideoDetails: { bitrate: 1500 },
          sourceAudioDetails: { bitrate: 384 },
          streamVideoDetails: { ...uhdOut, bitrate: 1500 },
          bitrate: 1500,
        }
      );

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 2 }]);
    });

    it('does not read the total of an imported play that has no output bitrate', async () => {
      await play(
        user,
        'Roku',
        { transcode: 1 },
        { ...live, externalSessionId: 'jellystat-2', bitrate: 20 }
      );

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 1 }]);
    });
  });

  describe('on a server whose bitrates cannot be compared', () => {
    let user: string;

    beforeEach(async () => {
      serverId = (await createTestServer({ type: 'silo' })).id;
      user = await account();
    });

    it('says unknown at the same size, whatever the bitrates are', async () => {
      await play(
        user,
        'Roku',
        { transcode: 1 },
        {
          sourceVideoHeight: 1080,
          sourceVideoDetails: { bitrate: 5000 },
          streamVideoDetails: { height: 1080, bitrate: 4500 },
          bitrate: 4500,
        }
      );

      expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 1 }]);
    });

    it('still names a smaller picture and burned-in subtitles', async () => {
      const smaller = { sourceVideoHeight: 2160, streamVideoDetails: { height: 1080 } };
      await play(user, 'Roku', { transcode: 2 }, smaller);
      await play(
        user,
        'Roku',
        { transcode: 1 },
        { ...smaller, subtitleInfo: { decision: 'burn' } }
      );

      expect((await formatDevices())[0]!.changes).toEqual([
        { kind: 'resolution', from: '4K', to: '1080p', plays: 2 },
        { kind: 'subtitles', plays: 1 },
      ]);
    });
  });

  it('does not read the total where the server reports the video on its own', async () => {
    const user = await account();
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...uhd, sourceVideoDetails: { bitrate: 20_000 }, streamVideoDetails: uhdOut, bitrate: 4000 }
    );

    expect((await formatDevices())[0]!.changes).toEqual([{ kind: 'unknown', plays: 1 }]);
  });

  it('reads the tier of a height without a width', async () => {
    const user = await account();
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { sourceVideoHeight: 2160, streamVideoDetails: { height: 1080 } }
    );

    expect((await formatDevices())[0]!.changes).toEqual([
      { kind: 'resolution', from: '4K', to: '1080p', plays: 1 },
    ]);
  });

  it('gives a resumed play one change, the first that matches any transcoded part', async () => {
    const user = await account();
    const [first] = await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...uhd, sourceVideoDetails: { bitrate: 20_000 }, streamVideoDetails: uhdOut }
    );
    const part = { ...uhd, referenceId: first };
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...part, streamVideoDetails: { width: 1280, height: 720 } }
    );
    await play(user, 'Roku', { directplay: 1 }, { ...part, subtitleInfo: { decision: 'burn' } });
    await play(user, 'Roku', { transcode: 2 }, { ...uhd, subtitleInfo: { decision: 'burn' } });

    const [row] = await formatDevices();

    expect(row).toMatchObject({ plays: 3, videoTranscoded: 3 });
    expect(row!.changes).toEqual([
      { kind: 'subtitles', plays: 2 },
      { kind: 'resolution', from: '4K', to: '720p', plays: 1 },
    ]);
  });
});

describe('a transcode that does not say whether it was the video', () => {
  const combined = { audioDecision: 'transcode' };

  /** A play as the Jellystat import stores one that Jellystat calls "Transcode" and no more. */
  async function importFromJellystat(
    user: string,
    transcoding: { VideoCodec: string; Width: number; Height: number; IsAudioDirect?: boolean }
  ) {
    const activity = jellystatPlaybackActivitySchema.parse({
      Id: crypto.randomUUID(),
      UserId: 'jf-user',
      NowPlayingItemId: 'jf-item',
      NowPlayingItemName: 'Harbor Lights',
      PlaybackDuration: 1800,
      ActivityDateInserted: new Date().toISOString(),
      PlayMethod: 'Transcode',
      Client: 'Jellyfin Roku',
      DeviceName: 'Den',
      DeviceId: 'den',
      MediaStreams: [
        { Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160, BitRate: 20_000_000 },
        { Type: 'Audio', Codec: 'truehd', Channels: 8, BitRate: 4_000_000, IsDefault: true },
      ],
      TranscodingInfo: { AudioCodec: 'aac', Container: 'ts', Bitrate: 20_640_000, ...transcoding },
    });
    const noPlace = geoipService.lookup('');
    await db.insert(sessions).values(transformActivityToSession(activity, serverId, user, noPlace));
  }

  const everyCard = async () => ({
    cells: await formatPlays(),
    list: (await transcodingDevices()).map((row) => row.transcodedMs),
    inCell: (await formatDevices('Roku', 'HEVC')).map((row) => row.videoTranscoded),
    hours: await filledHours('period=week'),
  });

  it.each([
    ['in the hours of sound when Jellystat converted only that', false, 1, 1_800_000, 0],
    ['in no hours of transcoding when Jellystat had a remux', true, 0, 0, 1_800_000],
  ])('is a direct video, %s', async (_, IsAudioDirect, audioOnly, audioOnlyMs, otherMs) => {
    const copied = { VideoCodec: 'hevc', Width: 3840, Height: 2160, IsVideoDirect: true };
    await importFromJellystat(await account(), { ...copied, IsAudioDirect });

    expect(await everyCard()).toMatchObject({
      cells: [{ plays: 1, videoTranscoded: 0, audioOnly }],
      list: [],
      inCell: [],
      hours: [{ videoMs: 0, audioOnlyMs, eitherMs: 0, otherMs }],
    });
  });

  it.each([
    ['format', { VideoCodec: 'h264', Width: 3840, Height: 2160 }],
    ['size', { VideoCodec: 'hevc', Width: 1920, Height: 1080 }],
  ])('is a video transcode when the output has another %s', async (_, transcoding) => {
    await importFromJellystat(await account(), transcoding);

    expect(await everyCard()).toMatchObject({
      cells: [{ plays: 1, videoTranscoded: 1 }],
      list: [1_800_000],
      inCell: [1],
      hours: [{ videoMs: 1_800_000, eitherMs: 0 }],
    });
  });

  it('is in the hours and nowhere else when an import says only that subtitles were burned in', async () => {
    const burned = { externalSessionId: 'import-1', subtitleInfo: { decision: 'burn' } };
    const same = { ...combined, sourceVideoCodec: 'HEVC', streamVideoCodec: 'HEVC' };
    await play(await account(), 'Roku', { transcode: 1 }, { ...burned, ...same });

    expect(await everyCard()).toMatchObject({
      cells: [],
      list: [],
      inCell: [],
      hours: [{ videoMs: 0, eitherMs: 1_800_000 }],
    });
  });

  it.each([
    ['plex', 1],
    ['jellyfin', 0],
    ['emby', 0],
  ] as const)('reads an import at half the bitrate by what %s reports', async (type, proven) => {
    serverId = (await createTestServer({ type })).id;
    const halved = {
      ...combined,
      externalSessionId: 'import-1',
      sourceVideoCodec: 'HEVC',
      streamVideoCodec: 'HEVC',
      sourceVideoDetails: { bitrate: 20_000 },
      streamVideoDetails: { bitrate: 10_000 },
    };
    await play(await account(), 'Roku', { transcode: 1 }, halved);

    expect(await everyCard()).toMatchObject({
      cells: proven ? [{ plays: 1, videoTranscoded: 1 }] : [],
      list: proven ? [1_800_000] : [],
      inCell: proven ? [1] : [],
      hours: [{ videoMs: proven * 1_800_000, eitherMs: (1 - proven) * 1_800_000 }],
    });
  });

  it('is a video transcode when Tracearr read both decisions itself', async () => {
    const same = { ...combined, sourceVideoCodec: 'HEVC', streamVideoCodec: 'HEVC' };
    await play(await account(), 'Roku', { transcode: 1 }, same);

    expect(await everyCard()).toMatchObject({
      cells: [{ plays: 1, videoTranscoded: 1 }],
      list: [1_800_000],
      inCell: [1],
      hours: [{ videoMs: 1_800_000, eitherMs: 0 }],
    });
  });

  it('is not counted in a cell when another part of the play was direct', async () => {
    const user = await account();
    const imported = { externalSessionId: 'import-1', deviceId: 'den' };
    const [first] = await play(user, 'Roku', { directplay: 1 }, imported);
    await play(user, 'Roku', { transcode: 1 }, { ...imported, ...combined, referenceId: first });
    await play(user, 'Roku', { transcode: 1, directplay: 1 }, { deviceId: 'den' });

    expect(await formatPlays()).toMatchObject([{ plays: 2, videoTranscoded: 1, audioOnly: 0 }]);
    expect(await formatDevices()).toMatchObject([{ plays: 2, videoTranscoded: 1 }]);
  });

  it('counts a play as transcoded when another part proves it', async () => {
    const user = await account();
    const imported = { externalSessionId: 'import-1', deviceId: 'den' };
    const [first] = await play(user, 'Roku', { transcode: 1 }, { ...imported, ...combined });
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...imported, ...combined, referenceId: first, streamVideoCodec: 'h264' }
    );

    expect(await formatPlays()).toMatchObject([{ plays: 1, videoTranscoded: 1 }]);
    expect(await formatDevices()).toMatchObject([{ plays: 1, videoTranscoded: 1 }]);
  });
});

describe('hours played', () => {
  it('puts every play of any source in one part, as many hours as Activity and live TV', async () => {
    const user = await account();
    const hours = (count: number) => ({ durationMs: count * 3_600_000 });
    const imported = (id: string) => ({ externalSessionId: id, sourceVideoCodec: null });
    const both = { audioDecision: 'transcode' };
    const track = { mediaType: 'track' as const, sourceVideoCodec: null };
    const captured = { ...both, streamVideoCodec: 'h264' };
    await play(user, 'Roku', { transcode: 1 }, { ...captured, ...hours(1) });
    await play(user, 'Roku', { directplay: 1 }, { ...imported('101'), ...hours(2) });
    await play(user, 'Roku', { transcode: 1 }, { ...imported('102'), ...both, ...hours(4) });
    await play(
      user,
      'Roku',
      { transcode: 1 },
      { ...imported('pr-1'), audioDecision: 'copy', ...hours(8) }
    );
    await play(user, 'Roku', { transcode: 1 }, { ...track, ...both, ...hours(16) });
    await play(user, 'Roku', { directplay: 1 }, { ...track, ...hours(32) });
    const live = { mediaType: 'live' as const, sourceVideoCodec: null };
    await play(user, 'Roku', { directplay: 1 }, { ...live, ...hours(64) });
    await play(user, 'Roku', { transcode: 1 }, { mediaType: 'trailer', ...hours(128) });

    const parts = await filledHours('period=week');
    const app = await ownerApp(playsRoutes);
    const activity = await app.inject({
      method: 'GET',
      url: '/plays?period=week&buckets=range&groupBy=mediaType',
    });
    await app.close();
    const activityMs = activity
      .json<{ data: { durationMs: number }[] }>()
      .data.reduce((sum, row) => sum + row.durationMs, 0);

    expect(parts).toMatchObject([
      {
        videoMs: 9 * 3_600_000,
        audioOnlyMs: 16 * 3_600_000,
        eitherMs: 4 * 3_600_000,
        otherMs: 98 * 3_600_000,
      },
    ]);
    const [part] = parts;
    expect(part!.videoMs + part!.audioOnlyMs + part!.eitherMs + part!.otherMs).toBe(
      activityMs + 64 * 3_600_000
    );
  });

  it('splits the hours of each bucket by what was transcoded', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1 }, { durationMs: 3_600_000 });
    await play(user, 'Roku', { directplay: 1 }, { audioDecision: 'transcode' });
    await play(user, 'Roku', { directplay: 1 }, { durationMs: 7_200_000 });

    expect(await filledHours('period=month')).toEqual([
      {
        date: expect.any(String),
        videoMs: 3_600_000,
        audioOnlyMs: 1_800_000,
        eitherMs: 0,
        otherMs: 7_200_000,
      },
    ]);
  });

  it('puts a play at 23:30 local time in its own local day', async () => {
    const user = await account();
    await play(user, 'Roku', { transcode: 1 }, { startedAt: new Date('2026-12-11T04:30:00Z') });
    const query =
      'period=custom&startDate=2026-12-01T05:00:00Z&endDate=2026-12-21T05:00:00Z&timezone=America/New_York';

    const { data, meta } = (await get('/devices/hours', query)) as PlaybackHoursResponse;

    expect(meta.bucket).toBe('day');
    expect(data).toHaveLength(20);
    expect(data[0]!.date).toBe('2026-12-01 00:00:00');
    expect(data.filter((point) => point.videoMs > 0)).toEqual([
      { date: '2026-12-10 00:00:00', videoMs: 1_800_000, audioOnlyMs: 0, eitherMs: 0, otherMs: 0 },
    ]);
  });
});

describe('dimensionTierSql', () => {
  it('names the tier classifyByDimensions does', async () => {
    const sizes: [number | null, number | null][] = [
      [null, null],
      [0, 0],
      [320, 240],
      [1920, 800],
      ...DIMENSION_LADDER.flatMap(({ minWidth, minHeight }): [number | null, number | null][] => [
        [minWidth, null],
        [minWidth - 1, null],
        [null, minHeight],
        [null, minHeight - 1],
        [minWidth - 1, minHeight - 1],
        [0, minHeight],
      ]),
    ];

    const tiers = await Promise.all(
      sizes.map(async ([width, height]) => {
        const tier = dimensionTierSql(sql`${width}::int`, sql`${height}::int`);
        const result = await db.execute<{ tier: string | null }>(sql`SELECT ${tier} AS tier`);
        return result.rows[0]!.tier;
      })
    );

    expect(tiers).toEqual(sizes.map(([width, height]) => classifyByDimensions(width, height)));
  });
});

describe('which plays share a device', () => {
  it('is one answer on the Devices page, the person page and the map', async () => {
    const user = await account();
    const place = { geoCity: 'Ogden', geoCountry: 'US' };
    let minutes = 60;
    const from = (
      deviceId: string | null,
      playerName: string | null,
      product: string | null,
      referenceId?: string
    ) =>
      play(
        user,
        'Roku',
        { transcode: 1 },
        {
          deviceId,
          playerName,
          product,
          referenceId,
          startedAt: new Date(Date.now() - minutes-- * 60_000),
          ...place,
        }
      );
    await from(null, 'Chrome', 'Plex Web');
    await from('', 'Chrome', 'Plex Web');
    await from('', 'Chrome', 'Infuse');
    await from('abc', 'Kitchen', 'Plex Web');
    await from('abc', null, 'Plex Web');
    const [resumed] = await from('abc', null, 'Infuse');
    await from('tv', 'Den', 'Infuse', resumed);
    await from(null, null, 'Infuse');
    await from(null, '', null);

    const app = await ownerApp(locationsRoutes);
    const map = (await app.inject({ url: '/locations?period=week' })).json<{
      data: LocationStats[];
    }>();
    await app.close();
    const person = await queryUserDevices(db, user);

    const { devices: top } = await queryIdentityRangeStats({
      serverUserIds: [user],
      hasProfiles: false,
      resolvedServerIds: undefined,
      window: resolveIdentityWindow({ period: 'week' }),
    });
    const named = (device: Pick<UserDevice, 'playerName' | 'product' | 'device' | 'platform'>) => [
      device.playerName,
      device.product,
      device.device,
      device.platform,
    ];

    expect(await transcodingDevices()).toHaveLength(6);
    expect(map.data.map((row) => row.deviceCount)).toEqual([6]);
    expect(person).toHaveLength(6);
    expect(top).toEqual(
      top.map((row) => {
        const listed = person.find((device) => String(named(device)) === String(named(row)));
        return expect.objectContaining({ sessions: listed?.sessionCount, directPlayRate: 0 });
      })
    );
    expect(top).toHaveLength(5);
    expect(
      person
        .filter((device) => !device.deviceId)
        .map((device) => [device.playerName, device.product, device.sessionCount])
        .sort()
    ).toEqual(
      [
        ['Chrome', 'Plex Web', 2],
        ['Chrome', 'Infuse', 1],
        [null, 'Infuse', 1],
        [null, null, 1],
      ].sort()
    );
  });
});
