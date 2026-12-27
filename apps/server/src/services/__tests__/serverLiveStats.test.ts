import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { Redis } from 'ioredis';

const { serverHealth } = vi.hoisted(() => ({ serverHealth: vi.fn() }));
vi.mock('../cache.js', () => ({ getCacheService: () => ({ getServerHealth: serverHealth }) }));

import {
  clearServersLiveStats,
  forgetServerLiveStats,
  getServersLiveStats,
  recordServerStatsSample,
  getPluginServerStats,
  getServerLiveStats,
  serverClockShift,
  trimBandwidthStats,
} from '../serverLiveStats.js';
import { PlexClient } from '../mediaServer/plex/client.js';
import { SiloClient } from '../mediaServer/silo/client.js';
import { TofaClient } from '../mediaServer/tofa/client.js';
import { REDIS_KEYS } from '@tracearr/shared';
import silo from '../../test/mediaServerResponses/silo.json' with { type: 'json' };

const serverId = 'srv-1';

function fakeRedis() {
  const multiChain = {
    lpush: vi.fn().mockReturnThis(),
    ltrim: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([]),
  };
  const redis = {
    multi: vi.fn(() => multiChain),
    lindex: vi.fn().mockResolvedValue(null),
    lrange: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    setex: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(0),
  };
  return { redis: redis as unknown as Redis, raw: redis, multiChain };
}

// `at` is deliberately far from RECEIVED_AT - ingest should discard it
const completeSample = {
  at: 1786151199,
  hostCpuUtilization: 3.257,
  processCpuUtilization: 0.622,
  hostMemoryUtilization: 30.042,
  processMemoryUtilization: 0.548,
};

const RECEIVED_AT_MS = 1786158888_400;
const RECEIVED_AT = 1786158888;

