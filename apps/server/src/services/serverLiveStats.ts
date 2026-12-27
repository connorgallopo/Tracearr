/**
 * Live server stats (CPU/RAM and bandwidth). Plex and tofa are fetched behind a
 * short Redis cache; Jellyfin/Emby arrive as SSE plugin events into a rolling
 * buffer, so their charts empty when a plugin goes quiet. Silo's readings are
 * fetched like tofa's and kept in the same buffer, one point per Silo sample.
 * Its bandwidth is worked out here, from the bytes it has sent each session.
 */

import type { Redis } from 'ioredis';
import {
  BANDWIDTH_STATS_CONFIG,
  CACHE_TTL,
  LIVE_STATS_STALE_SECONDS,
  liveStatsGapSeconds,
  liveStatsRetentionSeconds,
  REDIS_KEYS,
  SERVER_PROFILES,
  SERVER_STATS_CONFIG,
  assertNever,
  type LiveStatsStatus,
  type ServerBandwidthDataPoint,
  type ServerLiveReadings,
  type ServerProfile,
  type ServerResourceDataPoint,
  type ServersLiveStats,
  type ServerType,
} from '@tracearr/shared';
import { createLogger } from '../utils/logger.js';
import { getCacheService } from './cache.js';
import { PlexClient } from './mediaServer/plex/client.js';
import type { PlexBandwidthStats, PlexStatisticsDataPoint } from './mediaServer/plex/parser.js';
import { SiloClient } from './mediaServer/silo/client.js';
import { parseSiloResources } from './mediaServer/silo/parser.js';
import {
  countSiloTraffic,
  isSiloQuiet,
  newSiloTraffic,
  type SiloTraffic,
} from './mediaServer/silo/traffic.js';
import type { SiloSystemResources } from './mediaServer/silo/types.js';
import { TofaClient } from './mediaServer/tofa/client.js';
import { parseTofaMetrics } from './mediaServer/tofa/parser.js';

const log = createLogger('live-stats');

interface ServerRow {
  id: string;
  type: ServerType;
  url: string;
  token: string;
}

type ServerConnection = Omit<ServerRow, 'type'>;

export interface PluginStatsSample {
  at: number;
  hostCpuUtilization: number | null;
  processCpuUtilization: number | null;
  hostMemoryUtilization: number | null;
  processMemoryUtilization: number | null;
}

// SSE plugin timer period as of 0.4.x; labels the sample, never positions it
const PLUGIN_SAMPLE_INTERVAL_SECONDS = 6;

const PLUGIN_STATS_WINDOW = Math.ceil(
  (SERVER_STATS_CONFIG.WINDOW_SECONDS * 1.3) / PLUGIN_SAMPLE_INTERVAL_SECONDS
);

// Outlives the chart window so a dropped plugin drains rather than blanking
const PLUGIN_STATS_TTL_SECONDS = SERVER_STATS_CONFIG.WINDOW_SECONDS * 2;

// Coalesce concurrent misses per key so a hung upstream (10s client timeout)
// costs one in-flight request instead of one per poll tick per viewer
const inFlight = new Map<string, Promise<unknown>>();

async function cachedFetch<T>(
  redis: Redis,
  key: string,
  ttlSeconds: number,
  fetch: () => Promise<T>
): Promise<T> {
  try {
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit) as T;
  } catch {
    // Redis unavailable or corrupt entry; fall through to a live fetch
  }

  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;

  const load = async () => {
    const value = await fetch();
    // A read dropped while it ran must not leave its answer to the one that replaced it
    if (inFlight.get(key) !== promise) return value;
    try {
      await redis.setex(key, ttlSeconds, JSON.stringify(value));
    } catch {
      // Cache write is best-effort
    }
    return value;
  };
  const promise: Promise<T> = load().finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });

  inFlight.set(key, promise);
  return promise;
}

export async function getServerResourceStats(
  redis: Redis,
  server: ServerConnection
): Promise<PlexStatisticsDataPoint[]> {
  return cachedFetch(
    redis,
    REDIS_KEYS.SERVER_STATS_RESOURCES(server.id),
    CACHE_TTL.SERVER_STATS_RESOURCES,
    () =>
      new PlexClient({ url: server.url, token: server.token }).getServerStatistics(
        SERVER_STATS_CONFIG.TIMESPAN_PARAM
      )
  );
}

