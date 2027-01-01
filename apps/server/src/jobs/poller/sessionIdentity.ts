/**
 * Session Identity
 *
 * How each server type keys a session for tracking, pending confirmation and termination.
 * Pending and kill-cooldown keys built from these outlive a restart or upgrade in Redis,
 * so their format must not change.
 */

import { SERVER_PROFILES, assertNever, type ServerType } from '@tracearr/shared';
import { isLiveViewer } from '../../services/mediaServer/shared/liveViewers.js';
import type { BuildCompositeKeyInput } from './types.js';

/**
 * Build a cache/tracking key for a session.
 * Plex, tofa and Silo: `serverId:sessionKey`. JF/Emby: `serverId:userId:deviceId:ratingKey`.
 */
export function buildCompositeKey(input: BuildCompositeKeyInput): string {
  const { serverType, serverId, externalUserId, deviceId, ratingKey, sessionKey } = input;
  const identity = SERVER_PROFILES[serverType].sessionIdentity;
  switch (identity) {
    case 'sessionKey':
      return `${serverId}:${sessionKey}`;
    case 'composite': {
      const deviceIdentifier = deviceId || sessionKey;
      return `${serverId}:${externalUserId}:${deviceIdentifier}:${ratingKey ?? ''}`;
    }
    default:
      return assertNever(identity);
  }
}

/** Key a pending session is stored under, given its tracking key and the server's session key. */
export function pendingSessionKey(
  type: ServerType,
  trackingKey: string,
  sessionKey: string
): string {
  const identity = SERVER_PROFILES[type].sessionIdentity;
  switch (identity) {
    case 'sessionKey':
      return sessionKey;
    case 'composite':
      return trackingKey;
    default:
      return assertNever(identity);
  }
}

/** Inverse of pendingSessionKey for a tracking key built by buildCompositeKey. */
export function pendingKeyFromTrackingKey(
  type: ServerType,
  serverId: string,
  trackingKey: string
): string {
  const identity = SERVER_PROFILES[type].sessionIdentity;
  switch (identity) {
    case 'sessionKey':
      return trackingKey.slice(serverId.length + 1);
    case 'composite':
      return trackingKey;
    default:
      return assertNever(identity);
  }
}

/** Plex stops a playback by Session.id, which differs from its sessionKey; JF/Emby by the session id stored as sessionKey. */
export function terminationSessionId(
  type: ServerType,
  session: { plexSessionId: string | null; sessionKey: string }
): string | null {
  const terminatesBy = SERVER_PROFILES[type].terminatesBy;
  switch (terminatesBy) {
    case 'plexSessionId':
      return session.plexSessionId;
    case 'sessionKey':
      return session.sessionKey;
    default:
      return assertNever(terminatesBy);
  }
}

/**
 * What tells that a new play goes on from an open play of the same item by the same person, which
 * then ends; null when the open one is a play of its own. Plex, Jellyfin and Emby can give one
 * playback a new session id. The tofa client lists only the newest session of a device on a file,
 * so an open play of that file has been replaced, and it folds nothing without a device id. Silo
 * lists every session until it ends, so two open ones are two plays.
 */
export function replacesOpenPlayOf(
  type: ServerType,
  deviceId: string | null | undefined
): 'device' | 'deviceAndFile' | null {
  switch (type) {
    case 'plex':
    case 'jellyfin':
    case 'emby':
      return 'device';
    case 'tofa':
      return deviceId ? 'deviceAndFile' : null;
    case 'silo':
      return null;
    default:
      return assertNever(type);
  }
}

/**
 * Some Plex clients (Plexamp) report no Session.id, and Plex cannot stop a playback without one.
 * tofa and Silo stop playback sessions only, so a live viewer listed without one cannot be stopped.
 */
export function canTerminate(
  type: ServerType,
  session: { plexSessionId?: string | null; sessionKey: string }
): boolean {
  switch (type) {
    case 'plex':
      return !!session.plexSessionId;
    case 'jellyfin':
    case 'emby':
      return true;
    case 'tofa':
    case 'silo':
      return !isLiveViewer(session.sessionKey);
    default:
      return assertNever(type);
  }
}