describe('recordServerStatsSample', () => {
  let ctx: ReturnType<typeof fakeRedis>;

  beforeEach(() => {
    ctx = fakeRedis();
    vi.useFakeTimers();
    vi.setSystemTime(RECEIVED_AT_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-stamps with our own clock so a drifting plugin host cannot shift its line', async () => {
    await recordServerStatsSample(ctx.redis, serverId, completeSample);

    const [key, payload] = ctx.multiChain.lpush.mock.calls[0] as [string, string];
    expect(key).toContain(serverId);
    expect(JSON.parse(payload)).toEqual({
      at: RECEIVED_AT,
      timespan: 6,
      hostCpuUtilization: 3.257,
      processCpuUtilization: 0.622,
      hostMemoryUtilization: 30.042,
      processMemoryUtilization: 0.548,
    });
    expect(ctx.multiChain.ltrim).toHaveBeenCalledWith(key, 0, 25);
    expect(ctx.multiChain.expire).toHaveBeenCalledWith(key, 240);
    expect(ctx.multiChain.exec).toHaveBeenCalledTimes(1);
  });

  it('skips a duplicate when a reconnect delivers two events in one second', async () => {
    ctx.raw.lindex.mockResolvedValueOnce(JSON.stringify({ at: RECEIVED_AT }));

    await recordServerStatsSample(ctx.redis, serverId, completeSample);

    expect(ctx.multiChain.lpush).not.toHaveBeenCalled();
  });

  it('floors the receive time to a whole second without quantizing to a grid', async () => {
    vi.setSystemTime(1786158892_999);
    await recordServerStatsSample(ctx.redis, serverId, completeSample);

    const [, payload] = ctx.multiChain.lpush.mock.calls[0] as [string, string];
    expect((JSON.parse(payload) as { at: number }).at).toBe(1786158892);
  });

  it('keeps samples with null host metrics so non-Linux hosts still chart', async () => {
    await recordServerStatsSample(ctx.redis, serverId, {
      ...completeSample,
      hostCpuUtilization: null,
      hostMemoryUtilization: null,
    });

    const [, payload] = ctx.multiChain.lpush.mock.calls[0] as [string, string];
    expect(JSON.parse(payload)).toEqual({
      at: RECEIVED_AT,
      timespan: 6,
      hostCpuUtilization: null,
      processCpuUtilization: 0.622,
      hostMemoryUtilization: null,
      processMemoryUtilization: 0.548,
    });
  });

  it('drops samples missing process metrics', async () => {
    await recordServerStatsSample(ctx.redis, serverId, {
      ...completeSample,
      processCpuUtilization: null,
    });

    expect(ctx.raw.multi).not.toHaveBeenCalled();
  });

  it('swallows redis failures', async () => {
    ctx.multiChain.exec.mockRejectedValue(new Error('down'));

    await expect(
      recordServerStatsSample(ctx.redis, serverId, completeSample)
    ).resolves.toBeUndefined();
  });

  it('still writes when the buffer head is corrupt', async () => {
    ctx.raw.lindex.mockResolvedValueOnce('{not json');

    await recordServerStatsSample(ctx.redis, serverId, completeSample);

    expect(ctx.multiChain.lpush).toHaveBeenCalled();
  });
});

describe('getPluginServerStats', () => {
  it('parses buffered points and skips malformed entries', async () => {
    const ctx = fakeRedis();
    const point = {
      at: 100,
      timespan: 6,
      hostCpuUtilization: 1,
      processCpuUtilization: 2,
      hostMemoryUtilization: 3,
      processMemoryUtilization: 4,
    };
    ctx.raw.lrange.mockResolvedValue([JSON.stringify(point), 'not-json']);

    const result = await getPluginServerStats(ctx.redis, serverId);

    expect(result).toEqual([point]);
    expect(ctx.raw.lrange.mock.calls[0]?.[0]).toContain(serverId);
  });

  it('returns empty on redis failure', async () => {
    const ctx = fakeRedis();
    ctx.raw.lrange.mockRejectedValue(new Error('down'));

    expect(await getPluginServerStats(ctx.redis, serverId)).toEqual([]);
  });
});

describe('serverClockShift', () => {
  const now = () => Math.floor(Date.now() / 1000);

  it('leaves a synced server alone so its real sampling lag stays visible', () => {
    expect(serverClockShift([{ at: now() - 4 }])).toBe(0);
  });

  it('drags a slow server back into the window, keeping a plausible lag', () => {
    // 200s behind is a broken clock: shift all but a plausible lag
    expect(serverClockShift([{ at: now() - 200 }])).toBe(185);
  });

  it('pulls a server whose clock runs ahead back to now', () => {
    expect(serverClockShift([{ at: now() + 60 }])).toBe(-60);
  });

  it('anchors on the newest point across every series', () => {
    expect(serverClockShift([{ at: now() - 300 }], [{ at: now() - 2 }])).toBe(0);
  });

  it('is a no-op with no points', () => {
    expect(serverClockShift([], [])).toBe(0);
  });

  it('handles a day and a half of per-second points without overflowing the stack', () => {
    const newest = now() - 4;
    const points = Array.from({ length: 130_000 }, (_, i) => ({ at: newest - i }));
    expect(serverClockShift([], points)).toBe(0);
  });
});

describe('trimBandwidthStats', () => {
  const bandwidthAt = (at: number) => ({ at, timespan: 1, lanBytes: 1, wanBytes: 0 });
  const sampleAt = (at: number, accountId: number, deviceId: number) => ({
    at,
    accountId,
    deviceId,
    lan: true,
    bytes: 1,
  });

  it('keeps the window behind the newest point and only the accounts and devices in it', () => {
    const trimmed = trimBandwidthStats(
      {
        points: [bandwidthAt(1000), bandwidthAt(900), bandwidthAt(10)],
        samples: [sampleAt(1000, 1, 11), sampleAt(10, 2, 22)],
        accounts: [
          { id: 1, name: 'a', thumb: null },
          { id: 2, name: 'b', thumb: null },
        ],
        devices: [
          { id: 11, name: 'tv', platform: null },
          { id: 22, name: 'phone', platform: null },
        ],
      },
      100
    );

    expect(trimmed.points.map((p) => p.at)).toEqual([1000, 900]);
    expect(trimmed.samples.map((s) => s.at)).toEqual([1000]);
    expect(trimmed.accounts.map((a) => a.id)).toEqual([1]);
    expect(trimmed.devices.map((d) => d.id)).toEqual([11]);
  });

  it('measures from the server clock, so a server hours behind keeps its window', () => {
    const stale = Math.floor(Date.now() / 1000) - 6 * 3600;
    const trimmed = trimBandwidthStats(
      {
        points: [bandwidthAt(stale), bandwidthAt(stale - 30)],
        samples: [],
        accounts: [],
        devices: [],
      },
      100
    );
    expect(trimmed.points).toHaveLength(2);
  });
});

describe('getServerLiveStats', () => {
  it('serves plugin-buffered statistics for non-plex servers with empty bandwidth', async () => {
    const ctx = fakeRedis();
    const point = {
      at: 100,
      timespan: 6,
      hostCpuUtilization: 1,
      processCpuUtilization: 2,
      hostMemoryUtilization: 3,
      processMemoryUtilization: 4,
    };
    ctx.raw.lrange.mockResolvedValue([JSON.stringify(point)]);

    const result = await getServerLiveStats(ctx.redis, {
      id: serverId,
      type: 'jellyfin',
      url: 'http://jf.local',
      token: 'tok',
    });

    expect(result).toEqual({
      statistics: [point],
      bandwidth: [],
      bandwidthSamples: [],
      bandwidthAccounts: [],
      bandwidthDevices: [],
    });
    expect(ctx.raw.get).not.toHaveBeenCalled();
  });

  describe('a Silo server', () => {
    const [first, second] = silo.resources;
    if (!first || !second) throw new Error('fixture has two resource readings');
    const server = { type: 'silo' as const, url: 'http://silo.local:8090', token: 'silo-key' };
    const secondAt = Math.floor(Date.parse(second.sampled_at) / 1000);

    /** Redis whose buffer head is the last point pushed, as the real list would be */
    function bufferedRedis() {
      const ctx = fakeRedis();
      ctx.raw.lindex.mockImplementation(() => {
        const last = ctx.multiChain.lpush.mock.calls.at(-1) as [string, string] | undefined;
        return Promise.resolve(last?.[1] ?? null);
      });
      return ctx;
    }

    function pushed(ctx: ReturnType<typeof fakeRedis>) {
      return ctx.multiChain.lpush.mock.calls.map(
        ([, payload]) => JSON.parse(payload as string) as Record<string, unknown>
      );
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse(second.sampled_at) + 1_000);
      vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockResolvedValue(null);
    });

    afterEach(() => {
      clearServersLiveStats();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("charts Silo's own readings from the first read, at Silo's sample time", async () => {
      const ctx = bufferedRedis();
      vi.spyOn(SiloClient.prototype, 'getSystemResources').mockResolvedValue(second);
      vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockResolvedValue([]);

      const result = await getServerLiveStats(ctx.redis, { ...server, id: 'silo-1' });

      expect(pushed(ctx)).toEqual([
        {
          at: secondAt,
          timespan: 5,
          hostCpuUtilization: 2,
          processCpuUtilization: null,
          hostMemoryUtilization: (1163 / 12288) * 100,
          processMemoryUtilization: (1220411392 / 12884901888) * 100,
        },
      ]);
      expect(result).toMatchObject({
        bandwidth: [{ at: secondAt, timespan: 1, lanBytes: 0, wanBytes: 0 }],
        bandwidthSamples: [],
        bandwidthAccounts: [],
        bandwidthDevices: [],
      });
    });

    it("charts Silo's CPU from its second sample, and its CPU and memory when byte counts fail", async () => {
      const ctx = bufferedRedis();
      vi.spyOn(SiloClient.prototype, 'getSystemResources')
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second);
      vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockRejectedValue(new Error('refused'));
      const read = () => getServerLiveStats(ctx.redis, { ...server, id: 'silo-cpu' });

      await read();
      expect((await read()).bandwidth).toEqual([]);

      expect(pushed(ctx).map((p) => p.processCpuUtilization)).toEqual([
        null,
        expect.closeTo(0.0625, 4),
      ]);
    });

    it("charts a point on each read 30 s apart, the web's cadence while a chart is empty", async () => {
      const ctx = bufferedRedis();
      const later = {
        ...second,
        sampled_at: new Date(Date.parse(second.sampled_at) + 30_000).toISOString(),
      };
      vi.spyOn(SiloClient.prototype, 'getSystemResources')
        .mockResolvedValueOnce(second)
        .mockResolvedValueOnce(later);
      const read = () => getServerLiveStats(ctx.redis, { ...server, id: 'silo-backoff' });

      await read();
      await vi.advanceTimersByTimeAsync(30_000);
      await read();

      expect(pushed(ctx).map((p) => p.at)).toEqual([secondAt, secondAt + 30]);
    });

    it('keeps one point for a Silo sample read twice', async () => {
      const ctx = bufferedRedis();
      vi.spyOn(SiloClient.prototype, 'getSystemResources').mockResolvedValue(second);
      const read = () => getServerLiveStats(ctx.redis, { ...server, id: 'silo-same' });

      await read();
      await vi.advanceTimersByTimeAsync(4_000);
      await read();

      expect(ctx.multiChain.lpush).toHaveBeenCalledOnce();
    });

    it('charts nothing from a stale Silo sample', async () => {
      const ctx = bufferedRedis();
      vi.spyOn(SiloClient.prototype, 'getSystemResources').mockResolvedValueOnce({
        ...first,
        stale: true,
      });

      await getServerLiveStats(ctx.redis, { ...server, id: 'silo-stale' });

      expect(ctx.multiChain.lpush).not.toHaveBeenCalled();
    });
  });
});

