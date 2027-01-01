import { describe, expect, it } from 'vitest';
import type {
  DeviceChange,
  DeviceFormatPlays,
  FormatDevice,
  PlaybackDevice,
} from '@tracearr/shared';
import {
  changesOf,
  deviceHints,
  deviceMatrixOf,
  devicePlaysHref,
  deviceRowId,
  mainChange,
  type MatrixCell,
} from './deviceStats';

const cell = (
  platform: string,
  codec: string,
  plays: number,
  videoTranscoded = 0,
  audioOnly = 0
): DeviceFormatPlays => ({ platform, codec, plays, videoTranscoded, audioOnly });

function device(
  userId: string,
  deviceKey: string,
  {
    deviceName = 'Living Room',
    product = 'Plex for Roku',
    day = 1,
  }: {
    deviceName?: string | null;
    product?: string | null;
    day?: number;
  } = {}
): PlaybackDevice {
  return {
    person: {
      userId,
      serverUserId: `${userId}-account`,
      serverUserIds: [`${userId}-account`],
      name: userId,
      thumbUrl: null,
      serverId: null,
    },
    deviceKey,
    deviceId: deviceKey,
    deviceName,
    product,
    lastTranscodedAt: `2026-12-0${day}T20:00:00.000Z`,
  };
}

const formatDevice = (deviceKey: string, changes: DeviceChange[]): FormatDevice => {
  const plays = changes.reduce((sum, change) => sum + change.plays, 0);
  return { ...device('mira', deviceKey), plays, videoTranscoded: plays, changes };
};

const to1080p = (plays: number): DeviceChange => ({
  kind: 'resolution',
  from: '4K',
  to: '1080p',
  plays,
});
const to720p = (plays: number): DeviceChange => ({ ...to1080p(plays), to: '720p' }) as DeviceChange;

const matrixCell = (over: Partial<MatrixCell>): MatrixCell => ({
  plays: 0,
  videoTranscoded: 0,
  audioOnly: 0,
  directPct: 100,
  rawCodecs: ['hevc'],
  ...over,
});

describe('deviceMatrixOf', () => {
  it('leaves out a pair with 4 plays and shows one with 5', () => {
    const matrix = deviceMatrixOf([
      cell('Roku', 'hevc', 5),
      cell('Roku', 'av1', 4),
      cell('Xbox', 'hevc', 4),
    ]);

    expect(matrix).toEqual({
      codecs: ['HEVC'],
      devices: [{ device: 'Roku', codecs: { HEVC: matrixCell({ plays: 5 }) } }],
    });
  });

  it.each([
    [300, 0, 100],
    [300, 1, 99],
    [300, 299, 1],
    [300, 300, 0],
  ])('gives 100 and 0 only without exception: %d plays, %d transcoded', (plays, video, pct) => {
    const { devices } = deviceMatrixOf([cell('Roku', 'hevc', plays, video)]);

    expect(devices[0]?.codecs.HEVC?.directPct).toBe(pct);
  });

  it('orders devices by plays and formats by plays', () => {
    const { codecs, devices } = deviceMatrixOf([
      cell('Roku', 'hevc', 50),
      cell('iOS', 'h264', 40),
      cell('iOS', 'hevc', 30),
      cell('Web', 'h264', 45),
    ]);

    expect(devices.map(({ device }) => device)).toEqual(['iOS', 'Roku', 'Web']);
    expect(codecs).toEqual(['H.264', 'HEVC']);
  });

  it('makes one column of the stored codecs that share a name, with the rates of all its plays', () => {
    const matrix = deviceMatrixOf([
      cell('Roku', 'WMV3', 6, 6),
      cell('Roku', 'VC1', 3, 0, 1),
      cell('Xbox', 'XVID', 3),
      cell('Xbox', 'MPEG4', 2),
      cell('Xbox', 'WMV3', 4),
    ]);

    expect(matrix.codecs).toEqual(['VC-1', 'MPEG-4']);
    expect(matrix.devices.map(({ codecs }) => codecs)).toEqual([
      {
        'VC-1': {
          plays: 9,
          videoTranscoded: 6,
          audioOnly: 1,
          directPct: 33,
          rawCodecs: ['VC1', 'WMV3'],
        },
      },
      { 'MPEG-4': matrixCell({ plays: 5, rawCodecs: ['MPEG4', 'XVID'] }) },
    ]);
  });

  it('rounds 23 direct of 101 to 23', () => {
    const { devices } = deviceMatrixOf([cell('Roku', 'hevc', 101, 78, 4)]);

    expect(devices[0]?.codecs.HEVC).toMatchObject({ plays: 101, directPct: 23 });
  });
});

describe('mainChange', () => {
  it('names the kind that covers half of the transcoded plays', () => {
    const changes: DeviceChange[] = [{ kind: 'unknown', plays: 5 }, to1080p(5)];

    expect(mainChange(changes, 10)).toEqual(to1080p(5));
  });

  it('gives no main change when the largest kind covers under half', () => {
    const changes: DeviceChange[] = [
      to1080p(4),
      { kind: 'subtitles', plays: 3 },
      { kind: 'bitrate', plays: 3 },
    ];

    expect(mainChange(changes, 10)).toBeNull();
  });

  it('gives none when most of it is unknown', () => {
    expect(mainChange([{ kind: 'unknown', plays: 6 }, to1080p(4)], 10)).toBeNull();
  });
});

