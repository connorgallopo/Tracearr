import { focusManager, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  SERVER_STATS_CONFIG,
  BANDWIDTH_STATS_CONFIG,
  LIVE_STATS_STALE_SECONDS,
  liveStatsRetentionSeconds,
  type LiveStatsStatus,
  type Server,
  type ServerLocationEntry,
  type ServerResourceDataPoint,
  type ServerBandwidthDataPoint,
  type ServerLiveReadings,
  type ServersLiveStats,
} from '@tracearr/shared';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { useRef, useCallback, useEffect, useMemo, useState } from 'react';

export function useServers() {
  return useQuery({
    queryKey: ['servers', 'list'],
    queryFn: api.servers.list,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

export const SERVER_OUTAGES_KEY = ['servers', 'outages'];

export function useServerOutages() {
  return useQuery({
    queryKey: SERVER_OUTAGES_KEY,
    queryFn: api.servers.outages,
  });
}

export function useCreateServer() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: { name: string; type: string; url: string; token: string }) =>
      api.servers.create(data),
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
      toast.success(t('toast.success.serverAdded.title'), {
        description: t('toast.success.serverAdded.message', { name: variables.name }),
      });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error.serverAddFailed'), { description: error.message });
    },
  });
}

export function useDeleteServer() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.servers.delete(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
      toast.success(t('toast.success.serverRemoved.title'), {
        description: t('toast.success.serverRemoved.message'),
      });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error.serverRemoveFailed'), { description: error.message });
    },
  });
}

export function useUpdateServer({ silent = false }: { silent?: boolean } = {}) {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      id,
      name,
      url,
      clientIdentifier,
      color,
      publicUrl,
      apiKey,
      allowMemberLogin,
    }: {
      id: string;
      name?: string;
      url?: string;
      clientIdentifier?: string;
      color?: string | null;
      publicUrl?: string | null;
      apiKey?: string;
      allowMemberLogin?: boolean;
    }) =>
      api.servers.update(id, {
        name,
        url,
        clientIdentifier,
        color,
        publicUrl,
        apiKey,
        allowMemberLogin,
      }),
    onSuccess: () => {
      const refreshed = Promise.all([
        queryClient.invalidateQueries({ queryKey: ['servers', 'list'] }),
        queryClient.invalidateQueries({ queryKey: ['plex', 'server-connections'] }),
      ]);
      if (!silent) {
        toast.success(t('toast.success.serverUpdated.title'), {
          description: t('toast.success.serverUpdated.message'),
        });
        return;
      }
      // Silent callers derive their switch from the list, so it stays pending until the list has the new value
      return refreshed;
    },
    onError: (error: Error) => {
      if (!silent) {
        toast.error(t('toast.error.serverUpdateFailed'), { description: error.message });
      }
    },
  });
}

export function useSetServerHistorical() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, historical }: { id: string; historical: boolean }) =>
      api.servers.setHistorical(id, historical),
    onSuccess: (server, { historical }) => {
      void queryClient.invalidateQueries({ queryKey: ['plex-accounts'] });
      const key = historical ? 'serverMarkedHistorical' : 'serverResumed';
      toast.success(t(`toast.success.${key}.title`), {
        description: t(`toast.success.${key}.message`, { name: server.name }),
      });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error.serverHistoricalFailed'), { description: error.message });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
    },
  });
}

export function useServerLocations(serverId: string | undefined) {
  return useQuery({
    queryKey: ['servers', 'locations', serverId],
    queryFn: () =>
      serverId ? api.servers.locations(serverId) : Promise.reject(new Error('No server selected')),
    enabled: !!serverId,
    // Opening the editor switches this key on a mounted observer, which refetches only stale data.
    staleTime: 0,
    refetchOnMount: 'always',
  });
}

export function useUpdateServerLocations() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, entries }: { id: string; entries: ServerLocationEntry[] }) =>
      api.servers.updateLocations(id, entries),
    onSuccess: (data, { id }) => {
      queryClient.setQueryData(['servers', 'locations', id], data);
      toast.success(t('toast.success.serverLocationSaved.title'), {
        description: t(
          data.syncQueued
            ? 'toast.success.serverLocationSaved.queued'
            : 'toast.success.serverLocationSaved.waiting'
        ),
      });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error.serverLocationSaveFailed'), { description: error.message });
    },
  });
}