describe('getServersLiveStats', () => {
  const NOW_MS = Date.parse('2026-12-26T12:00:00Z');
  const plex = {
    id: 'plex-1',
    type: 'plex' as const,
    url: 'http://plex.local',
    token: 't',
    historicalAt: null,
  };
  const tofa = {
    id: 'tofa-1',
    type: 'tofa' as const,
    url: 'http://tofa.local',
    token: 't',
    historicalAt: null,
  };
  const jellyfin = {
    id: 'jf-1',
    type: 'jellyfin' as const,
    url: 'http://jf.local',
    token: 't',
    historicalAt: null,
  };
  const noTraffic = { points: [], samples: [], accounts: [], devices: [] };

  const resource = (at: number) => ({
    at,
    timespan: 6,
    hostCpuUtilization: 1,
    processCpuUtilization: 2,
    hostMemoryUtilization: 3,
    processMemoryUtilization: 4,
  });
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const never = <T>() => new Promise<T>(() => {});
  const iso = (ms: number) => new Date(ms).toISOString();

  let ctx: ReturnType<typeof fakeRedis>;
  let statistics: MockInstance<PlexClient['getServerStatistics']>;
  let bandwidth: MockInstance<PlexClient['getServerBandwidth']>;
  let metrics: MockInstance<TofaClient['getMetrics']>;

  /** One reply, letting the wait for slow servers run out */
  async function poll(...rows: Parameters<typeof getServersLiveStats>[1]) {
    const reply = getServersLiveStats(ctx.redis, rows, true);
    await vi.advanceTimersByTimeAsync(1_000);
    return reply;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    ctx = fakeRedis();
    serverHealth.mockReset().mockResolvedValue(null);
    statistics = vi
      .spyOn(PlexClient.prototype, 'getServerStatistics')
      .mockImplementation(async () => [resource(nowSeconds())]);
    bandwidth = vi
      .spyOn(PlexClient.prototype, 'getServerBandwidth')
      .mockImplementation(async () => ({
        points: [{ at: nowSeconds(), timespan: 1, lanBytes: 5, wanBytes: 7 }],
        samples: [{ at: nowSeconds(), accountId: 1, deviceId: 1, lan: true, bytes: 5 }],
        accounts: [{ id: 1, name: 'Morgan', thumb: null }],
        devices: [],
      }));
    metrics = vi.spyOn(TofaClient.prototype, 'getMetrics');
    vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockResolvedValue(null);
  });

  afterEach(async () => {
    // Lets reads still under way end, so none is shared with the next test
    await vi.advanceTimersByTimeAsync(60_000);
    clearServersLiveStats();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives each server its series and states, without per-account detail', async () => {
    ctx.raw.lrange.mockResolvedValue([JSON.stringify(resource(NOW_MS / 1000 - 3))]);

    const reply = await getServersLiveStats(ctx.redis, [plex, jellyfin], true);

    expect(reply).toEqual({
      fetchedAt: new Date(NOW_MS).toISOString(),
      servers: {
        'plex-1': {
          statistics: [resource(NOW_MS / 1000)],
          statisticsStatus: { state: 'live', readAt: iso(NOW_MS), liveUntil: iso(NOW_MS + 15_000) },
          bandwidth: [{ at: NOW_MS / 1000, timespan: 1, lanBytes: 5, wanBytes: 7 }],
          bandwidthStatus: { state: 'live', readAt: iso(NOW_MS), liveUntil: iso(NOW_MS + 15_000) },
        },
        'jf-1': {
          statistics: [resource(NOW_MS / 1000 - 3)],
          statisticsStatus: {
            state: 'live',
            readAt: iso(NOW_MS - 3_000),
            liveUntil: iso(NOW_MS + 12_000),
          },
          bandwidth: [],
          bandwidthStatus: { state: 'notSupported', readAt: null, liveUntil: null },
        },
      },
    });
  });

  describe('a Silo server', () => {
    const row = { ...tofa, id: 'silo-1', type: 'silo' as const, url: 'http://silo.local' };
    const [session] = silo.sessions.items;
    if (!session) throw new Error('the fixture has no session');
    const sample = silo.resources[1];
    let traffic: MockInstance<SiloClient['getSessionTraffic']>;

    /** The one remote stream, with the bytes Silo counted when asked */
    const stream = (bytes: number) => [
      {
        ...session,
        stream_location: 'remote',
        egress: { bytes, measured_at: iso(Date.now()), series: 's' },
      },
    ];

    beforeEach(() => {
      vi.spyOn(SiloClient.prototype, 'getSystemResources').mockImplementation(async () => ({
        ...sample!,
        sampled_at: iso(Date.now()),
      }));
      traffic = vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockResolvedValue([]);
    });

    it('charts the bytes its streams were sent, second by second, and zero without a stream', async () => {
      const idle = await getServersLiveStats(ctx.redis, [row], true);
      expect(idle.servers['silo-1']).toMatchObject({
        bandwidth: [{ at: NOW_MS / 1000, timespan: 1, lanBytes: 0, wanBytes: 0 }],
        bandwidthStatus: { state: 'live' },
      });

      for (const bytes of [1_000, 26_000]) {
        await vi.advanceTimersByTimeAsync(5_000);
        traffic.mockResolvedValue(stream(bytes));
        await getServersLiveStats(ctx.redis, [row], true);
      }
      const reply = await getServersLiveStats(ctx.redis, [row], true);

      const rows = reply.servers['silo-1']?.bandwidth ?? [];
      expect(rows.map((p) => [p.at - NOW_MS / 1000, p.wanBytes])).toEqual([
        [10, 5_000],
        [9, 5_000],
        [8, 5_000],
        [7, 5_000],
        [6, 5_000],
        [0, 0],
      ]);
      expect(reply.servers['silo-1']?.bandwidthStatus.state).toBe('live');
    });

    it('shows no bandwidth, and its CPU all the same, from a build that does not count bytes', async () => {
      traffic.mockResolvedValue(null);

      const reply = await getServersLiveStats(ctx.redis, [row], true);

      expect(reply.servers['silo-1']).toMatchObject({
        statisticsStatus: { state: 'live' },
        bandwidth: [],
        bandwidthStatus: { state: 'noData' },
      });
    });
  });

  it('answers after 1 s when a server hangs, and one that fails leaves the others alone', async () => {
    metrics.mockImplementation(never);
    const silo = { ...tofa, id: 'silo-down', type: 'silo' as const };
    vi.spyOn(SiloClient.prototype, 'getSystemResources').mockRejectedValue(new Error('refused'));
    vi.spyOn(SiloClient.prototype, 'getSessionTraffic').mockRejectedValue(new Error('refused'));

    const startedAt = Date.now();
    const reply = await poll(plex, { ...tofa, id: 'tofa-hangs' }, silo);

    expect(Date.now() - startedAt).toBe(1_000);
    expect(reply.servers['plex-1']?.statisticsStatus.state).toBe('live');
    expect(reply.servers['tofa-hangs']?.statisticsStatus.state).toBe('pending');
    expect(reply.servers['silo-down']?.statisticsStatus.state).toBe('noData');
  });

  it('finishes a slow read once for everyone asking and serves it on the next reply', async () => {
    const slow = { ...plex, id: 'plex-slow' };
    statistics.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return [resource(nowSeconds())];
    });

    const [first] = await Promise.all([poll(slow), getServersLiveStats(ctx.redis, [slow], true)]);
    expect(first.servers['plex-slow']?.statisticsStatus.state).toBe('pending');
    await poll(slow);
    expect(statistics).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(3_000);
    const next = await poll(slow);

    expect(next.servers['plex-slow']).toMatchObject({
      statistics: [resource(NOW_MS / 1000 + 3)],
      statisticsStatus: { state: 'live', readAt: iso(NOW_MS + 3_000) },
    });
  });

  it('marks the last reading stale after 15 s, drops it after 30 s, and never moves its time', async () => {
    const id = 'plex-stops';
    await poll({ ...plex, id });
    // Plex's client answers a timeout with an empty list
    statistics.mockResolvedValue([]);
    bandwidth.mockResolvedValue(noTraffic);

    await vi.advanceTimersByTimeAsync(13_000);
    const live = await poll({ ...plex, id });
    await vi.advanceTimersByTimeAsync(1_000);
    const stale = await poll({ ...plex, id });
    await vi.advanceTimersByTimeAsync(14_000);
    const gone = await poll({ ...plex, id });

    const readAt = iso(NOW_MS);
    expect(live.servers[id]?.statisticsStatus).toMatchObject({ state: 'live', readAt });
    expect(stale.servers[id]).toMatchObject({
      statistics: [resource(NOW_MS / 1000)],
      statisticsStatus: { state: 'stale', readAt },
      bandwidthStatus: { state: 'stale', readAt },
    });
    expect(gone.servers[id]).toEqual({
      statistics: [],
      statisticsStatus: { state: 'noData', readAt: null, liveUntil: null },
      bandwidth: [],
      bandwidthStatus: { state: 'noData', readAt: null, liveUntil: null },
    });
  });

  it('never asks a historical server', async () => {
    const reply = await poll({ ...plex, id: 'plex-old', historicalAt: new Date(NOW_MS) });

    expect(reply.servers['plex-old']?.statisticsStatus.state).toBe('noData');
    expect(statistics).not.toHaveBeenCalled();
  });

  it('ages a plugin server by its newest sample, not by the read of its buffer', async () => {
    const quiet = { ...jellyfin, id: 'jf-quiet' };
    ctx.raw.lrange.mockResolvedValue([JSON.stringify(resource(NOW_MS / 1000 - 20))]);

    const reply = await poll(quiet);

    expect(reply.servers['jf-quiet']?.statisticsStatus.state).toBe('stale');
  });

  it('asks a server with no data once every 30 s, and a plugin buffer every time', async () => {
    statistics.mockResolvedValue([]);
    bandwidth.mockResolvedValue(noTraffic);
    const rows = [{ ...plex, id: 'plex-no-pass' }, jellyfin] as const;

    for (let i = 0; i < 6; i++) {
      await poll(...rows);
      await vi.advanceTimersByTimeAsync(4_000);
    }
    expect(statistics).toHaveBeenCalledOnce();
    expect(ctx.raw.lrange).toHaveBeenCalledTimes(6);

    await poll(...rows);
    expect(statistics).toHaveBeenCalledTimes(2);
  });

  it('does not ask a server the poller marked down, and asks at once when it is back', async () => {
    const row = { ...plex, id: 'plex-down' };
    statistics.mockResolvedValue([]);
    bandwidth.mockResolvedValue(noTraffic);
    await poll(row);
    expect(statistics).toHaveBeenCalledOnce();

    serverHealth.mockResolvedValue(false);
    const down = await poll(row);
    expect(down.servers['plex-down']?.statisticsStatus.state).toBe('noData');
    expect(statistics).toHaveBeenCalledOnce();

    serverHealth.mockResolvedValue(true);
    statistics.mockImplementation(async () => [resource(nowSeconds())]);
    const back = await poll(row);
    expect(back.servers['plex-down']?.statisticsStatus.state).toBe('live');
  });

  it('asks a server whose health cannot be read', async () => {
    serverHealth.mockRejectedValue(new Error('redis is gone'));

    const reply = await poll({ ...plex, id: 'plex-unknown' });

    expect(reply.servers['plex-unknown']?.statisticsStatus.state).toBe('live');
  });

  it('forgets a server nobody has asked about for as long as the chart shows, however it was removed', async () => {
    metrics.mockResolvedValue({ cadence_secs: 2, history: [] } as never);
    const removed = { ...tofa, id: 'tofa-removed' };
    const first = await poll(removed);
    expect(first.servers['tofa-removed']?.statisticsStatus.state).toBe('noData');
    await vi.advanceTimersByTimeAsync(140_000);
    await poll(plex);

    metrics.mockImplementation(never);
    const again = await poll(removed);

    expect(again.servers['tofa-removed']?.statisticsStatus.state).toBe('pending');
  });

  it('drops the read under way with the server, and never joins or keeps its answer', async () => {
    const row = { ...plex, id: 'plex-moved' };
    let answerOld: (points: ReturnType<typeof resource>[]) => void = () => {};
    statistics.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    bandwidth.mockResolvedValue(noTraffic);
    await poll(row);
    await forgetServerLiveStats(ctx.redis, 'plex-moved');
    expect(ctx.raw.del).toHaveBeenCalledWith(
      REDIS_KEYS.SERVER_STATS_RESOURCES('plex-moved'),
      REDIS_KEYS.SERVER_STATS_BANDWIDTH('plex-moved')
    );

    const reading = poll({ ...row, url: 'http://new.local' });
    ctx.raw.setex.mockClear();
    answerOld([{ ...resource(nowSeconds()), processCpuUtilization: 99 }]);
    const reply = await reading;

    expect(reply.servers['plex-moved']?.statistics).toMatchObject([{ processCpuUtilization: 2 }]);
    expect(statistics).toHaveBeenCalledTimes(2);
    for (const [, , cached] of ctx.raw.setex.mock.calls) expect(cached).not.toContain('99');
  });

  it('stops calling a server live when it answers with the same samples, and never moves them', async () => {
    const row = { ...plex, id: 'plex-frozen' };
    const frozenAt = NOW_MS / 1000;
    statistics.mockImplementation(async () => [resource(frozenAt), resource(frozenAt - 5)]);
    bandwidth.mockImplementation(async () => ({
      ...noTraffic,
      points: [{ at: frozenAt, timespan: 1, lanBytes: 5, wanBytes: 7 }],
    }));

    const states: (string | undefined)[] = [];
    const drawn = new Set<number>();
    for (let i = 0; i < 8; i++) {
      const server = (await poll(row)).servers['plex-frozen'];
      states.push(server?.statisticsStatus.state);
      for (const point of server?.statistics ?? []) drawn.add(point.at);
      await vi.advanceTimersByTimeAsync(4_000);
    }

    expect(states).toEqual(['live', 'live', 'live', 'live', 'stale', 'stale', 'stale', 'noData']);
    expect([...drawn]).toEqual([frozenAt, frozenAt - 5]);
  });

  it('does not call old samples current when the first answer already holds them', async () => {
    const frozenAt = NOW_MS / 1000 - 600;
    statistics.mockImplementation(async () => [resource(frozenAt)]);
    bandwidth.mockResolvedValue(noTraffic);
    const row = { ...plex, id: 'plex-long-frozen' };

    const first = await poll(row);
    await vi.advanceTimersByTimeAsync(16_000);
    const later = await poll(row);

    expect(first.servers['plex-long-frozen']?.statisticsStatus.state).toBe('pending');
    expect(later.servers['plex-long-frozen']?.statisticsStatus.state).toBe('noData');
  });

  it.each([11, 13, 15])(
    'never shows stale on opening a server that samples on, its clock %i s behind',
    async (behind) => {
      const row = { ...plex, id: `plex-opens-${behind}` };
      statistics.mockImplementation(async () => [
        resource(Math.floor(nowSeconds() / 5) * 5 - behind),
      ]);

      const states: (string | undefined)[] = [];
      for (let i = 0; i < 6; i++) {
        states.push((await poll(row)).servers[row.id]?.statisticsStatus.state);
        await vi.advanceTimersByTimeAsync(1_000);
      }

      expect(states[0]).toBe('pending');
      expect(states).not.toContain('stale');
      expect(states.at(-1)).toBe('live');
    }
  );

  it.each([0, 5, 10])('shows a first sample %i s old at once', async (age) => {
    vi.spyOn(SiloClient.prototype, 'getSystemResources').mockResolvedValue({
      ...silo.resources[1],
      sampled_at: iso(NOW_MS - age * 1_000),
    } as never);
    statistics.mockResolvedValue([resource(NOW_MS / 1000 - age)]);
    const siloRow = { ...tofa, id: `silo-first-${age}`, type: 'silo' as const };

    const reply = await poll({ ...plex, id: `plex-first-${age}` }, siloRow);

    for (const server of Object.values(reply.servers)) {
      expect(server.statisticsStatus.state).toBe('live');
    }
  });

  it('keeps an idle tofa live and draws its history once, where it was sampled', async () => {
    const history = [0, 1, 2, 3].map((i) => NOW_MS - 26_000 - i * 30_000).reverse();
    const sample = (t: number) => ({
      t,
      cpu_total: 10,
      cpu_tofa: 2,
      cpu_transcode: 0,
      mem_used: 4,
      mem_total: 16,
      mem_tofa: 1,
    });
    metrics.mockImplementation(
      async () => ({ cadence_secs: 2, history: history.map(sample) }) as never
    );
    const row = { ...tofa, id: 'tofa-idle' };

    const drawn = new Set<number>();
    for (let i = 0; i < 3; i++) {
      const server = (await poll(row)).servers['tofa-idle'];
      expect(server?.statisticsStatus.state).toBe('live');
      const times = (server?.statistics ?? []).map((p) => p.at);
      expect(times).toEqual(times.toSorted((a, b) => b - a));
      for (const at of times) drawn.add(at);
      history.push(Date.now());
      await vi.advanceTimersByTimeAsync(4_000);
    }

    expect(drawn.size).toBe(6);
  });

  it('holds a hung tofa to 15 s although an idle one may be older', async () => {
    metrics.mockImplementation(
      async () =>
        ({
          cadence_secs: 2,
          history: [
            {
              t: Date.now(),
              cpu_total: 1,
              cpu_tofa: 1,
              cpu_transcode: 0,
              mem_used: 1,
              mem_total: 2,
            },
          ],
        }) as never
    );
    const row = { ...tofa, id: 'tofa-stops' };
    await poll(row);
    metrics.mockImplementation(never);

    await vi.advanceTimersByTimeAsync(15_000);

    expect((await poll(row)).servers['tofa-stops']?.statisticsStatus.state).toBe('stale');
  });

  it('keeps Plex CPU current while its bandwidth request hangs', async () => {
    const row = { ...plex, id: 'plex-half' };
    bandwidth.mockImplementation(never);
    for (let i = 0; i < 3; i++) {
      const server = (await poll(row)).servers['plex-half'];
      expect(server?.statisticsStatus).toMatchObject({
        state: 'live',
        readAt: iso(Date.now() - 1_000),
      });
      expect(server?.bandwidthStatus.state).toBe('pending');
      await vi.advanceTimersByTimeAsync(4_000);
    }
  });

  it('keeps bandwidth live on a Plex that streams nothing, whose rows stop with the traffic', async () => {
    const row = { ...plex, id: 'plex-quiet' };
    const last = { at: NOW_MS / 1000 - 300, timespan: 1, lanBytes: 5, wanBytes: 7 };
    bandwidth.mockResolvedValue({ ...noTraffic, points: [last] });

    for (let i = 0; i < 8; i++) {
      const server = (await poll(row)).servers['plex-quiet'];
      expect(server?.bandwidthStatus.state).toBe('live');
      expect(server?.bandwidth).toEqual([last]);
      await vi.advanceTimersByTimeAsync(4_000);
    }
  });

  describe('a Plex that keeps a day of bandwidth rows', () => {
    const row = { ...plex, id: 'plex-long' };
    const point = (at: number) => ({ at, timespan: 1, lanBytes: 5, wanBytes: 7 });
    let rows: ReturnType<typeof point>[];
    const since = () => bandwidth.mock.calls.map((call) => call[1]);

    beforeEach(() => {
      rows = [point(nowSeconds()), point(nowSeconds() - 60), point(nowSeconds() - 86_400)];
      bandwidth.mockImplementation(async (_timespan, from = 0) => ({
        ...noTraffic,
        points: rows.filter(({ at }) => at >= from),
      }));
    });

    it('is asked for all of them once, then only for what the chart shows', async () => {
      const newest = nowSeconds();
      await poll(row);
      await vi.advanceTimersByTimeAsync(4_000);
      rows.unshift(point(nowSeconds()));

      const server = (await poll(row)).servers['plex-long'];

      expect(since()).toEqual([undefined, newest - 136]);
      expect(server?.bandwidth.map(({ at }) => at)).toEqual(rows.slice(0, 3).map(({ at }) => at));
    });

    it('is asked for all of them again when it no longer has the newest row it sent', async () => {
      await poll(row);
      await vi.advanceTimersByTimeAsync(4_000);
      rows = [point(nowSeconds() - 7_200)];

      const server = (await poll(row)).servers['plex-long'];

      expect(since()).toEqual([undefined, expect.any(Number), undefined]);
      expect(server?.bandwidth).toEqual(rows);
      expect(server?.bandwidthStatus.state).toBe('live');
    });

    it('is asked once per read while it is down, and for all of them when it is back', async () => {
      await poll(row);
      const back = bandwidth.getMockImplementation()!;
      bandwidth.mockResolvedValue(noTraffic);
      await vi.advanceTimersByTimeAsync(4_000);
      await poll(row);
      await vi.advanceTimersByTimeAsync(4_000);
      await poll(row);
      expect(since()).toEqual([undefined, expect.any(Number), undefined, undefined]);

      bandwidth.mockImplementation(back);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await poll(row)).servers['plex-long']?.bandwidthStatus.state).toBe('live');
      expect(since().at(-1)).toBeUndefined();
    });

    it('is asked for all of them under a new address', async () => {
      await poll(row);
      await forgetServerLiveStats(ctx.redis, row.id);
      await poll(row);

      expect(since()).toEqual([undefined, undefined]);
    });
  });

  it('ages bandwidth by its own answers once they stop, however well the CPU answers', async () => {
    const row = { ...plex, id: 'plex-quiet-fails' };
    const last = { at: NOW_MS / 1000 - 300, timespan: 1, lanBytes: 5, wanBytes: 7 };
    bandwidth.mockResolvedValueOnce({ ...noTraffic, points: [last] });
    bandwidth.mockResolvedValue(noTraffic);
    await poll(row);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(4_000).then(() => poll(row));

    await vi.advanceTimersByTimeAsync(4_000);
    const server = (await poll(row)).servers['plex-quiet-fails'];

    expect(server?.statisticsStatus.state).toBe('live');
    expect(server?.bandwidthStatus).toMatchObject({ state: 'stale', readAt: iso(NOW_MS) });
  });

  describe.each([
    ['an hour ahead', 3_600],
    ['40 s ahead', 40],
    ['12 s behind', -12],
    ['an hour behind', -3_600],
  ])('a Plex whose clock is %s, with a stream playing', (name, off) => {
    const row = { ...plex, id: `plex-clock${off}` };

    beforeEach(() => {
      bandwidth.mockImplementation(async () => ({
        ...noTraffic,
        points: Array.from({ length: 130 }, (_, i) => ({
          at: nowSeconds() + off - i,
          timespan: 1,
          lanBytes: 5,
          wanBytes: 7,
        })),
      }));
    });

    /** Polls at uneven times, so Plex's 5 s samples are met at every age */
    async function watch() {
      const drawn = { cpu: new Set<number>(), bandwidth: new Set<number>() };
      let last: Awaited<ReturnType<typeof poll>>['servers'][string] | undefined;
      for (let i = 0; i < 12; i++) {
        last = (await poll(row)).servers[row.id];
        const sentAt = nowSeconds() - 1;
        for (const { at } of last?.statistics ?? []) drawn.cpu.add(at);
        for (const { at } of last?.bandwidth ?? []) {
          expect(at).toBeLessThanOrEqual(sentAt + 6);
          expect(at).toBeGreaterThan(sentAt - 160);
          drawn.bandwidth.add(at);
        }
        await vi.advanceTimersByTimeAsync(1_000 + (i % 5) * 1_000);
      }
      return { drawn, last };
    }

    it('sends bandwidth only once it can place it, and moves no sample after that', async () => {
      statistics.mockImplementation(async () => [resource(Math.floor(nowSeconds() / 5) * 5 + off)]);

      const { drawn, last } = await watch();

      expect(last?.statisticsStatus.state).toBe('live');
      expect(last?.bandwidthStatus.state).toBe('live');
      const times = [...drawn.cpu].sort((x, y) => x - y);
      expect(new Set(times.map((at) => at - (times[0] ?? 0)).map((d) => d % 5))).toEqual(
        new Set([0])
      );
    });

    it('takes the clock from bandwidth when the CPU endpoint gives nothing', async () => {
      statistics.mockResolvedValue([]);

      const { last } = await watch();

      expect(last?.bandwidthStatus.state).toBe('live');
      expect(last?.bandwidth.some(({ at }) => at >= nowSeconds() - 30)).toBe(true);
    });
  });

  it('keeps a Silo with a slow clock live and draws each of its samples once', async () => {
    const row = { ...tofa, id: 'silo-slow-clock', type: 'silo' as const };
    vi.spyOn(SiloClient.prototype, 'getSystemResources').mockImplementation(
      async () =>
        ({
          ...silo.resources[1],
          sampled_at: iso(Math.floor(Date.now() / 5_000) * 5_000 - 20_000),
        }) as never
    );

    const states = new Set<string | undefined>();
    let last: Awaited<ReturnType<typeof poll>> | undefined;
    await poll(row);
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(4_000);
      last = await poll(row);
      states.add(last.servers['silo-slow-clock']?.statisticsStatus.state);
    }

    expect([...states]).toEqual(['live']);
    const times = last?.servers['silo-slow-clock']?.statistics.map((p) => p.at) ?? [];
    expect(times.slice(0, -1).map((at, i) => at - (times[i + 1] ?? 0))).toEqual(
      Array.from({ length: 12 }, () => 5)
    );
  });

  it('leaves each Silo sample once in the buffer the per-server endpoint reads', async () => {
    const row = { ...tofa, id: 'silo-shared', type: 'silo' as const };
    vi.spyOn(SiloClient.prototype, 'getSystemResources').mockImplementation(
      async () =>
        ({
          ...silo.resources[1],
          sampled_at: iso(Math.floor(Date.now() / 5_000) * 5_000),
        }) as never
    );
    const list: string[] = [];
    ctx.raw.lindex.mockImplementation(async () => list[0] ?? null);
    ctx.raw.lrange.mockImplementation(async () => [...list]);
    ctx.multiChain.lpush.mockImplementation((_key: string, value: string) => {
      list.unshift(value);
      return ctx.multiChain;
    });

    for (const phoneAsksToo of [false, false, true]) {
      await Promise.all([poll(row), phoneAsksToo && getServerLiveStats(ctx.redis, row)]);
      await vi.advanceTimersByTimeAsync(4_000);
    }
    const phone = await getServerLiveStats(ctx.redis, row);

    const start = NOW_MS / 1000;
    expect(phone.statistics.map((p) => p.at)).toEqual([start + 15, start + 10, start + 5, start]);
  });

  it('ages a Silo that answers with a sample it calls stale', async () => {
    const row = { ...tofa, id: 'silo-stale-sample', type: 'silo' as const };
    const read = vi
      .spyOn(SiloClient.prototype, 'getSystemResources')
      .mockResolvedValue({ ...silo.resources[1], sampled_at: iso(NOW_MS) } as never);
    await poll(row);
    read.mockResolvedValue({ ...silo.resources[1], sampled_at: iso(NOW_MS), stale: true } as never);

    await vi.advanceTimersByTimeAsync(15_000);

    expect((await poll(row)).servers['silo-stale-sample']?.statisticsStatus.state).toBe('stale');
  });

  it('asks a server marked down when nothing polls, since nothing would mark it up', async () => {
    serverHealth.mockResolvedValue(false);

    const reply = await getServersLiveStats(ctx.redis, [{ ...plex, id: 'plex-unpolled' }], false);

    expect(reply.servers['plex-unpolled']?.statisticsStatus.state).toBe('live');
  });
});