export async function getServerBandwidthStats(
  redis: Redis,
  server: ServerConnection
): Promise<PlexBandwidthStats> {
  return cachedFetch(
    redis,
    REDIS_KEYS.SERVER_STATS_BANDWIDTH(server.id),
    CACHE_TTL.SERVER_STATS_BANDWIDTH,
    () => readPlexBandwidth(server)
  );
}

/** The newest bandwidth row each Plex has sent, on its own clock. */
const newestBandwidthRow = new Map<string, number>();

/**
 * Everything Plex keeps can be a day of rows, so only the first read takes it all. The newest row
 * known is part of every later answer; one without it came from a Plex that dropped the row or
 * does not take the range, and is read again in full.
 */
async function readPlexBandwidth(server: ServerConnection): Promise<PlexBandwidthStats> {
  const client = new PlexClient({ url: server.url, token: server.token });
  const retention = liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS);
  const read = (since?: number) =>
    client.getServerBandwidth(BANDWIDTH_STATS_CONFIG.TIMESPAN_PARAM, since);

  const known = newestBandwidthRow.get(server.id);
  let stats = await read(known === undefined ? undefined : known - retention);
  if (known !== undefined && stats.points.length === 0) stats = await read();

  const newest = newestAt(stats.points);
  if (newest > 0) newestBandwidthRow.set(server.id, newest);
  else newestBandwidthRow.delete(server.id);
  return trimBandwidthStats(stats, retention);
}

// Plex answers with its whole per-second history, which can run past a day of
// rows; clients only chart the live window. Measured from Plex's own newest
// point, so a server with a wrong clock keeps its window.
export function trimBandwidthStats(
  stats: PlexBandwidthStats,
  windowSeconds: number
): PlexBandwidthStats {
  const newest = newestAt(stats.points);
  if (newest === 0) return stats;

  const cutoff = newest - windowSeconds;
  const samples = stats.samples.filter((s) => s.at >= cutoff);
  const accountIds = new Set(samples.map((s) => s.accountId));
  const deviceIds = new Set(samples.map((s) => s.deviceId));

  return {
    points: stats.points.filter((p) => p.at >= cutoff),
    samples,
    accounts: stats.accounts.filter((a) => accountIds.has(a.id)),
    devices: stats.devices.filter((d) => deviceIds.has(d.id)),
  };
}

// A loop, not Math.max(...): spreading ~124k points overflows the call stack
function newestAt(...series: { at: number }[][]): number {
  let newest = 0;
  for (const points of series) {
    for (const p of points) {
      if (p.at > newest) newest = p.at;
    }
  }
  return newest;
}

// A corrupt entry must not block the write
function headTimestamp(entry: string | null): number | null {
  if (!entry) return null;
  try {
    return (JSON.parse(entry) as ServerResourceDataPoint).at;
  } catch {
    return null;
  }
}

export async function recordServerStatsSample(
  redis: Redis,
  serverId: string,
  sample: PluginStatsSample
): Promise<void> {
  // Process metrics are the floor; host metrics stay null on non-Linux
  // hosts and chart as gaps rather than dropping the whole sample
  if (sample.processCpuUtilization == null || sample.processMemoryUtilization == null) {
    return;
  }

  // Re-stamp with our clock - the plugin sends its host's, and a drifting
  // host shifts its whole line against the others
  await pushServerStatsPoint(redis, serverId, {
    at: Math.floor(Date.now() / 1000),
    timespan: PLUGIN_SAMPLE_INTERVAL_SECONDS,
    hostCpuUtilization: sample.hostCpuUtilization,
    processCpuUtilization: sample.processCpuUtilization,
    hostMemoryUtilization: sample.hostMemoryUtilization,
    processMemoryUtilization: sample.processMemoryUtilization,
  });
}