/** @deprecated Use useUpdateServer */
export function useUpdateServerUrl() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      url,
      clientIdentifier,
    }: {
      id: string;
      url: string;
      clientIdentifier?: string;
    }) => api.servers.update(id, { url, clientIdentifier }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['plex', 'server-connections'] });
      toast.success(t('toast.success.serverUrlUpdated.title'), {
        description: t('toast.success.serverUrlUpdated.message'),
      });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error.serverUrlUpdateFailed'), { description: error.message });
    },
  });
}

export function usePlexAccounts() {
  return useQuery({
    queryKey: ['plex-accounts'],
    queryFn: () => api.auth.getPlexAccounts(),
  });
}

/**
 * Hook for fetching available connections for an existing Plex server
 * Used when editing the server URL to show available connection options
 */
export function usePlexServerConnections(serverId: string | undefined) {
  return useQuery({
    queryKey: ['plex', 'server-connections', serverId],
    queryFn: async () => {
      if (!serverId) throw new Error('serverId required');
      return api.auth.getPlexServerConnections(serverId);
    },
    enabled: !!serverId,
    staleTime: 1000 * 30, // 30 seconds - connections may change
    retry: 1,
  });
}

export function useSyncServer() {
  const { t } = useTranslation(['notifications', 'common']);
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.servers.sync(id),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['users', 'list'] });

      // Show detailed results
      const parts: string[] = [];
      if (data.usersAdded > 0) parts.push(t('common:count.usersAdded', { count: data.usersAdded }));
      if (data.usersUpdated > 0)
        parts.push(t('common:count.usersUpdated', { count: data.usersUpdated }));
      if (data.librariesSynced > 0)
        parts.push(t('common:count.library', { count: data.librariesSynced }));
      if (data.errors.length > 0)
        parts.push(t('common:count.error', { count: data.errors.length }));

      const description =
        parts.length > 0 ? parts.join(', ') : t('common:messages.noChangesDetected');

      if (data.errors.length > 0) {
        toast.warning(t('notifications:toast.success.syncCompletedWithErrors.title'), {
          description,
        });
        // Log errors to console for debugging
        console.error('Sync errors:', data.errors);
      } else {
        toast.success(t('notifications:toast.success.serverSynced.title'), { description });
      }
    },
    onError: (error: Error) => {
      toast.error(t('notifications:toast.error.serverSyncFailed'), { description: error.message });
    },
  });
}

export function useReorderServers() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOrderRef = useRef<{ id: string; displayOrder: number }[] | null>(null);

  const mutation = useMutation({
    mutationFn: (servers: { id: string; displayOrder: number }[]) => api.servers.reorder(servers),
    onMutate: async (newOrder) => {
      // Cancel any outgoing refetches
      await queryClient.cancelQueries({ queryKey: ['servers', 'list'] });

      // Snapshot the previous value
      const previousServers = queryClient.getQueryData<Server[]>(['servers', 'list']);

      // Optimistically update to the new value
      if (previousServers) {
        const reordered = [...previousServers].sort((a, b) => {
          const aOrder = newOrder.find((s) => s.id === a.id)?.displayOrder ?? 0;
          const bOrder = newOrder.find((s) => s.id === b.id)?.displayOrder ?? 0;
          return aOrder - bOrder;
        });
        queryClient.setQueryData(['servers', 'list'], reordered);
      }

      // Return context with the previous servers
      return { previousServers };
    },
    onError: (error: Error, _newOrder, context) => {
      // Rollback on error
      if (context?.previousServers) {
        queryClient.setQueryData(['servers', 'list'], context.previousServers);
      }
      toast.error(t('toast.error.serverReorderFailed'), { description: error.message });
    },
    onSuccess: () => {
      // Invalidate to ensure we have the latest data
      void queryClient.invalidateQueries({ queryKey: ['servers', 'list'] });
    },
  });

  // Cleanup debounce timer on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  // Use ref to avoid stale closure issues with mutation
  const mutateRef = useRef(mutation.mutate);
  mutateRef.current = mutation.mutate;

  // Debounced mutation function to avoid excessive API calls during drag
  const debouncedMutate = useCallback(
    (servers: { id: string; displayOrder: number }[]) => {
      // Store pending order in ref to use latest value when timer fires
      pendingOrderRef.current = servers;

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }

      debounceTimerRef.current = setTimeout(() => {
        if (pendingOrderRef.current) {
          mutateRef.current(pendingOrderRef.current);
          pendingOrderRef.current = null;
        }
      }, 500);
    },
    [] // No dependencies - uses refs to avoid stale closures
  );

  return {
    ...mutation,
    mutate: debouncedMutate,
  };
}

