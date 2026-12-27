import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type {
  LiveStatsState,
  LiveStatsStatus,
  ServerLiveReadings,
  ServerResourceDataPoint,
  ServersLiveStats,
} from '@tracearr/shared';

vi.mock('@/lib/api', () => ({
  api: { servers: { locations: vi.fn(), setHistorical: vi.fn(), liveStats: vi.fn() } },
}));

import { api } from '@/lib/api';
import {
  useMultiServerLiveStats,
  useServerLiveStats,
  useServerLocations,
  useSetServerHistorical,
} from './useServers';

const mockLocations = vi.mocked(api.servers.locations);
const mockSetHistorical = vi.mocked(api.servers.setHistorical);
const liveStats = vi.mocked(api.servers.liveStats);

function wrapper(client: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return Wrapper;
}

describe('useServerLocations', () => {
  it('refetches each time a server is opened, even when its cached locations are fresh', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    client.setQueryData(['servers', 'locations', 'server-1'], { entries: [], syncPending: false });
    const saved = { effectiveFrom: null, lat: 1, lon: 2, city: null, region: null, country: 'US' };
    mockLocations.mockResolvedValue({ entries: [saved], syncPending: false });

    const { result, rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useServerLocations(id),
      { initialProps: { id: undefined as string | undefined }, wrapper: wrapper(client) }
    );
    rerender({ id: 'server-1' });

    await waitFor(() => expect(result.current.isFetchedAfterMount).toBe(true));
    expect(mockLocations).toHaveBeenCalledWith('server-1');
    expect(result.current.data?.entries).toEqual([saved]);
  });
});

describe('useSetServerHistorical', () => {
  it('refetches the server list when the switch fails after the row was updated', async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    mockSetHistorical.mockRejectedValue(new Error('Internal Server Error'));

    const { result } = renderHook(() => useSetServerHistorical(), { wrapper: wrapper(client) });
    await act(async () => {
      await result.current.mutateAsync({ id: 'server-1', historical: true }).catch(() => {});
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['servers', 'list'] });
  });
});

const NOW_MS = Date.parse('2026-11-21T18:00:00Z');
const NOW = NOW_MS / 1000;

const siloPoint = (at: number): ServerResourceDataPoint => ({
  at,
  timespan: 5,
  hostCpuUtilization: 3,
  processCpuUtilization: null,
  hostMemoryUtilization: 9,
  processMemoryUtilization: 3,
});

const status = (state: LiveStatsState): LiveStatsStatus =>
  state === 'live'
    ? {
        state,
        readAt: new Date().toISOString(),
        liveUntil: new Date(Date.now() + 15_000).toISOString(),
      }
    : { state, readAt: null, liveUntil: null };

function readings(
  statistics: ServerResourceDataPoint[],
  overrides: Partial<ServerLiveReadings> = {}
): ServerLiveReadings {
  return {
    statistics,
    statisticsStatus: status(statistics.length > 0 ? 'live' : 'noData'),
    bandwidth: [],
    bandwidthStatus: status('notSupported'),
    ...overrides,
  };
}

const reply = (servers: Record<string, ServerLiveReadings>): ServersLiveStats => ({
  fetchedAt: new Date().toISOString(),
  servers,
});

// The defaults the app itself runs with
const client = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 1000 * 60,
        retry: 3,
        retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10000),
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
      },
    },
  });

