import type { LiveStatsState, LiveStatsStatus, ServerResourceDataPoint } from '@tracearr/shared';
import type { ServerLiveStatsSeries } from '@/hooks/queries/useServers';

export const liveStatus = (state: LiveStatsState): LiveStatsStatus => ({
  state,
  readAt: state === 'live' || state === 'stale' ? '2026-12-26T18:00:00Z' : null,
  liveUntil: state === 'live' || state === 'stale' ? '2026-12-26T18:00:15Z' : null,
});

export const cpuSample = (
  at: number,
  cpu: number | null,
  memory = 10
): ServerResourceDataPoint => ({
  at,
  timespan: 5,
  hostCpuUtilization: 30,
  hostMemoryUtilization: 60,
  processCpuUtilization: cpu,
  processMemoryUtilization: memory,
});

/** One server's live stats; `cpu` are samples five seconds apart, the last at `now`. */
export function liveSeries(
  serverId: string,
  cpu: (number | null)[],
  {
    now = 1000,
    state = 'live',
    bandwidthMbps,
  }: { now?: number; state?: LiveStatsState; bandwidthMbps?: number } = {}
): ServerLiveStatsSeries {
  const statistics = cpu.map((value, index) =>
    cpuSample(now - 5 * (cpu.length - 1 - index), value)
  );
  const known = state === 'live' || state === 'stale';
  const bytes = ((bandwidthMbps ?? 0) * 1e6) / 8;
  return {
    serverId,
    statistics,
    statisticsStatus: liveStatus(state),
    currentStatistics: known ? (statistics[statistics.length - 1] ?? null) : null,
    bandwidth:
      bandwidthMbps === undefined ? [] : [{ at: now, timespan: 1, lanBytes: 0, wanBytes: bytes }],
    bandwidthStatus: liveStatus(bandwidthMbps === undefined ? 'notSupported' : state),
    currentBandwidth: bandwidthMbps !== undefined && known ? { local: 0, remote: bytes } : null,
  };
}