// Rolling window keyed by timestamp, oldest first. Bounded by time, not by
// `maxPoints`, which is only a memory ceiling. Ages against the server clock,
// which every point is now stamped with - Plex's are shifted onto it at the
// API, plugin samples at ingest.
export function mergeWindow<T extends { at: number }>(
  ref: { current: Map<number, T> },
  newData: T[],
  nowSeconds: number,
  windowSeconds: number,
  maxPoints: number
): T[] {
  const map = ref.current;

  for (const point of newData) {
    map.set(point.at, point);
  }

  const cutoff = nowSeconds - liveStatsRetentionSeconds(windowSeconds);
  // Samples of a server whose clock runs ahead would push the present ones out of maxPoints
  const latest = nowSeconds + SERVER_STATS_CONFIG.NOW_DELAY_SECONDS;
  const kept = Array.from(map.values())
    .sort((a, b) => b.at - a.at)
    .filter((p) => p.at >= cutoff && p.at <= latest)
    .slice(0, maxPoints);

  ref.current = new Map(kept.map((p) => [p.at, p]));

  return kept.reverse();
}

// Charts anchor to Tracearr's clock, not the browser's
function serverClock(fetchedAt: string) {
  const parsed = Date.parse(fetchedAt);
  const serverNow = Number.isFinite(parsed) ? parsed : Date.now();
  return { clockSkewMs: serverNow - Date.now(), serverNowSeconds: Math.floor(serverNow / 1000) };
}

function inWindow<T extends { at: number }>(
  points: T[] | undefined,
  serverNow: number,
  windowSeconds: number
): T[] {
  return (points ?? []).filter((p) => serverNow - p.at <= windowSeconds);
}

function averageOf(values: (number | null)[]): number | null {
  const present = values.filter((v): v is number => v != null);
  return present.length > 0
    ? Math.round(present.reduce((sum, v) => sum + v, 0) / present.length)
    : null;
}

const LIVE_STATS_KEY = ['servers', 'live-stats'];
const LIVE_STATS_POLL_MS = SERVER_STATS_CONFIG.POLL_INTERVAL_SECONDS * 1000;
// While a server has yet to answer for the first time, so its chart is not a whole poll late
const PENDING_POLL_MS = 2_000;

// The server answers within about a second; the rest is for the download on a slow connection
const LIVE_STATS_TIMEOUT_MS = 10_000;

const WAITING: LiveStatsStatus = { state: 'pending', readAt: null, liveUntil: null };
const NO_DATA: LiveStatsStatus = { state: 'noData', readAt: null, liveUntil: null };

interface LiveWindows {
  statistics: { current: Map<number, ServerResourceDataPoint> };
  bandwidth: { current: Map<number, ServerBandwidthDataPoint> };
}

interface LiveReply {
  /** On Tracearr's clock */
  fetchedAtMs: number;
  /** On this browser's clock, before the request, so the way here counts toward the reply's age */
  askedAtMs: number;
  clockSkewMs: number;
  serverNowSeconds: number;
  servers: Map<string, ServerLiveReadings>;
}

const isPending = (status: LiveStatsStatus) => status.state === 'pending';

