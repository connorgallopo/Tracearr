import type { ServerBandwidthDataPoint } from '@tracearr/shared';
import type { SiloSession } from './types.js';

/** What one Silo sent its viewers, worked out from the running byte count it keeps per session */
export interface SiloTraffic {
  /** The last count taken from each live session */
  counts: Map<string, { bytes: number; second: number; series: string }>;
  /** Bytes sent in each second, by Silo's clock */
  seconds: Map<number, ServerBandwidthDataPoint>;
}

export const newSiloTraffic = (): SiloTraffic => ({ counts: new Map(), seconds: new Map() });

/**
 * Silo stops counting a session five minutes after it last sent it anything, so a paused one
 * without a count is sent nothing. A playing one without a count is unknown.
 */
export const isSiloQuiet = (sessions: SiloSession[]) =>
  sessions.every((session) => !session.egress && session.is_paused);

function addBytes(traffic: SiloTraffic, at: number, isLocal: boolean, bytes: number): void {
  const row = traffic.seconds.getOrInsertComputed(at, () => ({
    at,
    timespan: 1,
    lanBytes: 0,
    wanBytes: 0,
  }));
  if (isLocal) row.lanBytes += bytes;
  else row.wanBytes += bytes;
}

/**
 * Takes in the counts of the live sessions and gives the traffic of the last keepSeconds, newest
 * first, in rows of one second as Plex sends them. No rows when Silo did not say what it sent.
 *
 * Two counts of a session compare only within one series, which names the servers behind them.
 *
 * @param quietAt - The second, by Silo's clock, at which it was sending nothing
 */
export function countSiloTraffic(
  traffic: SiloTraffic,
  sessions: SiloSession[],
  quietAt: number | undefined,
  keepSeconds: number
): ServerBandwidthDataPoint[] {
  const { counts, seconds } = traffic;
  const listed = new Set(sessions.map((session) => session.session_id));
  for (const id of counts.keys()) if (!listed.has(id)) counts.delete(id);

  for (const { session_id, egress, stream_location } of sessions) {
    if (!egress) continue;
    const { bytes, series } = egress;
    const second = Math.floor(Date.parse(egress.measured_at) / 1000);
    const last = counts.get(session_id);
    // A load balancer can answer from a server whose count is older
    if (last && second <= last.second) continue;
    counts.set(session_id, { bytes, second, series });
    if (!last || series !== last.series || bytes < last.bytes) continue;

    const elapsed = second - last.second;
    if (elapsed > keepSeconds) continue;
    for (let at = last.second + 1; at <= second; at++) {
      addBytes(traffic, at, stream_location === 'local', (bytes - last.bytes) / elapsed);
    }
  }
  if (quietAt !== undefined) addBytes(traffic, quietAt, true, 0);

  const rows = [...seconds.values()].sort((a, b) => b.at - a.at);
  const cutoff = (rows[0]?.at ?? 0) - keepSeconds;
  for (const at of seconds.keys()) if (at < cutoff) seconds.delete(at);

  const isKnown = quietAt !== undefined || sessions.some((session) => session.egress);
  return isKnown ? rows.filter((row) => row.at >= cutoff) : [];
}
