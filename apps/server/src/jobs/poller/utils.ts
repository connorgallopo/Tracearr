/**
 * Poller Utility Functions
 *
 * Pure utility functions for IP detection, client parsing, and formatting.
 * These functions have no side effects and are easily testable.
 */

import type { ActiveSession, Session } from '@tracearr/shared';
import { normalizeClient } from '../../utils/platformNormalizer.js';

export const parseJellyfinClient = normalizeClient;

// ============================================================================
// IP Address Utilities
// ============================================================================

/**
 * Check if an IP address is private/local (won't have GeoIP data)
 *
 * @param ip - IP address to check
 * @returns true if the IP is private/local
 *
 * @example
 * isPrivateIP('192.168.1.100'); // true
 * isPrivateIP('8.8.8.8');       // false
 */
export function isPrivateIP(ip: string): boolean {
  if (!ip) return true;

  // IPv4 private ranges
  const privateIPv4 = [
    /^10\./, // 10.0.0.0/8
    /^172\.(1[6-9]|2\d|3[01])\./, // 172.16.0.0/12
    /^192\.168\./, // 192.168.0.0/16
    /^127\./, // Loopback
    /^169\.254\./, // Link-local
    /^0\./, // Current network
  ];

  // IPv6 private ranges
  const privateIPv6 = [
    /^::1$/i, // Loopback
    /^fe80:/i, // Link-local
    /^fc/i, // Unique local
    /^fd/i, // Unique local
  ];

  return privateIPv4.some((r) => r.test(ip)) || privateIPv6.some((r) => r.test(ip));
}

// ============================================================================
// Rule Evaluation Session Filtering
// ============================================================================

/**
 * Keeps one play of an item per account, profile and device: the session a rule looks at, else the
 * newest. A server can list what a device left behind for half an hour beside the play it started
 * over, and the leftover is no further stream. A play without a device id or an item is always kept.
 */
export function withoutReplacedPlays<T extends Session>(sessions: T[], subjectId?: string): T[] {
  const kept = new Map<string, T>();
  const replaced = new Set<T>();
  for (const session of sessions) {
    const { serverUserId, profileId, deviceId, ratingKey } = session;
    if (!deviceId || !ratingKey) continue;
    const key = JSON.stringify([serverUserId, profileId, deviceId, ratingKey]);
    const other = kept.get(key);
    const wins =
      !other ||
      session.id === subjectId ||
      (other.id !== subjectId && new Date(session.startedAt) >= new Date(other.startedAt));
    if (wins) kept.set(key, session);
    const loser = wins ? other : session;
    if (loser) replaced.add(loser);
  }
  return replaced.size === 0 ? sessions : sessions.filter((session) => !replaced.has(session));
}

/**
 * Drops sessions rule evaluation must not count: trailers (a preroll or
 * trailer ahead of a movie is not a second stream), grace-flagged ones (at
 * least one confirmed missed poll, the system's own signal that the stream
 * probably stopped), unconfirmed pending ones and plays their device has
 * replaced (withoutReplacedPlays). Counting grace-flagged or pending sessions
 * makes concurrent-stream rules fire on phantoms, e.g. killing the stream a
 * user just switched to. Sessions missing for the first time in the current
 * tick are not flagged yet and still count, which keeps one anomalous poll
 * from distorting detection. Returns the input array untouched when nothing is
 * excluded so hot-path callers avoid a copy.
 */
export function excludeUncountableSessions(
  sessions: ActiveSession[],
  graceSessionIds: Set<string>,
  subjectId?: string
): ActiveSession[] {
  const countable = (s: ActiveSession) =>
    s.mediaType !== 'trailer' && !s.pending && !graceSessionIds.has(s.id);
  return withoutReplacedPlays(
    sessions.every(countable) ? sessions : sessions.filter(countable),
    subjectId
  );
}