async function pushServerStatsPoint(
  redis: Redis,
  serverId: string,
  point: ServerResourceDataPoint
): Promise<void> {
  const key = REDIS_KEYS.SERVER_STATS_SAMPLES(serverId);
  try {
    // Best-effort: calls are concurrent, so a race can still let both
    // through. The client dedupes by timestamp anyway.
    if (headTimestamp(await redis.lindex(key, 0)) === point.at) return;

    await redis
      .multi()
      .lpush(key, JSON.stringify(point))
      .ltrim(key, 0, PLUGIN_STATS_WINDOW - 1)
      .expire(key, PLUGIN_STATS_TTL_SECONDS)
      .exec();
  } catch {
    // Best-effort; a missed sample is one gap in a rolling chart
  }
}

export async function getPluginServerStats(
  redis: Redis,
  serverId: string
): Promise<ServerResourceDataPoint[]> {
  try {
    const raw = await redis.lrange(REDIS_KEYS.SERVER_STATS_SAMPLES(serverId), 0, -1);
    return raw.flatMap((entry) => {
      try {
        return [JSON.parse(entry) as ServerResourceDataPoint];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

// Past this, the gap is a wrong clock rather than sampling lag
const MAX_PLAUSIBLE_LAG_SECONDS = 15;

/** Seconds to shift a server's timestamps onto our clock. Zero when the
 *  gap reads as sampling lag, so a synced server keeps its own timestamps. */
export function serverClockShift(...series: { at: number }[][]): number {
  const newest = newestAt(...series);
  if (newest === 0) return 0;

  const lag = Math.floor(Date.now() / 1000) - newest;
  return lag - Math.min(Math.max(lag, 0), MAX_PLAUSIBLE_LAG_SECONDS);
}

function shiftPoints<T extends { at: number }>(points: T[], shift: number): T[] {
  return shift === 0 ? points : points.map((p) => ({ ...p, at: p.at + shift }));
}

export async function getServerLiveStats(redis: Redis, server: ServerRow) {
  const hostStats = SERVER_PROFILES[server.type].hostStats;
  switch (hostStats) {
    case 'plexStatistics':
      return getPlexLiveStats(redis, server);
    case 'ssePlugin':
      return getBufferedLiveStats(redis, server.id);
    case 'tofaMetrics':
      return getTofaLiveStats(redis, server);
    case 'siloResources':
      return getSiloLiveStats(redis, server);
    default:
      return assertNever(hostStats);
  }
}

async function getBufferedLiveStats(redis: Redis, serverId: string) {
  return {
    statistics: await getPluginServerStats(redis, serverId),
    bandwidth: [],
    bandwidthSamples: [],
    bandwidthAccounts: [],
    bandwidthDevices: [],
  };
}

async function getPlexLiveStats(redis: Redis, server: ServerConnection) {
  const [statistics, bandwidthStats] = await Promise.all([
    getServerResourceStats(redis, server),
    getServerBandwidthStats(redis, server),
  ]);

  // One absolute axis for every server, so an unsynced Plex box would draw
  // off it entirely. After the cache, so the shift is fresh.
  const shift = serverClockShift(statistics, bandwidthStats.points);

  return {
    statistics: shiftPoints(statistics, shift),
    bandwidth: shiftPoints(bandwidthStats.points, shift),
    bandwidthSamples: shiftPoints(bandwidthStats.samples, shift),
    bandwidthAccounts: bandwidthStats.accounts,
    bandwidthDevices: bandwidthStats.devices,
  };
}

// tofa keeps its own recent samples. Its network counters are host-wide, not stream traffic,
// so the bandwidth chart stays empty as it does for Jellyfin and Emby.
async function getTofaLiveStats(redis: Redis, server: ServerConnection) {
  const statistics = await getTofaStatistics(redis, server);

  return {
    statistics: shiftPoints(statistics, serverClockShift(statistics)),
    bandwidth: [],
    bandwidthSamples: [],
    bandwidthAccounts: [],
    bandwidthDevices: [],
  };
}

function getTofaStatistics(redis: Redis, server: ServerConnection) {
  return cachedFetch(
    redis,
    REDIS_KEYS.SERVER_STATS_RESOURCES(server.id),
    CACHE_TTL.SERVER_STATS_RESOURCES,
    async () =>
      parseTofaMetrics(
        await new TofaClient({ url: server.url, token: server.token }).getMetrics(),
        liveStatsRetentionSeconds(SERVER_STATS_CONFIG.WINDOW_SECONDS)
      )
  );
}

async function getSiloLiveStats(redis: Redis, server: ServerConnection) {
  const [sample, bandwidth] = await Promise.all([
    getSiloSample(redis, server),
    getSiloBandwidth(redis, server).catch((error: unknown) => {
      log.debug('Silo bandwidth could not be read', { err: error, serverId: server.id });
      return [];
    }),
  ]);
  return {
    ...(await getBufferedLiveStats(redis, server.id)),
    bandwidth: shiftPoints(bandwidth, serverClockShift(sample ? [sample] : bandwidth)),
  };
}

/** The last resource reading of each Silo, which the next one's CPU share is measured from */
const lastSiloResources = new Map<string, SiloSystemResources>();

// Silo keeps only its latest sample, so each one read becomes a point in the plugin buffer, stored
// with the read so that everyone sharing it adds one point. It is placed at Silo's own sample
// time, so the same sample read twice lands on one second and the buffer keeps it once.
function getSiloSample(
  redis: Redis,
  server: ServerConnection
): Promise<ServerResourceDataPoint | null> {
  return cachedFetch(
    redis,
    REDIS_KEYS.SERVER_STATS_RESOURCES(server.id),
    CACHE_TTL.SERVER_STATS_RESOURCES,
    async () => {
      const client = new SiloClient({ url: server.url, token: server.token });
      const body = await client.getSystemResources();
      const point = parseSiloResources(body, lastSiloResources.get(server.id));
      if (!point) return null;
      lastSiloResources.set(server.id, body);
      const sample = { ...point, timespan: body.attribution?.sample_interval_seconds ?? 5 };
      await pushServerStatsPoint(redis, server.id, {
        ...sample,
        at: sample.at + serverClockShift([sample]),
      });
      return sample;
    }
  );
}

/** What each Silo has sent its viewers over the chart window */
const siloTraffic = new Map<string, SiloTraffic>();

// While Silo sends nothing it has no counts to tell the time by, so its resource sample does.
function getSiloBandwidth(
  redis: Redis,
  server: ServerConnection
): Promise<ServerBandwidthDataPoint[]> {
  return cachedFetch(
    redis,
    REDIS_KEYS.SERVER_STATS_BANDWIDTH(server.id),
    CACHE_TTL.SERVER_STATS_RESOURCES,
    async () => {
      // Taken before the read, so one that outlives a change of address adds nothing to the new one
      const traffic = siloTraffic.getOrInsertComputed(server.id, newSiloTraffic);
      const client = new SiloClient({ url: server.url, token: server.token });
      const sessions = await client.getSessionTraffic();
      if (!sessions) return [];
      const quietAt = isSiloQuiet(sessions) ? (await getSiloSample(redis, server))?.at : undefined;
      return countSiloTraffic(
        traffic,
        sessions,
        quietAt,
        liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS)
      );
    }
  );
}

const READ_WAIT_MS = 1_000;
const NO_DATA_BACKOFF_MS = 30_000;
const LIVE_SECONDS = SERVER_STATS_CONFIG.GAP_BREAK_SECONDS;
// Past this, everything known about a server has left the chart
const FORGET_AFTER_SECONDS = liveStatsRetentionSeconds(SERVER_STATS_CONFIG.WINDOW_SECONDS);

interface Series<T> {
  /** At the server's own sample times */
  points: T[];
  /** Sample time of the newest point, on the server's clock; 0 before the first */
  newest: number;
  /** When `newest` was first seen here */
  seenAt: number;
  /** When the newest sample was taken, on our clock; null while old samples and a wrong clock look the same */
  readAt: number | null;
  /** When the server last answered with samples, new or not */
  answeredAt: number;
  /** The read under way, shared by everyone asking. Never rejects. */
  pending?: Promise<void>;
  /** A read has ended, with or without samples */
  tried: boolean;
}

interface ServerReadings {
  statistics: Series<ServerResourceDataPoint>;
  bandwidth: Series<ServerBandwidthDataPoint>;
  /** Seconds from the server's clock to ours; 0 while its samples could be on time */
  clockOffset: number;
  retryAt: number;
  askedAt: number;
}

// Kept here rather than in the Redis caches above, which expire before the next poll
const readings = new Map<string, ServerReadings>();

const newSeries = <T>(): Series<T> => ({
  points: [],
  newest: 0,
  seenAt: 0,
  readAt: null,
  answeredAt: 0,
  tried: false,
});

const newReadings = (): ServerReadings => ({
  statistics: newSeries(),
  bandwidth: newSeries(),
  clockOffset: 0,
  retryAt: 0,
  askedAt: Date.now(),
});

export function clearServersLiveStats(): void {
  readings.clear();
  newestBandwidthRow.clear();
  lastSiloResources.clear();
  siloTraffic.clear();
}

/**
 * Forgets one server: its readings, the reads under way and what they cached, so nothing from
 * an old address or key is joined or shown.
 */
export async function forgetServerLiveStats(redis: Redis, serverId: string): Promise<void> {
  readings.delete(serverId);
  newestBandwidthRow.delete(serverId);
  lastSiloResources.delete(serverId);
  siloTraffic.delete(serverId);
  const keys = [
    REDIS_KEYS.SERVER_STATS_RESOURCES(serverId),
    REDIS_KEYS.SERVER_STATS_BANDWIDTH(serverId),
  ] as const;
  for (const key of keys) inFlight.delete(key);
  try {
    await redis.del(...keys);
  } catch {
    // Both expire within seconds
  }
}

/**
 * The plugin's samples wait in our own Redis, stamped with our clock: reading them costs the
 * server nothing, so it takes no back-off, no health check and no clock correction.
 */
function readsFromServer(hostStats: ServerProfile['hostStats']): boolean {
  switch (hostStats) {
    case 'plexStatistics':
    case 'tofaMetrics':
    case 'siloResources':
      return true;
    case 'ssePlugin':
      return false;
    default:
      return assertNever(hostStats);
  }
}

/**
 * How old a first sample may be and still count as on time. One that would turn stale before the
 * next poll waits for a newer one instead. A server that samples slowly while nobody reads it has
 * an old one at first by design.
 */
function firstSampleMaxLag(type: ServerType): number {
  return SERVER_PROFILES[type].hostStatsIdleSeconds === null
    ? LIVE_SECONDS - SERVER_STATS_CONFIG.POLL_INTERVAL_SECONDS
    : liveStatsGapSeconds(type);
}

/**
 * Takes an answer in. Only a newer sample is a new reading: a server can answer for hours with
 * the samples it had when it stopped taking them.
 */
function takeSamples<T extends { at: number }>(
  type: ServerType,
  entry: ServerReadings,
  series: Series<T>,
  points: T[]
): void {
  const newest = newestAt(points);
  if (newest === 0) return;

  const now = Date.now();
  series.answeredAt = now;
  if (newest === series.newest) return;

  const maxLag = liveStatsGapSeconds(type);
  const lag = Math.floor(now / 1000) - newest;
  const ourClock = !readsFromServer(SERVER_PROFILES[type].hostStats);
  const known = series.newest !== 0;
  const advanced = newest - series.newest;
  const keepsPace = known && advanced > 0 && (now - series.seenAt) / 1000 - advanced <= maxLag;

  if (ourClock || !keepsPace) {
    // Seen once, a time far off ours may be an old sample or a wrong clock. The next one tells.
    const placedLag = lag - entry.clockOffset;
    const plausible =
      placedLag >= -SERVER_STATS_CONFIG.NOW_DELAY_SECONDS && placedLag <= firstSampleMaxLag(type);
    series.readAt =
      ourClock || known || plausible ? Math.min(now, (newest + entry.clockOffset) * 1000) : null;
  } else {
    series.readAt = now;
    // Bandwidth rows stop with the traffic, so they tell the time only for want of statistics
    if ((series as Series<unknown>) === entry.statistics || !hasStatistics(type, entry, now)) {
      setClockOffset(entry, lag, maxLag);
    }
  }

  series.points = [...points].sort((a, b) => b.at - a.at);
  series.newest = newest;
  series.seenAt = now;
}

/** False when there are none, or only old ones that no newer sample has followed. */
function hasStatistics(type: ServerType, { statistics }: ServerReadings, now: number): boolean {
  if (statistics.readAt !== null) return true;
  return statistics.newest !== 0 && now - statistics.seenAt <= liveStatsGapSeconds(type) * 1000;
}

/** Held steady while it fits, because moving it draws every sample a second time beside itself. */
function setClockOffset(entry: ServerReadings, lag: number, maxLag: number): void {
  const slack = SERVER_STATS_CONFIG.NOW_DELAY_SECONDS;
  const placedLag = lag - entry.clockOffset;
  if (placedLag >= -slack && placedLag <= maxLag + slack) return;
  entry.clockOffset = lag - Math.min(Math.max(lag, 0), maxLag);
}

async function isKnownDown(serverId: string): Promise<boolean> {
  try {
    return (await getCacheService()?.getServerHealth(serverId)) === false;
  } catch {
    return false;
  }
}

/** Shows no data rather than a question still open, for a server that will not be asked. */
function stopWaiting(entry: ServerReadings): void {
  entry.statistics.tried = true;
  entry.bandwidth.tried = true;
}

function readSeries<T extends { at: number }>(
  server: ServerRow,
  entry: ServerReadings,
  series: Series<T>,
  load: () => Promise<T[]>
): Promise<void> {
  series.pending ??= (async () => {
    try {
      takeSamples(server.type, entry, series, await load());
    } catch (error) {
      log.debug('Live stats could not be read', { err: error, serverId: server.id });
    }
    series.pending = undefined;
    series.tried = true;
    const now = Date.now();
    const { statisticsStatus, bandwidthStatus } = liveReadings(server, entry, now);
    const isEmpty = [statisticsStatus, bandwidthStatus].every(
      ({ state }) => state === 'noData' || state === 'notSupported'
    );
    entry.retryAt = isEmpty ? now + NO_DATA_BACKOFF_MS : 0;
  })();
  return series.pending;
}

/** Each series is read on its own, so a request that hangs ages its own chart only. */
function startReads(redis: Redis, server: ServerRow, entry: ServerReadings): Promise<void>[] {
  const { hostStats } = SERVER_PROFILES[server.type];
  const readStatistics = (load: () => Promise<ServerResourceDataPoint[]>) =>
    readSeries(server, entry, entry.statistics, load);

  switch (hostStats) {
    case 'plexStatistics':
      return [
        readStatistics(() => getServerResourceStats(redis, server)),
        readSeries(
          server,
          entry,
          entry.bandwidth,
          async () => (await getServerBandwidthStats(redis, server)).points
        ),
      ];
    case 'ssePlugin':
      return [readStatistics(() => getPluginServerStats(redis, server.id))];
    case 'tofaMetrics':
      return [readStatistics(() => getTofaStatistics(redis, server))];
    case 'siloResources':
      return [
        readStatistics(async () => {
          const sample = await getSiloSample(redis, server);
          if (!sample) return [];
          // Silo sends its latest sample only, so the line is what was read before plus this one
          const earlier = entry.statistics.points.filter(
            (p) => p.at < sample.at && p.at >= sample.at - FORGET_AFTER_SECONDS
          );
          return [sample, ...earlier];
        }),
        readSeries(server, entry, entry.bandwidth, () => getSiloBandwidth(redis, server)),
      ];
    default:
      return assertNever(hostStats);
  }
}

async function readServer(
  redis: Redis,
  server: ServerRow,
  entry: ServerReadings,
  healthIsPolled: boolean
): Promise<void> {
  if (readsFromServer(SERVER_PROFILES[server.type].hostStats)) {
    if (healthIsPolled && (await isKnownDown(server.id))) {
      entry.retryAt = 0;
      stopWaiting(entry);
      return;
    }
    if (Date.now() < entry.retryAt) return;
  }
  await Promise.all(startReads(redis, server, entry));
}

function statusOf(
  type: ServerType,
  series: Series<unknown>,
  readAt: number | null,
  now: number
): LiveStatsStatus {
  const gapSeconds = liveStatsGapSeconds(type);
  if (readAt === null) {
    const isWaiting =
      series.newest === 0 ? !series.tried : now - series.seenAt <= gapSeconds * 1000;
    return { state: isWaiting ? 'pending' : 'noData', readAt: null, liveUntil: null };
  }

  // Silence ends live after 15 s on every server; a sample may be as old as its server's
  // slowest interval allows
  const liveUntil = Math.min(series.answeredAt + LIVE_SECONDS * 1000, readAt + gapSeconds * 1000);
  if (now > liveUntil + LIVE_STATS_STALE_SECONDS * 1000) {
    return { state: 'noData', readAt: null, liveUntil: null };
  }
  return {
    state: now <= liveUntil ? 'live' : 'stale',
    readAt: new Date(readAt).toISOString(),
    liveUntil: new Date(liveUntil).toISOString(),
  };
}

/**
 * Null while the statistics have yet to tell the server's clock, which places these rows too.
 * A second without a row moved no bytes, and Plex without a stream sends no rows at all. While it
 * answers and its CPU samples move on, that is a reading of nothing sent.
 */
function bandwidthReadAt(type: ServerType, entry: ServerReadings, now: number): number | null {
  const { statistics, bandwidth } = entry;
  if (bandwidth.newest === 0) return null;
  if (statistics.readAt === null) {
    return hasStatistics(type, entry, now) ? null : bandwidth.readAt;
  }
  return Math.max(bandwidth.readAt ?? 0, Math.min(bandwidth.answeredAt, statistics.readAt));
}

function liveReadings(server: ServerRow, entry: ServerReadings, now: number): ServerLiveReadings {
  const { statistics, bandwidth, clockOffset } = entry;
  const shown = <T extends { at: number }>(series: Series<T>, status: LiveStatsStatus) =>
    status.readAt ? shiftPoints(series.points, clockOffset) : [];

  const statisticsStatus = statusOf(server.type, statistics, statistics.readAt, now);
  const bandwidthStatus: LiveStatsStatus = SERVER_PROFILES[server.type].reportsBandwidth
    ? statusOf(server.type, bandwidth, bandwidthReadAt(server.type, entry, now), now)
    : { state: 'notSupported', readAt: null, liveUntil: null };
  return {
    statistics: shown(statistics, statisticsStatus),
    statisticsStatus,
    bandwidth: shown(bandwidth, bandwidthStatus),
    bandwidthStatus,
  };
}

/**
 * Live stats of several servers in one reply, which no server can hold up: each gets 1 s to
 * answer and is then shown by its last reading, while its read finishes for the next reply.
 *
 * @param healthIsPolled - Whether the poller runs. Without it nothing marks a server up again
 *   that its live connection marked down, so that mark is not trusted.
 */
export async function getServersLiveStats(
  redis: Redis,
  servers: (ServerRow & { historicalAt: Date | null })[],
  healthIsPolled: boolean
): Promise<ServersLiveStats> {
  for (const [serverId, entry] of readings) {
    if (Date.now() - entry.askedAt > FORGET_AFTER_SECONDS * 1000) readings.delete(serverId);
  }

  const reads: Promise<void>[] = [];
  const entries = servers.map((server) => {
    if (server.historicalAt) {
      readings.delete(server.id);
      const entry = newReadings();
      stopWaiting(entry);
      return { server, entry };
    }
    const entry = readings.get(server.id) ?? newReadings();
    entry.askedAt = Date.now();
    readings.set(server.id, entry);
    reads.push(readServer(redis, server, entry, healthIsPolled));
    return { server, entry };
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(reads),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, READ_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);

  const now = Date.now();
  return {
    fetchedAt: new Date(now).toISOString(),
    servers: Object.fromEntries(
      entries.map(({ server, entry }) => [server.id, liveReadings(server, entry, now)])
    ),
  };
}