describe('live stats', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('averages a server that reports no process CPU as no reading, not zero', async () => {
    liveStats.mockResolvedValue(
      reply({ 'silo-1': readings([siloPoint(NOW), siloPoint(NOW - 5)]) })
    );

    const { result } = renderHook(() => useServerLiveStats('silo-1'), {
      wrapper: wrapper(client()),
    });

    await waitFor(() => expect(result.current.statisticsAverages).not.toBeNull());
    expect(result.current.statisticsAverages).toEqual({
      hostCpu: 3,
      processCpu: null,
      hostMemory: 9,
      processMemory: 3,
    });
  });

  it('asks for every server in one request each 5 s, those without data included', async () => {
    liveStats.mockResolvedValue(reply({ a: readings([siloPoint(NOW)]), b: readings([]) }));

    renderHook(() => useMultiServerLiveStats(['a', 'b']), { wrapper: wrapper(client()) });
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    expect(liveStats).toHaveBeenCalledTimes(3);
    for (const [ids] of liveStats.mock.calls) expect(ids).toEqual(['a', 'b']);
  });

  it('keeps the samples of a server across replies and changes of selection', async () => {
    liveStats.mockResolvedValueOnce(reply({ a: readings([siloPoint(NOW - 5)]) }));
    const { result, rerender } = renderHook(({ ids }) => useMultiServerLiveStats(ids), {
      initialProps: { ids: ['a'] },
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[0]?.statistics).toHaveLength(1));

    liveStats.mockReturnValueOnce(new Promise(() => {}));
    rerender({ ids: ['a', 'b'] });
    expect(
      result.current.series.map((s) => [s.statistics.length, s.statisticsStatus.state])
    ).toEqual([
      [1, 'live'],
      [0, 'pending'],
    ]);

    liveStats.mockResolvedValue(reply({ a: readings([siloPoint(NOW)]), c: readings([]) }));
    rerender({ ids: ['a', 'c'] });
    await waitFor(() => expect(result.current.series[0]?.statistics).toHaveLength(2));
    expect(result.current.series[0]?.statistics.map((p) => p.at)).toEqual([NOW - 5, NOW]);
  });

  it('starts clean when a deselected server is selected again', async () => {
    liveStats.mockImplementation(async (ids) =>
      reply(Object.fromEntries(ids.map((id) => [id, readings([siloPoint(NOW - 5)])])))
    );
    const { result, rerender } = renderHook(({ ids }) => useMultiServerLiveStats(ids), {
      initialProps: { ids: ['a', 'b'] },
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[1]?.statistics).toHaveLength(1));
    rerender({ ids: ['a'] });
    await waitFor(() => expect(liveStats).toHaveBeenLastCalledWith(['a'], expect.anything()));
    // Past the time the first reply itself is kept
    await act(() => vi.advanceTimersByTimeAsync(15_000));

    liveStats.mockImplementation(async (ids) =>
      reply(Object.fromEntries(ids.map((id) => [id, readings([siloPoint(NOW + 15)])])))
    );
    rerender({ ids: ['a', 'b'] });
    await waitFor(() =>
      expect(result.current.series[0]?.statistics.map((p) => p.at)).toEqual([NOW - 5, NOW + 15])
    );

    expect(result.current.series[1]?.statistics.map((p) => p.at)).toEqual([NOW + 15]);
  });

  it('gives each server its newest reading, and none once it has no data', async () => {
    const traffic = [
      { at: NOW - 6, timespan: 1, lanBytes: 50, wanBytes: 500 },
      { at: NOW - 60, timespan: 1, lanBytes: 9_999, wanBytes: 9_999 },
    ];
    liveStats.mockResolvedValueOnce(
      reply({
        a: readings([siloPoint(NOW)], { bandwidth: traffic, bandwidthStatus: status('live') }),
      })
    );
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[0]?.currentStatistics).not.toBeNull());
    expect(result.current.series[0]).toMatchObject({
      currentStatistics: siloPoint(NOW),
      currentBandwidth: { local: 10, remote: 100 },
    });

    liveStats.mockResolvedValue(reply({ a: readings([], { bandwidthStatus: status('noData') }) }));
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    expect(result.current.series[0]).toMatchObject({
      statistics: [siloPoint(NOW)],
      statisticsStatus: { state: 'noData' },
      currentStatistics: null,
      currentBandwidth: null,
    });
  });

  it.each([
    ['a Plex clock 21 s behind', 21, 21],
    ['a Plex clock 12 s behind, CPU sampled 3 s earlier', 12, 15],
    ['a CPU endpoint that hangs', 1, 60],
    ['no CPU samples', 15, null],
  ])('reads the current bandwidth of a stream with %s', async (_, rowLag, cpuLag) => {
    const bandwidth = Array.from({ length: 100 }, (_, i) => ({
      at: NOW - rowLag - i,
      timespan: 1,
      lanBytes: 50,
      wanBytes: 500,
    }));
    liveStats.mockResolvedValue(
      reply({
        a: readings(cpuLag === null ? [] : [siloPoint(NOW - cpuLag)], {
          bandwidth,
          bandwidthStatus: status('live'),
        }),
      })
    );

    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });

    await waitFor(() => expect(result.current.series[0]?.bandwidth).not.toHaveLength(0));
    expect(result.current.series[0]?.currentBandwidth).toEqual({ local: 50, remote: 500 });
  });

  it('reads no current bandwidth after the stream ended, on a slow Plex clock too', async () => {
    const bandwidth = [{ at: NOW - 30, timespan: 1, lanBytes: 50, wanBytes: 500 }];
    liveStats.mockResolvedValue(
      reply({
        a: readings([siloPoint(NOW - 15)], { bandwidth, bandwidthStatus: status('live') }),
      })
    );

    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });

    await waitFor(() =>
      expect(result.current.series[0]?.currentBandwidth).toEqual({ local: 0, remote: 0 })
    );
  });

  it.each([
    ['refuses', () => Promise.reject(new Error('Failed to fetch'))],
    ['never answers', () => new Promise<never>(() => {})],
  ])('ages a reading when Tracearr itself %s', async (_, answer) => {
    liveStats.mockResolvedValueOnce(reply({ a: readings([siloPoint(NOW)]) }));
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[0]?.statisticsStatus.state).toBe('live'));

    liveStats.mockImplementation(answer);
    const after = async (seconds: number) => {
      await act(() => vi.advanceTimersByTimeAsync(seconds * 1_000));
      return result.current.series[0];
    };
    expect((await after(14))?.statisticsStatus.state).toBe('live');
    expect(await after(2)).toMatchObject({
      statisticsStatus: { state: 'stale' },
      currentStatistics: siloPoint(NOW),
    });
    expect(await after(15)).toMatchObject({
      statisticsStatus: { state: 'noData' },
      currentStatistics: null,
    });
  });

  it('ages by time passed here, not by a browser clock that is off', async () => {
    const hour = 3_600_000;
    const ahead = readings([siloPoint(NOW + 3_600)], {
      statisticsStatus: {
        state: 'live',
        readAt: new Date(NOW_MS + hour).toISOString(),
        liveUntil: new Date(NOW_MS + hour + 15_000).toISOString(),
      },
    });
    liveStats.mockResolvedValueOnce({
      fetchedAt: new Date(NOW_MS + hour).toISOString(),
      servers: { a: ahead },
    });
    liveStats.mockRejectedValue(new Error('Failed to fetch'));
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[0]?.statisticsStatus.state).toBe('live'));

    await act(() => vi.advanceTimersByTimeAsync(16_000));

    expect(result.current.series[0]?.statisticsStatus.state).toBe('stale');
  });

  it('does not call a value live after the computer slept', async () => {
    liveStats.mockResolvedValueOnce(reply({ a: readings([siloPoint(NOW)]) }));
    liveStats.mockImplementation(() => new Promise(() => {}));
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(result.current.series[0]?.statisticsStatus.state).toBe('live'));

    // Asleep the clock runs on and no timer does
    vi.setSystemTime(NOW_MS + 20_000);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current.series[0]?.statisticsStatus.state).toBe('stale');

    vi.setSystemTime(NOW_MS + 600_000);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(result.current.series[0]?.statisticsStatus.state).toBe('noData');
  });

  it('counts the time a slow reply was under way', async () => {
    const sent = reply({ a: readings([siloPoint(NOW)]) });
    liveStats.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(sent), 8_000))
    );
    liveStats.mockImplementation(() => new Promise(() => {}));
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await act(() => vi.advanceTimersByTimeAsync(8_100));
    expect(result.current.series[0]?.statisticsStatus.state).toBe('live');

    await act(() => vi.advanceTimersByTimeAsync(8_000));

    expect(result.current.series[0]?.statisticsStatus.state).toBe('stale');
  });

  it('waits for a slow reply without asking twice, and gives up after 10 s', async () => {
    liveStats.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(reply({ a: readings([siloPoint(NOW)]) })), 9_000)
        )
    );
    liveStats.mockImplementation(
      (_ids, signal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        )
    );
    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await act(() => vi.advanceTimersByTimeAsync(8_900));
    expect(liveStats).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.series[0]?.statistics).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(14_000));
    const second = liveStats.mock.calls[1]?.[1];
    expect(liveStats).toHaveBeenCalledTimes(2);
    expect(second?.aborted).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(5_900));
    expect(second?.aborted).toBe(true);
  });

  it('keeps the lines while a server with samples is pending', async () => {
    liveStats.mockResolvedValueOnce(reply({ a: readings([siloPoint(NOW)]) }));
    const { result } = renderHook(() => useServerLiveStats('a'), { wrapper: wrapper(client()) });
    await waitFor(() => expect(result.current.statistics).toHaveLength(1));

    liveStats.mockResolvedValue(
      reply({ a: readings([], { statisticsStatus: status('pending') }) })
    );
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    expect(result.current.statistics).toHaveLength(1);
    expect(result.current.isLoading).toBe(false);
  });

  it('shows no data, not a loading chart, when the first request fails', async () => {
    liveStats.mockRejectedValue(new Error('Failed to fetch'));

    const { result } = renderHook(() => useServerLiveStats('a'), { wrapper: wrapper(client()) });
    expect(result.current.isLoading).toBe(true);

    await waitFor(() => expect(result.current.isLoading).toBe(false));
  });

  it('does not call a reply kept from the last visit live', async () => {
    const queryClient = client();
    liveStats.mockResolvedValueOnce(reply({ a: readings([siloPoint(NOW)]) }));
    const first = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(queryClient),
    });
    await waitFor(() => expect(first.result.current.series[0]?.statistics).toHaveLength(1));
    first.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    liveStats.mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(queryClient),
    });

    expect(result.current.series[0]?.statisticsStatus.state).toBe('pending');
  });

  it('asks again after 2 s while a server has yet to answer for the first time', async () => {
    liveStats.mockResolvedValueOnce(
      reply({ a: readings([], { statisticsStatus: status('pending') }) })
    );
    const { result } = renderHook(() => useServerLiveStats('a'), { wrapper: wrapper(client()) });
    await waitFor(() => expect(result.current.isLoading).toBe(true));

    liveStats.mockResolvedValue(reply({ a: readings([siloPoint(NOW)]) }));
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(liveStats).toHaveBeenCalledTimes(2);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.statistics).toHaveLength(1);
  });

  it('hands the charts new series once per reply, not on every render', async () => {
    liveStats.mockImplementation(async () => reply({ a: readings([siloPoint(NOW)]) }));
    const seen = new Set<unknown>();
    const { result, rerender } = renderHook(
      () => {
        const live = useMultiServerLiveStats(['a']);
        if (live.series[0]?.statistics.length) seen.add(live.series);
        return live;
      },
      { wrapper: wrapper(client()) }
    );
    await waitFor(() => expect(result.current.series[0]?.statistics).toHaveLength(1));
    rerender();
    expect(seen.size).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    rerender();
    expect(liveStats).toHaveBeenCalledTimes(2);
    expect(seen.size).toBe(2);
  });

  it('cancels the running request and stops while the tab is hidden, and asks at once after', async () => {
    let signal: AbortSignal | undefined;
    liveStats.mockImplementation((_ids, s) => {
      signal = s;
      return new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
    });
    renderHook(() => useMultiServerLiveStats(['a']), { wrapper: wrapper(client()) });
    await waitFor(() => expect(liveStats).toHaveBeenCalledOnce());

    act(() => focusManager.setFocused(false));
    expect(signal?.aborted).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(liveStats).toHaveBeenCalledOnce();

    act(() => focusManager.setFocused(true));
    await waitFor(() => expect(liveStats).toHaveBeenCalledTimes(2));
  });

  it('cancels the running request when the page is left', async () => {
    let signal: AbortSignal | undefined;
    liveStats.mockImplementation((_ids, s) => {
      signal = s;
      return new Promise(() => {});
    });
    const { unmount } = renderHook(() => useMultiServerLiveStats(['a']), {
      wrapper: wrapper(client()),
    });
    await waitFor(() => expect(liveStats).toHaveBeenCalledOnce());

    unmount();

    expect(signal?.aborted).toBe(true);
  });
});