describe('changesOf', () => {
  it('adds up the same change over several devices', () => {
    const devices = [
      formatDevice('a', [to720p(4), to1080p(3)]),
      formatDevice('b', [to1080p(2), { kind: 'subtitles', plays: 1 }]),
    ];

    expect(changesOf(devices)).toEqual([to1080p(5), to720p(4), { kind: 'subtitles', plays: 1 }]);
  });
});

describe('deviceHints', () => {
  const chrome = (key: string, product: string | null, overrides = {}) =>
    device('mira', key, { product, deviceName: 'Chrome', ...overrides });

  it("names the app inside a cell, where it tells a person's devices apart", () => {
    const plex = chrome('a', 'Plex Web');
    const jellyfin = chrome('b', 'Jellyfin Web');

    expect(deviceHints([plex, jellyfin], true)).toEqual(
      new Map([
        [deviceRowId(plex), { name: 'Plex Web' }],
        [deviceRowId(jellyfin), { name: 'Jellyfin Web' }],
      ])
    );
    expect(deviceHints([plex, jellyfin], false).size).toBe(0);
    expect(deviceHints([plex, device('luca', 'c')], true).size).toBe(0);
  });

  it('falls back to the name, then to the day, inside a cell', () => {
    const office = chrome('a', 'Plex Web', { deviceName: 'Office' });
    const first = chrome('b', 'Plex Web', { day: 1 });
    const unknownApp = chrome('c', null, { day: 2 });

    expect(deviceHints([office, first, unknownApp], true)).toEqual(
      new Map<string, { name: string } | { lastTranscodedAt: string }>([
        [deviceRowId(office), { name: 'Office' }],
        [deviceRowId(first), { lastTranscodedAt: first.lastTranscodedAt }],
        [deviceRowId(unknownApp), { lastTranscodedAt: unknownApp.lastTranscodedAt }],
      ])
    );
  });

  it('names the device only where one person has two of an app', () => {
    const bedroom = device('mira', 'a', { deviceName: 'Bedroom' });
    const office = device('mira', 'b', { deviceName: 'Office' });
    const phone = device('mira', 'c', { deviceName: 'Phone', product: 'Plex for iOS' });
    const other = device('luca', 'd', { deviceName: 'Den' });

    expect(deviceHints([bedroom, office, phone, other], false)).toEqual(
      new Map([
        [deviceRowId(bedroom), { name: 'Bedroom' }],
        [deviceRowId(office), { name: 'Office' }],
      ])
    );
  });

  it('falls back to the last day it transcoded when both names are the same', () => {
    const first = device('mira', 'a', { day: 1 });
    const second = device('mira', 'b', { day: 2 });
    const office = device('mira', 'c', { deviceName: 'Office' });

    expect(deviceHints([first, second, office], false)).toEqual(
      new Map<string, { name: string } | { lastTranscodedAt: string }>([
        [deviceRowId(first), { lastTranscodedAt: first.lastTranscodedAt }],
        [deviceRowId(second), { lastTranscodedAt: second.lastTranscodedAt }],
        [deviceRowId(office), { name: 'Office' }],
      ])
    );
  });

  it('gives the day for a device without a name', () => {
    const unnamed = device('mira', 'a', { deviceName: null });
    const office = device('mira', 'b', { deviceName: 'Office' });

    expect(deviceHints([unnamed, office], false).get(deviceRowId(unnamed))).toEqual({
      lastTranscodedAt: unnamed.lastTranscodedAt,
    });
  });

  it('keeps two people on one shared device apart', () => {
    const mira = device('mira', 'shared');
    const luca = device('luca', 'shared');

    expect(deviceRowId(mira)).not.toBe(deviceRowId(luca));
    expect(deviceHints([mira, luca], false).size).toBe(0);
  });
});

describe('devicePlaysHref', () => {
  const tv = device('luca', '["Den, 2", null]');
  tv.person.serverUserIds.push('luca-emby');
  const link = (cell: Parameters<typeof devicePlaysHref>[1]) =>
    Object.fromEntries(new URL(devicePlaysHref(tv, cell), 'http://web').searchParams);
  const everyLink = {
    userIds: 'luca-account,luca-emby',
    devices: '["Den%2C 2"%2C null]',
    transcodeDecisions: 'transcode',
    minLength: '2m',
  };

  it('asks for the plays a row of a cell counts', () => {
    const cell = { device: 'TV, 2019', codec: 'VC-1', rawCodecs: ['VC1', 'WMV3'] };
    expect(link(cell)).toEqual({
      ...everyLink,
      platforms: 'TV%2C 2019',
      formats: 'VC1,WMV3',
    });
  });

  it('asks for every platform and format without a cell', () => {
    expect(link(null)).toEqual(everyLink);
  });
});