/** Asks once, and gives up when Tracearr does not answer in time. */
async function fetchLiveStats(serverIds: string[], signal: AbortSignal): Promise<ServersLiveStats> {
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener('abort', abort);
  const timer = setTimeout(abort, LIVE_STATS_TIMEOUT_MS);
  try {
    return await api.servers.liveStats(serverIds, request.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/** A status after some time without another reply; `nowMs` is on Tracearr's clock. */
function statusAt(status: LiveStatsStatus, nowMs: number): LiveStatsStatus {
  if (!status.liveUntil) return status;
  const liveUntil = Date.parse(status.liveUntil);
  if (nowMs <= liveUntil) return status;
  return nowMs <= liveUntil + LIVE_STATS_STALE_SECONDS * 1000
    ? { ...status, state: 'stale' }
    : NO_DATA;
}

/**
 * How old a reply is, updated only when that changes one of its statuses. A difference on the
 * browser's clock, so it does not matter when that clock is wrong. Checked against the clock each
 * second because a timer set for the moment itself does not run while the computer sleeps.
 */
function useReplyAge(reply: LiveReply | undefined): number {
  const [passed, setPassed] = useState<{ reply?: LiveReply; ms: number }>({ ms: 0 });

  useEffect(() => {
    if (!reply) return;
    const changes = [...reply.servers.values()].flatMap(({ statisticsStatus, bandwidthStatus }) =>
      [statisticsStatus, bandwidthStatus].flatMap(({ liveUntil }) => {
        if (!liveUntil) return [];
        const staleAfter = Date.parse(liveUntil) - reply.fetchedAtMs + 1;
        return [staleAfter, staleAfter + LIVE_STATS_STALE_SECONDS * 1000];
      })
    );
    const check = () => {
      const age = Date.now() - reply.askedAtMs;
      const ms = Math.max(0, ...changes.filter((change) => change <= age));
      if (ms === 0) return;
      setPassed((prev) => (prev.reply === reply && prev.ms === ms ? prev : { reply, ms }));
    };
    const timer = setInterval(check, 1_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [reply]);

  return passed.reply === reply ? passed.ms : 0;
}

/**
 * Bytes per second over one poll, at the right edge of the chart. The rows of a server with a slow
 * clock end before that edge, so the poll ends at the newest second it reported on: its newest CPU
 * sample, or the row before its newest, which may still be filling.
 */
function currentBandwidth({ statistics, bandwidth }: ServerLiveReadings, status: LiveStatsStatus) {
  if (!status.readAt) return null;
  const chartEdge =
    Math.floor(Date.parse(status.readAt) / 1000) - SERVER_STATS_CONFIG.NOW_DELAY_SECONDS;
  const newestSample = statistics[statistics.length - 1]?.at ?? 0;
  const newestRow = bandwidth[bandwidth.length - 1]?.at ?? 0;
  const edge = Math.min(chartEdge, Math.max(newestSample, newestRow - 1));
  const seconds = SERVER_STATS_CONFIG.POLL_INTERVAL_SECONDS;
  const recent = bandwidth.filter((p) => p.at <= edge && p.at > edge - seconds);
  return {
    local: recent.reduce((sum, p) => sum + p.lanBytes / p.timespan, 0) / seconds,
    remote: recent.reduce((sum, p) => sum + p.wanBytes / p.timespan, 0) / seconds,
  };
}

export interface ServerLiveStatsSeries {
  serverId: string;
  /** Every sample collected inside the chart window, oldest first */
  statistics: ServerResourceDataPoint[];
  statisticsStatus: LiveStatsStatus;
  /** The newest sample; null when there is no data, so an old one is never read as now */
  currentStatistics: ServerResourceDataPoint | null;
  bandwidth: ServerBandwidthDataPoint[];
  bandwidthStatus: LiveStatsStatus;
  /** Bytes per second; null when there is no data */
  currentBandwidth: { local: number; remote: number } | null;
}

/**
 * Live CPU/RAM and bandwidth of the given servers, one request for all of them. Each server
 * accumulates its own rolling window. Cadence is fixed: points merge by timestamp, so polling
 * faster returns the same samples.
 *
 * @param serverIds - Servers to read; one with no stats source is an empty series
 */
export function useMultiServerLiveStats(serverIds: string[]) {
  const queryClient = useQueryClient();
  const windowsRef = useRef(new Map<string, LiveWindows>());

  // The interval skips a hidden tab by itself; the request already running does not stop
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused) void queryClient.cancelQueries({ queryKey: LIVE_STATS_KEY });
      }),
    [queryClient]
  );

  const query = useQuery({
    queryKey: [...LIVE_STATS_KEY, serverIds],
    queryFn: async ({ signal }): Promise<LiveReply> => {
      const askedAtMs = Date.now();
      const response = await fetchLiveStats(serverIds, signal);
      const clock = serverClock(response.fetchedAt);
      // A deselected server added again later starts clean
      for (const id of windowsRef.current.keys()) {
        if (!serverIds.includes(id)) windowsRef.current.delete(id);
      }
      const servers = new Map(
        Object.entries(response.servers).map(([id, readings]): [string, ServerLiveReadings] => {
          let windows = windowsRef.current.get(id);
          if (!windows) {
            windows = { statistics: { current: new Map() }, bandwidth: { current: new Map() } };
            windowsRef.current.set(id, windows);
          }
          const statistics = mergeWindow(
            windows.statistics,
            readings.statistics,
            clock.serverNowSeconds,
            SERVER_STATS_CONFIG.WINDOW_SECONDS,
            SERVER_STATS_CONFIG.MAX_POINTS
          );
          const bandwidth = mergeWindow(
            windows.bandwidth,
            readings.bandwidth,
            clock.serverNowSeconds,
            BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS,
            BANDWIDTH_STATS_CONFIG.MAX_POINTS
          );
          return [id, { ...readings, statistics, bandwidth }];
        })
      );
      return {
        ...clock,
        fetchedAtMs: Date.parse(response.fetchedAt),
        askedAtMs,
        servers,
      };
    },
    enabled: serverIds.length > 0,
    refetchInterval: ({ state }) =>
      [...(state.data?.servers.values() ?? [])].some(
        (s) => isPending(s.statisticsStatus) || isPending(s.bandwidthStatus)
      )
        ? PENDING_POLL_MS
        : LIVE_STATS_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    // The next poll is the retry
    retry: false,
    placeholderData: (prev) => prev,
    staleTime: LIVE_STATS_POLL_MS - 500,
    // A reply kept from the last visit to the page would be shown as live
    gcTime: 2 * LIVE_STATS_POLL_MS,
  });

  const { data, isPlaceholderData } = query;

  const replyAgeMs = useReplyAge(data);
  const isWaiting = isPlaceholderData || query.isPending;
  const idsKey = serverIds.join(',');

  const series = useMemo(() => {
    const ids = idsKey === '' ? [] : idsKey.split(',');
    const nowMs = (data?.fetchedAtMs ?? 0) + replyAgeMs;

    return ids.map((serverId): ServerLiveStatsSeries => {
      const readings = data?.servers.get(serverId);
      if (!readings) {
        const status = isWaiting ? WAITING : NO_DATA;
        return {
          serverId,
          statistics: [],
          statisticsStatus: status,
          currentStatistics: null,
          bandwidth: [],
          bandwidthStatus: status,
          currentBandwidth: null,
        };
      }
      const statisticsStatus = statusAt(readings.statisticsStatus, nowMs);
      const bandwidthStatus = statusAt(readings.bandwidthStatus, nowMs);
      return {
        serverId,
        statistics: readings.statistics,
        statisticsStatus,
        currentStatistics: statisticsStatus.readAt
          ? (readings.statistics[readings.statistics.length - 1] ?? null)
          : null,
        bandwidth: readings.bandwidth,
        bandwidthStatus,
        currentBandwidth: currentBandwidth(readings, bandwidthStatus),
      };
    });
  }, [data, idsKey, replyAgeMs, isWaiting]);

  return {
    series,
    clockSkewMs: data?.clockSkewMs ?? 0,
    serverNowSeconds: data?.serverNowSeconds ?? 0,
    isLoading:
      query.isLoading ||
      series.some((s) => isPending(s.statisticsStatus) && s.statistics.length === 0),
  };
}

/**
 * What one server's live charts print as averages. Counts only what is still on screen, so a stalled
 * server's numbers decay with it.
 */
export function liveAverages(
  { statistics, bandwidth }: Partial<Pick<ServerLiveStatsSeries, 'statistics' | 'bandwidth'>>,
  serverNowSeconds: number
) {
  const recentStats = inWindow(
    statistics,
    serverNowSeconds,
    liveStatsRetentionSeconds(SERVER_STATS_CONFIG.WINDOW_SECONDS)
  );
  const statisticsAverages =
    recentStats.length > 0
      ? {
          hostCpu: averageOf(recentStats.map((p) => p.hostCpuUtilization)),
          processCpu: averageOf(recentStats.map((p) => p.processCpuUtilization)),
          hostMemory: averageOf(recentStats.map((p) => p.hostMemoryUtilization)),
          processMemory: Math.round(
            recentStats.reduce((sum, p) => sum + p.processMemoryUtilization, 0) / recentStats.length
          ),
        }
      : null;

  const recentBandwidth = inWindow(
    bandwidth,
    serverNowSeconds,
    liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS)
  );
  // Over the window, not the row count - idle seconds have no row but count
  const bandwidthAverages =
    recentBandwidth.length > 0
      ? {
          local: Math.round(
            recentBandwidth.reduce((sum, p) => sum + p.lanBytes / p.timespan, 0) /
              BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS
          ),
          remote: Math.round(
            recentBandwidth.reduce((sum, p) => sum + p.wanBytes / p.timespan, 0) /
              BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS
          ),
        }
      : null;

  return { statisticsAverages, bandwidthAverages };
}

/** Live stats of one server, with the averages its charts print. */
export function useServerLiveStats(serverId: string) {
  const { series, clockSkewMs, serverNowSeconds, isLoading } = useMultiServerLiveStats([serverId]);
  const statistics = series[0]?.statistics;
  const bandwidth = series[0]?.bandwidth;
  const averages = liveAverages({ statistics, bandwidth }, serverNowSeconds);

  return { statistics, bandwidth, ...averages, clockSkewMs, isLoading };
}
