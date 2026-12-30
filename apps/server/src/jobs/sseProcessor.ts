/**
 * SSE Event Processor
 *
 * Handles incoming SSE events and updates sessions accordingly.
 * This bridges the real-time SSE events to the existing session processing logic.
 *
 * Flow:
 * 1. SSE event received (playing/paused/stopped/progress)
 * 2. Fetch full session details from Plex API (SSE only gives minimal info)
 * 3. Process session update using existing poller logic
 * 4. Broadcast updates via WebSocket
 */

import { SESSION_WRITE_RETRY, type PlexPlaySessionNotification } from '@tracearr/shared';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../db/client.js';
import { servers, serverUserExternalAliases, serverUsers, sessions, users } from '../db/schema.js';
import { personNameColumn } from '../utils/representativeAccount.js';
import {
  ACTIVE_SESSION_CHUNK_BOUND_MS,
  readSessionRow,
  sessionRowById,
} from '../db/sessions/row.js';
import { getGeoIPSettings } from '../routes/settings.js';
import type { CacheService, PubSubService } from '../services/cache.js';
import { pollAllDownloads } from '../services/downloads/activityLogPoll.js';
import { createMediaServerClient } from '../services/mediaServer/index.js';
import { isLiveServer, liveServers } from '../services/liveServers.js';
import { extractLiveUuid } from '../services/mediaServer/plex/plexUtils.js';
import { resolveSessionGeo } from '../services/serverLocations.js';
import {
  assembleEvaluationInputs,
  loadEvaluationContext,
  loadEvaluationServerUser,
  toRuleSession,
} from '../services/automations/events/contextAssembly.js';
import { dispatch } from '../services/automations/events/dispatcher.js';
import {
  dispatchServerHealthById,
  dispatchSessionFirstSeen,
  dispatchSessionWatched,
} from '../services/automations/events/producers.js';
import { markServerDown, markServerUp, noteCheck } from '../services/serverOutages.js';
import { registerService, unregisterService } from '../services/serviceTracker.js';
import { getWatchedThreshold } from '../services/settings.js';
import { sseManager, type SSEManagerEvents } from '../services/sseManager.js';
import { getIdentityServerUserIds } from '../services/userService.js';
import { createLogger } from '../utils/logger.js';
import {
  batchGetLibraryItemIdentity,
  getActiveAutomations,
  getServerUserIdByExternalId,
} from './poller/database.js';
import {
  clearDbWriteTracking,
  recordDbWrite,
  shouldFlushDbWrite,
} from './poller/dbWriteThrottle.js';
import { isPollerRunning, triggerReconciliationPoll } from './poller/index.js';
import {
  buildActiveSession,
  buildPendingActiveSession,
  confirmAndPersistSession,
  findActiveSession,
  findActiveSessionsAll,
  handleMediaChangeAtomic,
  handleQualityChangeFallout,
  stopSessionAtomic,
} from './poller/sessionLifecycle.js';
import {
  mapMediaSession,
  pickLiveSessionFields,
  pickStreamDetailFields,
} from './poller/sessionMapper.js';
import {
  calculatePauseAccumulation,
  checkWatchCompletion,
  createInitialConfirmationState,
  detectMediaChange,
  isPlaybackConfirmed,
  updateConfirmationState,
} from './poller/stateTracker.js';
import {
  PENDING_STOP_PERSIST_MIN_PROGRESS_MS,
  type PendingSessionData,
  type SessionStopInput,
} from './poller/types.js';
import { broadcastViolations } from './poller/violations.js';
import { refreshServerVersion } from './serverUpdateChecker.js';

const sseLogger = createLogger('SSEProcessor');

let cacheService: CacheService | null = null;
let pubSubService: PubSubService | null = null;
let isRunning = false;

// With nothing polling, how long a dropped live connection must stay down before
// the server is marked down; it rides out brief blips.
const SERVER_DOWN_THRESHOLD_MS = 60 * 1000;

// Orphan sweep threshold in milliseconds
// Pending sessions older than this are considered orphaned and will be swept
const ORPHAN_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes

// Playing notifications carry no user, so the repeat-tick fast path could
// latch onto a stale foreign row that matches sessionKey+ratingKey+deviceId.
// Each session gets a bounded fast-path window; expiry forces one full pass
// whose server-user check unlatches any foreign row.
const FAST_PATH_REVALIDATE_MS = 60 * 1000;
const fastPathWindowStart = new Map<string, number>();

const downTimers = new Map<string, NodeJS.Timeout>();

// Store wrapped handlers so we can properly remove them
interface SessionEvent {
  serverId: string;
  notification: PlexPlaySessionNotification;
}
interface FallbackEvent {
  serverId: string;
  serverName: string;
}
type SocketStopEvent = SSEManagerEvents['socket:session:stopped'];
const wrappedHandlers = {
  playing: (e: SessionEvent) => void handlePlaying(e),
  paused: (e: SessionEvent) => void handlePaused(e),
  stopped: (e: SessionEvent) => void handleStopped(e),
  progress: (e: SessionEvent) => void handleProgress(e),
  socketStopped: (e: SocketStopEvent) => void handleSocketStopped(e),
  reconciliation: () =>
    void handleReconciliation().catch((err: unknown) =>
      console.error('[SSEProcessor] Error in reconciliation handler:', err)
    ),
  fallbackActivated: (e: FallbackEvent) => handleFallbackActivated(e),
  fallbackDeactivated: (e: FallbackEvent) =>
    void handleFallbackDeactivated(e).catch((err: unknown) =>
      console.error('[SSEProcessor] Error in fallbackDeactivated handler:', err)
    ),
};

/**
 * Initialize the SSE processor with cache services
 */
export function initializeSSEProcessor(cache: CacheService, pubSub: PubSubService): void {
  cacheService = cache;
  pubSubService = pubSub;
}

/**
 * Clean up orphaned pending sessions from a previous server instance.
 * Should be called on startup before starting the SSE processor.
 *
 * Orphaned pending sessions can occur if the server crashes or restarts
 * while sessions are in the pending state (< 30s confirmation).
 * These would have stale data if they were later "confirmed".
 *
 * The reconciliation poll will pick up any still-active playback
 * and create fresh pending sessions with current data.
 */
export async function cleanupOrphanedPendingSessions(): Promise<void> {
  if (!cacheService) {
    console.warn('[SSEProcessor] Cache service not initialized, skipping orphan cleanup');
    return;
  }

  const cache = cacheService;
  // Dashboard invalidation is deferred to one call after the loop (instead of
  // one SCAN per removed session) - the flag must survive a mid-loop throw,
  // hence the outer try/finally rather than folding this into the return path.
  let dashboardStatsDirty = false;
  try {
    const pendingKeys = await cache.getAllPendingSessionKeys();

    if (pendingKeys.length === 0) {
      console.log('[SSEProcessor] No orphaned pending sessions found');
      return;
    }

    console.log(`[SSEProcessor] Cleaning up ${pendingKeys.length} orphaned pending session(s)`);

    for (const { serverId, sessionKey } of pendingKeys) {
      const pendingData = await cache.getPendingSession(serverId, sessionKey);
      if (pendingData) {
        // Remove from all caches
        await cache.deletePendingSession(serverId, sessionKey);
        await cache.removeActiveSession(pendingData.id, { skipDashboardInvalidation: true });
        dashboardStatsDirty = true;

        console.log(
          `[SSEProcessor] Cleaned up orphaned session ${sessionKey} (${pendingData.processed.mediaTitle})`
        );
      } else {
        // Hash already expired: this member is a zombie left behind in
        // PENDING_SESSION_IDS. deletePendingSession's del is a no-op here;
        // its srem is what actually clears it.
        await cache.deletePendingSession(serverId, sessionKey);
      }
    }

    console.log('[SSEProcessor] Orphaned pending session cleanup complete');
  } catch (error) {
    console.error('[SSEProcessor] Error cleaning up orphaned pending sessions:', error);
  } finally {
    if (dashboardStatsDirty) {
      // Runs at startup before startSSEProcessor and sseManager.start. A bare
      // throw here escapes to index.ts's catch and skips both, leaving SSE dead
      // until restart. Degrade to a logged error instead.
      try {
        await cache.invalidateDashboardStatsCache();
      } catch (error) {
        console.error(
          '[SSEProcessor] Error invalidating dashboard stats after orphan cleanup:',
          error
        );
      }
    }
  }
}

/**
 * Start the SSE processor
 * Subscribes to SSE manager events and processes them
 * Note: sseManager.start() is called separately in index.ts after server is listening
 */
export function startSSEProcessor(): void {
  if (!cacheService || !pubSubService) {
    throw new Error('SSE processor not initialized');
  }

  if (isRunning) {
    console.log('[SSEProcessor] Already running, skipping start');
    return;
  }

  console.log('[SSEProcessor] Starting');
  isRunning = true;
  registerService('sse-processor', {
    name: 'SSE Processor',
    description: 'Processes real-time Plex SSE events',
    intervalMs: 0, // event-driven, not interval-based
  });

  // Subscribe to SSE events
  sseManager.on('plex:session:playing', wrappedHandlers.playing);
  sseManager.on('plex:session:paused', wrappedHandlers.paused);
  sseManager.on('plex:session:stopped', wrappedHandlers.stopped);
  sseManager.on('plex:session:progress', wrappedHandlers.progress);
  sseManager.on('socket:session:stopped', wrappedHandlers.socketStopped);
  sseManager.on('reconciliation:needed', wrappedHandlers.reconciliation);

  // Subscribe to server health events (SSE connection state changes)
  sseManager.on('fallback:activated', wrappedHandlers.fallbackActivated);
  sseManager.on('fallback:deactivated', wrappedHandlers.fallbackDeactivated);

  if (!isPollerRunning()) {
    void armDownTimersForUnconnectedServers().catch((error: unknown) =>
      console.error('[SSEProcessor] Failed to arm down timers on start:', error)
    );
  }
}

/**
 * Every server starts in fallback, so one that never connects after a start emits no
 * fallback:activated; with nothing polling, its down timer has to start here.
 */
async function armDownTimersForUnconnectedServers(): Promise<void> {
  const rows = await liveServers();
  if (!isRunning) return;
  for (const server of rows) {
    if (sseManager.isInFallback(server.id)) armDownTimer(server.id, server.name);
  }
}

/**
 * Stop the SSE processor
 * Note: sseManager.stop() is called separately in index.ts during cleanup
 */
export function stopSSEProcessor(): void {
  if (!isRunning) {
    console.log('[SSEProcessor] Not running, skipping stop');
    return;
  }

  console.log('[SSEProcessor] Stopping');
  isRunning = false;
  fastPathWindowStart.clear();
  unregisterService('sse-processor');

  sseManager.off('plex:session:playing', wrappedHandlers.playing);
  sseManager.off('plex:session:paused', wrappedHandlers.paused);
  sseManager.off('plex:session:stopped', wrappedHandlers.stopped);
  sseManager.off('plex:session:progress', wrappedHandlers.progress);
  sseManager.off('socket:session:stopped', wrappedHandlers.socketStopped);
  sseManager.off('reconciliation:needed', wrappedHandlers.reconciliation);
  sseManager.off('fallback:activated', wrappedHandlers.fallbackActivated);
  sseManager.off('fallback:deactivated', wrappedHandlers.fallbackDeactivated);

  for (const timer of downTimers.values()) clearInterval(timer);
  downTimers.clear();
}

/** The historical switch drops the server's down timer; it clears the health key itself. */
export function clearServerDownState(serverId: string): void {
  clearInterval(downTimers.get(serverId));
  downTimers.delete(serverId);
}

/**
 * Handle playing event (new session or resume)
 * Also updates pending sessions (Redis-only) with playing state
 */
async function handlePlaying(event: {
  serverId: string;
  notification: PlexPlaySessionNotification;
}): Promise<void> {
  const { serverId, notification } = event;

  // Extract liveUuid from SSE key for Live TV sessions
  // Live TV uses stable UUIDs across channel changes, unlike ratingKey
  const liveUuid = extractLiveUuid(notification.key);

  try {
    // First check for a pending session (Redis-only, not yet confirmed)
    // This handles resume from pause for pending sessions
    if (cacheService) {
      const pendingData = await cacheService.getPendingSession(serverId, notification.sessionKey);
      if (pendingData) {
        // Fetch fresh session data to check for media change
        const result = await fetchFullSession(serverId, notification.sessionKey);
        if (result) {
          // Check if media changed (e.g., autoplay next episode before 30s confirmation)
          // For Live TV, compare liveUuid instead of ratingKey (channel changes are not media changes)
          if (
            detectMediaChange(
              pendingData.processed.ratingKey,
              result.session.ratingKey,
              pendingData.processed.liveUuid,
              liveUuid
            )
          ) {
            console.log(
              `[SSEProcessor] Media change detected on pending session ${notification.sessionKey}: ` +
                `${pendingData.processed.mediaTitle} -> ${result.session.mediaTitle}`
            );
            // Discard old pending session (phantom - never confirmed)
            await discardPendingSession(serverId, notification.sessionKey, pendingData);
            // Create fresh pending session for new media
            await createNewSession(serverId, result.session, result.server, liveUuid);
            return;
          }
        }
        // No media change - just update the pending session state
        await updatePendingSession(
          serverId,
          notification.sessionKey,
          pendingData,
          'playing',
          notification.viewOffset
        );
        return;
      }
    }

    // Look up by sessionKey alone. Passing the incoming ratingKey would filter
    // out the still-active old row on a real media change (same sessionKey, new
    // ratingKey), leaving detectMediaChange below unreachable.
    const existingRow = await findActiveSession({
      serverId,
      sessionKey: notification.sessionKey,
    });

    // Plex delivers its progress stream as repeated 'playing' notifications
    // with an advancing viewOffset. When the active row already matches this
    // exact playback (same device, same media, already playing), take the
    // throttled progress path: no /status/sessions fetch, one DB write per
    // throttle window. The window expires after FAST_PATH_REVALIDATE_MS so
    // the full path re-checks the server user. Everything else (new play,
    // resume, media change, live TV) falls through to the full path, and the
    // 30s reconciliation poll covers mid-stream transcode flips.
    if (existingRow && (await tryFastPath(existingRow, notification, 'playing'))) {
      return;
    }

    const result = await fetchFullSession(serverId, notification.sessionKey);
    if (!result) {
      return;
    }

    const { session, server } = result;

    // Plex resets sessionKey counters on PMS restart, so within the
    // reconciliation window a stale open row from one user can carry the same
    // sessionKey a different user's new play now uses. Only reuse the row when
    // its server user matches this event's user; otherwise treat it as no match
    // so the stale row falls to its own cleanup and the create path below runs.
    // createNewSession re-applies this same server-user match under its lock, so
    // the foreign row is never reused and a fresh row is written under the
    // correct user.
    let existingSession = existingRow;
    if (existingRow) {
      const incomingServerUserId = await getServerUserIdByExternalId(
        serverId,
        session.externalUserId
      );
      if (incomingServerUserId !== existingRow.serverUserId) {
        existingSession = null;
      }
    }

    if (existingSession) {
      // DB doesn't store liveUuid; reuse incoming if mediaType is 'live'
      const existingLiveUuid = existingSession.mediaType === 'live' ? liveUuid : undefined;
      if (
        detectMediaChange(existingSession.ratingKey, session.ratingKey, existingLiveUuid, liveUuid)
      ) {
        await handleMediaChange(existingSession, session, server);
        return;
      }

      await updateExistingSession(existingSession, session, 'playing');
    } else {
      // Check if this session was recently terminated (cooldown prevents re-creation)
      if (cacheService && session.ratingKey) {
        const hasCooldown = await cacheService.hasTerminationCooldown(
          serverId,
          notification.sessionKey,
          session.ratingKey
        );
        if (hasCooldown) {
          console.log(
            `[SSEProcessor] Session ${notification.sessionKey} was recently terminated, ignoring playing event`
          );
          return;
        }
      }

      // Pass server and liveUuid to avoid redundant lookups
      await createNewSession(serverId, session, server, liveUuid);
    }
  } catch (error) {
    console.error('[SSEProcessor] Error handling playing event:', error);
  }
}

/**
 * Handle paused event
 * Also updates pending sessions (Redis-only) with pause state
 */
async function handlePaused(event: {
  serverId: string;
  notification: PlexPlaySessionNotification;
}): Promise<void> {
  const { serverId, notification } = event;

  try {
    // First check for a pending session (Redis-only, not yet confirmed)
    if (cacheService) {
      const pendingData = await cacheService.getPendingSession(serverId, notification.sessionKey);
      if (pendingData) {
        await updatePendingSession(serverId, notification.sessionKey, pendingData, 'paused');
        return;
      }
    }

    // Check for confirmed session in DB
    const existingSession = await findActiveSession({
      serverId,
      sessionKey: notification.sessionKey,
    });

    if (!existingSession) {
      return;
    }

    if (await tryFastPath(existingSession, notification, 'paused')) {
      return;
    }

    const result = await fetchFullSession(serverId, notification.sessionKey);
    if (!result) {
      return;
    }

    // Same cross-user guard as handlePlaying: after a PMS restart this
    // sessionKey can still be held by a stale row from another user. Updating
    // that row would splice this user's stream into it and refresh its
    // lastSeenAt on every pause, so it never ages out of the stale sweep.
    // Leave the foreign row to its own cleanup instead.
    const incomingServerUserId = await getServerUserIdByExternalId(
      serverId,
      result.session.externalUserId
    );
    if (incomingServerUserId !== existingSession.serverUserId) {
      if (incomingServerUserId === null) {
        // Lookup miss, not a foreign row: reachable mid-stream after a user
        // merge re-points the account. Reconciliation applies the pause ~30s
        // later; log so the gap is diagnosable.
        console.log(
          `[SSEProcessor] Pause dropped: no server user for external id on server ${serverId}`
        );
      }
      return;
    }

    await updateExistingSession(existingSession, result.session, 'paused');
  } catch (error) {
    console.error('[SSEProcessor] Error handling paused event:', error);
  }
}

/**
 * Handle stopped event
 * If session is still pending and unconfirmed, discard it unless it showed real
 * progress (a short resume near the end of a file), in which case persist it.
 * If session is confirmed, stop it normally.
 */
async function handleStopped(event: {
  serverId: string;
  notification: PlexPlaySessionNotification;
}): Promise<void> {
  const { serverId, notification } = event;

  try {
    // First check for a pending session (Redis-only, not yet confirmed)
    if (cacheService) {
      const pendingData = await cacheService.getPendingSession(serverId, notification.sessionKey);
      if (pendingData) {
        const outcome = await settlePendingStop(serverId, notification.sessionKey, pendingData);
        if (outcome === 'discarded') return;
        if (outcome === 'persisted') {
          const sessionRow = await findActiveSession({
            serverId,
            sessionKey: notification.sessionKey,
            ratingKey: pendingData.processed.ratingKey,
          });
          if (sessionRow) await stopSession(sessionRow);
          return;
        }
      }
    }

    // Query without limit to handle any duplicate sessions that may exist.
    // The stopping user's identity is unknowable here (the session is already
    // gone from Plex), so the ratingKey is the only guard against closing a
    // foreign row that shares this sessionKey after a PMS restart. Live TV is
    // exempt: its ratingKey changes per channel and the row never re-syncs,
    // so live rows match on sessionKey alone.
    const candidateSessions = await findActiveSessionsAll({
      serverId,
      sessionKey: notification.sessionKey,
    });
    const existingSessions =
      notification.ratingKey == null
        ? candidateSessions
        : candidateSessions.filter(
            (s) =>
              s.ratingKey === notification.ratingKey ||
              // Live rows can't match on ratingKey (channel changes rotate it),
              // so they close on device instead; without the device check a
              // non-live stop sharing this sessionKey after a PMS restart
              // would close a foreign live stream
              (s.mediaType === 'live' &&
                (notification.clientIdentifier == null ||
                  s.deviceId === notification.clientIdentifier))
          );

    if (existingSessions.length === 0) {
      return;
    }

    // Stop all matching sessions (handles potential duplicates)
    for (const session of existingSessions) {
      await stopSession(session);
    }
  } catch (error) {
    console.error('[SSEProcessor] Error handling stopped event:', error);
  }
}

/**
 * A pending session that stopped: discarded unless it showed real progress (a short resume
 * near the end of a file), in which case it is persisted so the caller can close the row.
 */
async function settlePendingStop(
  serverId: string,
  sessionKey: string,
  pendingData: PendingSessionData
): Promise<'discarded' | 'persisted' | 'not-persisted'> {
  const { maxViewOffset, initialViewOffset } = pendingData.confirmation;
  const progress = maxViewOffset - (initialViewOffset ?? maxViewOffset);

  if (progress < PENDING_STOP_PERSIST_MIN_PROGRESS_MS) {
    await discardPendingSession(serverId, sessionKey, pendingData);
    console.log(
      `[SSEProcessor] Discarded phantom session ${sessionKey} (id: ${pendingData.id}) ` +
        `(stopped before 30s confirmation)`
    );
    return 'discarded';
  }

  // Real playback happened; a short resume near the end of a file must still reach history
  // and flip watched-state. Age-based confirmation was never reached, so the observed
  // progress is the evidence here.
  const persisted = await confirmPendingSessionAndPersist(serverId, sessionKey, {
    ...pendingData,
    confirmation: { ...pendingData.confirmation, confirmedPlayback: true },
  });
  // Not persisted has three causes: the in-lock pending recheck found the entry already
  // discarded (no row exists to close), the existingActive recheck found a row already
  // persisted or the create lock was contended (a concurrent caller got there first), or a
  // kill_stream rule terminated the session while confirming it (termination.ts already
  // closed and broadcast it). Callers fall through to their lookup-and-stop so a row from
  // the concurrent-caller case still gets closed instead of lingering until the stale sweep.
  return persisted ? 'persisted' : 'not-persisted';
}

/**
 * tofa and Silo report a stop with whether an admin stopped it, and the final position when the
 * server sent one. Their session ids are never reused, so every open row under the id is the play
 * that stopped, and a later poll must not open the id again.
 */
async function handleSocketStopped(event: SocketStopEvent): Promise<void> {
  const { serverId, sessionId, positionMs, stoppedByAdmin } = event;
  // The poller checks the hold only for a listed session with an item key, so a play whose
  // media never resolved cannot be held off this way.
  const holdOff = async (ratingKey: string | null) => {
    if (ratingKey) await cacheService?.setTerminationCooldown(serverId, sessionId, ratingKey);
  };

  try {
    if (cacheService) {
      const pendingData = await cacheService.getPendingSession(serverId, sessionId);
      if (
        pendingData &&
        (await settlePendingStop(serverId, sessionId, pendingData)) === 'discarded'
      ) {
        await holdOff(pendingData.processed.ratingKey);
        return;
      }
    }

    const rows = await findActiveSessionsAll({ serverId, sessionKey: sessionId });
    for (const row of rows) {
      // A channel play's position never moves, and would cap its time watched at that position
      const progressMs = row.mediaType === 'live' ? row.progressMs : (positionMs ?? row.progressMs);
      // Stopped first: once the row is stopped, a poll still holding the older position
      // cannot write it over the final one.
      await stopSession({ ...row, progressMs }, { forceStopped: stoppedByAdmin });
      await db.update(sessions).set({ progressMs }).where(sessionRowById(row));
      await holdOff(row.ratingKey);
    }
  } catch (error) {
    console.error('[SSEProcessor] Error handling a socket stop event:', error);
  }
}

/** True when the progress path handled the tick; false sends the caller down the full path. */
async function tryFastPath(
  row: typeof sessions.$inferSelect,
  notification: PlexPlaySessionNotification,
  state: 'playing' | 'paused'
): Promise<boolean> {
  if (
    row.state !== state ||
    row.mediaType === 'live' ||
    row.ratingKey !== notification.ratingKey ||
    row.deviceId !== notification.clientIdentifier
  ) {
    return false;
  }
  const windowStart = fastPathWindowStart.get(row.id);
  if (windowStart !== undefined && Date.now() - windowStart >= FAST_PATH_REVALIDATE_MS) {
    fastPathWindowStart.delete(row.id);
    return false;
  }
  if (windowStart === undefined) fastPathWindowStart.set(row.id, Date.now());
  await applySessionProgress(row, notification.viewOffset);
  return true;
}

/**
 * Apply a position update to a confirmed session at throttled DB cost: the
 * Redis cache updates on every call so dashboards stay live, while the DB
 * write coalesces through shouldFlushDbWrite. Watched transitions flush
 * immediately. Reached from the repeat-tick fast path and from Plex buffering
 * notifications, which arrive as progress and never change state or pause
 * accounting.
 */
async function applySessionProgress(
  existingSession: typeof sessions.$inferSelect,
  viewOffset: number,
  buffering = false
): Promise<void> {
  const now = new Date();
  let watched = existingSession.watched;
  if (!watched && existingSession.totalDurationMs) {
    const elapsedMs = now.getTime() - existingSession.startedAt.getTime();
    const pausedMs = existingSession.pausedDurationMs || 0;
    // Account for ongoing pause if currently paused
    const ongoingPauseMs = existingSession.lastPausedAt
      ? now.getTime() - existingSession.lastPausedAt.getTime()
      : 0;
    const currentWatchTimeMs = Math.max(0, elapsedMs - pausedMs - ongoingPauseMs);
    watched = checkWatchCompletion(
      currentWatchTimeMs,
      viewOffset,
      existingSession.totalDurationMs,
      await getWatchedThreshold(existingSession.mediaType)
    );
  }

  const watchedTransition = watched && !existingSession.watched;
  let wasStoppedConcurrently = false;
  if (watchedTransition || shouldFlushDbWrite(existingSession.id, now.getTime())) {
    // Guarded by isNull(stoppedAt): a stop racing this write must not
    // resurrect the session into the cache.
    const updateResult = await db
      .update(sessions)
      .set({
        progressMs: viewOffset,
        lastSeenAt: now, // Update for stale session detection
        watched,
      })
      .where(and(sessionRowById(existingSession), isNull(sessions.stoppedAt)))
      .returning({ id: sessions.id });

    if (updateResult.length === 0) {
      wasStoppedConcurrently = true;
      console.log(
        `[SSEProcessor] Session ${existingSession.id} already stopped, skipping progress resurrection`
      );
    } else {
      recordDbWrite(existingSession.id, now.getTime());
    }
  }

  if (wasStoppedConcurrently) {
    return;
  }

  if (watchedTransition) {
    const violations = await dispatchSessionWatched(
      existingSession,
      { progressMs: viewOffset },
      now
    );
    await broadcastViolations(violations, existingSession, pubSubService);
  }

  if (cacheService) {
    const cached = await cacheService.getSessionById(existingSession.id);
    if (cached) {
      const bufferingChanged = (cached.buffering ?? false) !== buffering;
      cached.progressMs = viewOffset;
      cached.watched = watched;
      cached.buffering = buffering;
      await cacheService.updateActiveSession(cached);

      // Progress ticks are frequent; broadcast only watched and buffering flips
      if ((watchedTransition || bufferingChanged) && pubSubService) {
        await pubSubService.publish('session:updated', cached);
      }
    }
  }
}

/**
 * Handle progress event (periodic position updates)
 * Also handles pending session confirmation - if viewOffset exceeds 30s threshold,
 * the session is persisted to DB and rules are evaluated.
 * Plex buffering notifications arrive here; plain progress ticks come in as
 * repeated 'playing' or 'paused' notifications and take the fast path instead.
 */
async function handleProgress(event: {
  serverId: string;
  notification: PlexPlaySessionNotification;
}): Promise<void> {
  const { serverId, notification } = event;

  try {
    // First check for a pending session (Redis-only, not yet confirmed)
    if (cacheService) {
      const pendingData = await cacheService.getPendingSession(serverId, notification.sessionKey);
      if (pendingData) {
        // Update progress and check confirmation threshold
        await updatePendingSession(
          serverId,
          notification.sessionKey,
          pendingData,
          pendingData.currentState as 'playing' | 'paused',
          notification.viewOffset
        );
        return;
      }
    }

    const existingSession = await findActiveSession({
      serverId,
      sessionKey: notification.sessionKey,
    });

    // An autoplayed next item reuses the sessionKey; its position must not land
    // on the old row. The next playing tick takes the full path and handles it.
    if (
      !existingSession ||
      existingSession.mediaType === 'live' ||
      existingSession.ratingKey !== notification.ratingKey
    ) {
      return;
    }

    await applySessionProgress(
      existingSession,
      notification.viewOffset,
      notification.state === 'buffering'
    );
  } catch (error) {
    console.error('[SSEProcessor] Error handling progress event:', error);
  }
}

/**
 * Handle reconciliation request - triggers a light poll to catch missed events
 */
async function handleReconciliation(): Promise<void> {
  sseLogger.debug('Triggering reconciliation poll');
  await triggerReconciliationPoll();
  // Detached: a slow or unreachable media server must not hold up the sweep and retries
  void pollAllDownloads().catch((error: unknown) => {
    console.error('[SSEProcessor] Download poll failed:', error);
  });

  // Run maintenance tasks during reconciliation
  await sweepOrphanedPendingSessions();
  await processSessionWriteRetries();
}

/**
 * Sweep orphaned pending sessions that have not been seen in ORPHAN_THRESHOLD_MS.
 * These are sessions that may have been left behind due to missed stop events.
 *
 * @param cache Optional cache service (for testing), defaults to module cacheService
 */
export async function sweepOrphanedPendingSessions(cache?: CacheService | null): Promise<void> {
  const svc = cache ?? cacheService;
  if (!svc) return;

  const now = Date.now();
  let sweptCount = 0;
  let zombieCount = 0;
  // Same deferred-invalidation shape as processor.ts's grace/stale sweeps:
  // one flush after the loop instead of one SCAN per removed session. The
  // flag must survive a mid-loop throw, hence the try/finally.
  let dashboardStatsDirty = false;

  // This runs on the 30s reconciliation tick. A Redis or Postgres outage here
  // must degrade to a logged error, not a rejected promise that surfaces as an
  // unhandledRejection and crashes the process.
  try {
    const pendingKeys = await svc.getAllPendingSessionKeys();
    for (const { serverId, sessionKey } of pendingKeys) {
      const pendingData = await svc.getPendingSession(serverId, sessionKey);
      if (!pendingData) {
        // Hash already expired: this member is a zombie left behind in
        // PENDING_SESSION_IDS. deletePendingSession's del is a no-op here;
        // its srem is what actually clears it.
        await svc.deletePendingSession(serverId, sessionKey);
        zombieCount++;
        continue;
      }
      if (now - pendingData.lastSeenAt > ORPHAN_THRESHOLD_MS) {
        await svc.deletePendingSession(serverId, sessionKey);
        await svc.removeActiveSession(pendingData.id, { skipDashboardInvalidation: true });
        dashboardStatsDirty = true;

        if (pubSubService) {
          await pubSubService.publish('session:stopped', pendingData.id);
        }

        sweptCount++;
      }
    }
  } catch (error) {
    console.error('[SSEProcessor] Error sweeping orphaned pending sessions:', error);
  } finally {
    if (dashboardStatsDirty) {
      try {
        await svc.invalidateDashboardStatsCache();
      } catch (error) {
        console.error(
          '[SSEProcessor] Error invalidating dashboard stats after orphan sweep:',
          error
        );
      }
    }
  }

  if (zombieCount > 0) {
    console.log(`[SSEProcessor] Cleared ${zombieCount} zombie pending-session set member(s)`);
  }

  if (sweptCount > 0) {
    console.log(`[SSEProcessor] Swept ${sweptCount} orphaned pending session(s)`);
  }
}

/**
 * Process any failed session DB writes from the retry queue.
 * Called during reconciliation to recover from transient DB errors.
 */
async function processSessionWriteRetries(): Promise<void> {
  if (!cacheService) return;
  const cache = cacheService;

  // Runs on the reconciliation tick; a Redis/Postgres outage must degrade to a
  // logged error rather than reject up into the unhandled handler.
  let retries;
  try {
    retries = await cache.getSessionWriteRetries();
  } catch (error) {
    console.error('[SSEProcessor] Error loading session write retries:', error);
    return;
  }

  for (const retry of retries) {
    // Isolated per retry: a transient error on one entry must not abandon the
    // rest of the queue for this tick.
    try {
      if (retry.attempts >= SESSION_WRITE_RETRY.MAX_TOTAL_ATTEMPTS) {
        clearDbWriteTracking(retry.sessionId);
        await cache.removeSessionWriteRetry(retry.sessionId);
        console.error(
          `[SSEProcessor] Max retry attempts (${SESSION_WRITE_RETRY.MAX_TOTAL_ATTEMPTS}) ` +
            `reached for session ${retry.sessionId}, abandoning`
        );
        continue;
      }

      const readOpen = (where: SQL) =>
        db
          .select()
          .from(sessions)
          .where(and(where, isNull(sessions.stoppedAt)))
          .limit(1)
          .then((rows) => rows[0]);
      // A retry queued before starts were carried floors at the active bound first, and only
      // a stream older than that falls back to the id alone.
      const session =
        retry.startedAt === undefined
          ? await readSessionRow(
              retry.sessionId,
              Date.now() - ACTIVE_SESSION_CHUNK_BOUND_MS,
              readOpen
            )
          : await readOpen(sessionRowById({ id: retry.sessionId, startedAt: retry.startedAt }));

      if (!session) {
        // Session no longer exists or already stopped
        clearDbWriteTracking(retry.sessionId);
        await cache.removeSessionWriteRetry(retry.sessionId);
        continue;
      }

      const result = await stopSessionAtomic({
        session,
        stoppedAt: new Date(retry.stopData.stoppedAt),
        forceStopped: retry.stopData.forceStopped,
      });

      if (result.wasUpdated || !result.needsRetry) {
        await cache.removeSessionWriteRetry(retry.sessionId);
        console.log(`[SSEProcessor] Retry succeeded for session ${retry.sessionId}`);
      } else {
        await cache.incrementSessionWriteRetry(retry.sessionId);
      }
    } catch (error) {
      console.error(
        `[SSEProcessor] Error processing session write retry for ${retry.sessionId}:`,
        error
      );
    }
  }
}

/**
 * The poller owns down detection for every server in fallback. Only with session
 * sync turned off does a dropped live connection mark the server down, once it has
 * stayed down past the threshold.
 */
function handleFallbackActivated(event: FallbackEvent): void {
  // The open connection showed the server was there until now, whatever its session reads did
  noteCheck(event.serverId, true, new Date());
  if (!isPollerRunning()) armDownTimer(event.serverId, event.serverName);
}

function armDownTimer(serverId: string, serverName: string): void {
  clearServerDownState(serverId);
  console.log(
    `[SSEProcessor] Server ${serverName} has no live connection and nothing polls it, ` +
      `marking it down in ${SERVER_DOWN_THRESHOLD_MS / 1000}s`
  );

  // Repeats until the reconnect so the health key outlives its TTL through a long outage.
  const timer = setInterval(() => {
    void markUnpolledServerDown(serverId, serverName).catch((error: unknown) => {
      console.error(`[SSEProcessor] server.down dispatch failed for ${serverName}:`, error);
    });
  }, SERVER_DOWN_THRESHOLD_MS);
  downTimers.set(serverId, timer);
}

async function markUnpolledServerDown(serverId: string, serverName: string): Promise<void> {
  if (!cacheService) return;
  const live = await isLiveServer(serverId);
  // A reconnect during the read already marked the server up and cleared this timer.
  const stillDown = () => downTimers.has(serverId);
  if (!stillDown()) return;
  if (!live) {
    clearServerDownState(serverId);
    return;
  }
  const at = new Date();
  noteCheck(serverId, false, at);
  const wentDown = await markServerDown(
    cacheService,
    serverId,
    undefined,
    at,
    stillDown,
    (type, eventAt, notice) => dispatchServerHealthById(type, serverId, eventAt, notice)
  );
  if (wentDown) console.log(`[SSEProcessor] Server ${serverName} is DOWN (threshold exceeded)`);
}

/** A restored live connection proves the server is up, whichever path marked it down. */
async function handleFallbackDeactivated(event: FallbackEvent): Promise<void> {
  const { serverId, serverName } = event;

  // Re-sync sessions that may have started, stopped, or changed while SSE was
  // disconnected. JF/Emby have no other catch-up path, so reconcile on reconnect
  // rather than waiting for the next inbound event. Fire-and-forget so it never
  // delays the server up/down notification handling below.
  void Promise.resolve(triggerReconciliationPoll()).catch((error: unknown) =>
    console.error(`[SSEProcessor] Reconciliation on reconnect failed for ${serverName}:`, error)
  );

  clearServerDownState(serverId);
  refreshServerVersion(serverId);
  if (!cacheService) return;

  const at = new Date();
  noteCheck(serverId, true, at);
  await cacheService.resetServerFailCount(serverId);
  const cameBack = await markServerUp(cacheService, serverId, at, (type, eventAt, notice) =>
    dispatchServerHealthById(type, serverId, eventAt, notice)
  );
  if (cameBack) console.log(`[SSEProcessor] Server ${serverName} is back UP (SSE restored)`);
}

/**
 * Result of fetching full session details
 */
interface FetchSessionResult {
  session: ReturnType<typeof mapMediaSession>;
  server: typeof servers.$inferSelect;
}

/**
 * Fetch full session details from Plex server
 * Returns both session and server to avoid redundant DB lookups
 */
async function fetchFullSession(
  serverId: string,
  sessionKey: string
): Promise<FetchSessionResult | null> {
  try {
    // Reconciliation keeps trying a refused token; asking again on every event only repeats the 401.
    if ((await cacheService?.getServerDownReason(serverId)) === 'unauthorized') return null;

    const serverRows = await db.select().from(servers).where(eq(servers.id, serverId)).limit(1);

    const server = serverRows[0];
    if (!server) {
      return null;
    }

    const client = createMediaServerClient({
      type: server.type,
      url: server.url,
      token: server.token,
    });

    const allSessions = await client.getSessions(sessionKey);
    const targetSession = allSessions.find((s) => s.sessionKey === sessionKey);

    if (!targetSession) {
      return null;
    }

    const session = mapMediaSession(targetSession, server.type);
    // Stamp identity like the poller does or SSE session rows insert with null media columns
    if (session.ratingKey) {
      const identityMap = await batchGetLibraryItemIdentity(server.id, [session.ratingKey]);
      session.identity = identityMap.get(session.ratingKey) ?? null;
    } else {
      session.identity = null;
    }

    return { session, server };
  } catch (error) {
    console.error(`[SSEProcessor] Error fetching session ${sessionKey}:`, error);
    return null;
  }
}

/**
 * An external id a same-server merge folded into another account. Only hit
 * when the direct lookup misses, so the common path stays one query.
 */
async function resolveAliasedServerUser(serverId: string, externalId: string) {
  const rows = await db
    .select({
      id: serverUsers.id,
      userId: serverUsers.userId,
      username: serverUsers.username,
      thumbUrl: serverUsers.thumbUrl,
      identityName: personNameColumn(),
      trustScore: serverUsers.trustScore,
      lastActivityAt: serverUsers.lastActivityAt,
      createdAt: serverUsers.createdAt,
    })
    .from(serverUserExternalAliases)
    .innerJoin(serverUsers, eq(serverUserExternalAliases.serverUserId, serverUsers.id))
    .innerJoin(users, eq(serverUsers.userId, users.id))
    .where(
      and(
        eq(serverUserExternalAliases.serverId, serverId),
        eq(serverUserExternalAliases.externalId, externalId)
      )
    )
    .limit(1);
  return rows[0];
}

/**
 * Create a new session from SSE event
 *
 * Redis-First Architecture:
 * 1. New sessions are stored in Redis as "pending" (not yet in DB)
 * 2. Sessions remain pending until 30s confirmation threshold met
 * 3. Once confirmed, session is persisted to DB and rules are evaluated
 * 4. If stopped before confirmation, session is discarded (phantom session)
 *
 * This prevents Plex prefetch events from triggering rule violations.
 *
 * @param serverId Server ID
 * @param processed Processed session data
 * @param existingServer Optional server object to avoid redundant DB lookup (from fetchFullSession)
 * @param liveUuid Optional Live TV UUID extracted from SSE key (for Live TV sessions)
 */
async function createNewSession(
  serverId: string,
  processed: ReturnType<typeof mapMediaSession>,
  existingServer?: typeof servers.$inferSelect,
  liveUuid?: string
): Promise<void> {
  let server = existingServer;
  if (!server) {
    const serverRows = await db.select().from(servers).where(eq(servers.id, serverId)).limit(1);
    server = serverRows[0];
  }

  if (!server) {
    return;
  }

  const serverUserRows = await db
    .select({
      id: serverUsers.id,
      userId: serverUsers.userId,
      username: serverUsers.username,
      thumbUrl: serverUsers.thumbUrl,
      identityName: personNameColumn(),
      trustScore: serverUsers.trustScore,
      lastActivityAt: serverUsers.lastActivityAt,
      createdAt: serverUsers.createdAt,
    })
    .from(serverUsers)
    .innerJoin(users, eq(serverUsers.userId, users.id))
    .where(
      and(eq(serverUsers.serverId, serverId), eq(serverUsers.externalId, processed.externalUserId))
    )
    .limit(1);

  const serverUserFromDb =
    serverUserRows[0] ?? (await resolveAliasedServerUser(serverId, processed.externalUserId));
  if (!serverUserFromDb) {
    console.warn(`[SSEProcessor] Server user not found for ${processed.externalUserId}, skipping`);
    return;
  }

  const identityServerUserIds = await getIdentityServerUserIds(serverUserFromDb.userId);

  const userDetail = {
    id: serverUserFromDb.id,
    userId: serverUserFromDb.userId,
    username: serverUserFromDb.username,
    thumbUrl: serverUserFromDb.thumbUrl,
    identityName: serverUserFromDb.identityName,
    trustScore: serverUserFromDb.trustScore,
    lastActivityAt: serverUserFromDb.lastActivityAt,
    createdAt: serverUserFromDb.createdAt,
    identityServerUserIds,
  };

  // Get GeoIP location (uses Plex API if enabled, falls back to MaxMind)
  const { usePlexGeoip } = await getGeoIPSettings();
  const geo = await resolveSessionGeo(processed.ipAddress, serverId, usePlexGeoip);

  if (!cacheService) {
    console.warn('[SSEProcessor] Cache service not available, skipping session creation');
    return;
  }

  const cache = cacheService;
  const srv = server;

  const now = Date.now();

  // Pre-generate UUID for session - this same ID will be used when persisting to DB
  // This ensures UI stability: no ID change means no component re-mount, no flicker
  const sessionId = randomUUID();

  // Add liveUuid to processed session data if this is a Live TV session
  // liveUuid comes from SSE notification key (/livetv/sessions/{uuid})
  const processedWithLiveUuid = {
    ...processed,
    liveUuid: liveUuid ?? null,
  };

  // Lock closes the check-then-act gap; only the re-checks and the dedup write live inside it.
  const pendingData = await cache.withSessionCreateLock(
    serverId,
    processed.sessionKey,
    async () => {
      const existingPending = await cache.getPendingSession(serverId, processed.sessionKey);
      if (existingPending) {
        console.log(
          `[SSEProcessor] Pending session already exists for ${processed.sessionKey}, skipping create`
        );
        return null;
      }

      // Reject a row whose server user differs from this play. Plex reuses
      // sessionKey counters across PMS restarts, so a stale open row from
      // another user can carry this key; skipping create against it would leave
      // this user untracked. Leave the foreign row for the stale-sweep and
      // create fresh under the correct user.
      const existingActive = await findActiveSession({
        serverId,
        sessionKey: processed.sessionKey,
        ratingKey: processed.ratingKey,
      });
      if (existingActive?.serverUserId === userDetail.id) {
        console.log(
          `[SSEProcessor] Active session already exists for ${processed.sessionKey}, skipping create`
        );
        return null;
      }

      // Create pending session data
      const data: PendingSessionData = {
        id: sessionId,
        confirmation: createInitialConfirmationState(now),
        processed: processedWithLiveUuid,
        server: { id: srv.id, name: srv.name, type: srv.type },
        serverUser: userDetail,
        geo,
        startedAt: now,
        lastSeenAt: now,
        currentState: processedWithLiveUuid.state,
        pausedDurationMs: 0,
        lastPausedAt: processedWithLiveUuid.state === 'paused' ? now : null,
      };

      // Store in Redis only (not DB yet)
      await cache.setPendingSession(serverId, processed.sessionKey, data);

      return data;
    }
  );

  if (!pendingData) {
    return;
  }

  // Build ActiveSession for immediate display in Now Playing dashboard
  // This ensures sessions appear immediately, not after 30s confirmation
  const activeSession = buildPendingActiveSession(pendingData);

  // Add to active sessions cache so Now Playing shows it immediately
  await cache.addActiveSession(activeSession);

  // Broadcast session:started immediately for real-time UI updates
  // Note: Rules are NOT evaluated yet - that happens after confirmation
  if (pubSubService) {
    await pubSubService.publish('session:started', activeSession);
  }

  await dispatchSessionFirstSeen({
    session: activeSession,
    server: { id: srv.id, name: srv.name, type: srv.type },
    serverUser: userDetail,
    at: new Date(pendingData.startedAt),
  });

  console.log(
    `[SSEProcessor] Created pending session for ${processed.mediaTitle} (awaiting 30s confirmation)`
  );
}

/**
 * Handle media change (e.g., auto-play next episode reusing the same sessionKey)
 * Atomically stops old session and creates new one for accurate play history
 */
async function handleMediaChange(
  existingSession: typeof sessions.$inferSelect,
  processed: ReturnType<typeof mapMediaSession>,
  server: typeof servers.$inferSelect
): Promise<void> {
  const serverUser = await loadEvaluationServerUser(existingSession.serverUserId);
  if (!serverUser) {
    console.warn(
      `[SSEProcessor] Server user not found for media change on session ${existingSession.id}`
    );
    return;
  }

  const { usePlexGeoip } = await getGeoIPSettings();
  const geo = await resolveSessionGeo(processed.ipAddress, server.id, usePlexGeoip);

  if (!cacheService) {
    return;
  }

  const activeAutomations = await getActiveAutomations();
  const serverRef = { id: server.id, name: server.name, type: server.type };
  const inputs = await assembleEvaluationInputs({
    rules: activeAutomations,
    server: serverRef,
    serverUser: { ...serverUser, identityServerUserIds: [] },
  });
  const identityServerUserIds = inputs.identityServerUserIds ?? [];

  const result = await handleMediaChangeAtomic({
    existingSession,
    processed,
    server: serverRef,
    serverUser: { ...serverUser, identityServerUserIds },
    geo,
    activeAutomations,
    activeSessions: inputs.activeSessions,
    recentSessions: inputs.recentSessions,
  });

  if (!result) {
    return;
  }

  const { stoppedSession, insertedSession, violationResults, wasTerminatedByRule, qualityChange } =
    result;

  clearDbWriteTracking(stoppedSession.id);
  fastPathWindowStart.delete(stoppedSession.id);

  // Update cache for stopped session
  await cacheService.removeActiveSession(stoppedSession.id);

  if (pubSubService) {
    await pubSubService.publish('session:stopped', stoppedSession.id);

    try {
      await broadcastViolations(violationResults, insertedSession, pubSubService);
    } catch (error) {
      console.error('[SSEProcessor] Error broadcasting violations:', error);
    }
  }

  if (qualityChange) {
    await handleQualityChangeFallout(qualityChange, cacheService, pubSubService);
  }

  if (wasTerminatedByRule) {
    console.log(
      `[SSEProcessor] Media change session ${insertedSession.id} was terminated by rule, skipping cache add`
    );
    return;
  }

  // Build and cache the new session
  const activeSession = buildActiveSession({
    session: insertedSession,
    processed,
    user: serverUser,
    geo,
    server: { id: server.id, name: server.name, type: server.type },
  });

  await cacheService.addActiveSession(activeSession);

  if (pubSubService) {
    await pubSubService.publish('session:started', activeSession);
  }

  // Auto-play-next is a new playback too; it skips the pending phase, so first
  // sight and confirmation announce at the same moment.
  await dispatchSessionFirstSeen({
    session: activeSession,
    server: serverRef,
    serverUser: { ...serverUser, identityServerUserIds },
    at: insertedSession.startedAt,
  });

  console.log(
    `[SSEProcessor] Media change created session ${insertedSession.id} for ${processed.mediaTitle}`
  );
}

/**
 * Update an existing session
 */
async function updateExistingSession(
  existingSession: typeof sessions.$inferSelect,
  processed: ReturnType<typeof mapMediaSession>,
  newState: 'playing' | 'paused'
): Promise<void> {
  const now = new Date();
  const previousState = existingSession.state;

  // Calculate pause accumulation
  const pauseResult = calculatePauseAccumulation(
    previousState,
    newState,
    {
      lastPausedAt: existingSession.lastPausedAt,
      pausedDurationMs: existingSession.pausedDurationMs || 0,
    },
    now
  );

  let watched = existingSession.watched;
  if (!watched && processed.totalDurationMs) {
    const elapsedMs = now.getTime() - existingSession.startedAt.getTime();
    // Account for accumulated pauses and any ongoing pause
    const ongoingPauseMs = pauseResult.lastPausedAt
      ? now.getTime() - pauseResult.lastPausedAt.getTime()
      : 0;
    const currentWatchTimeMs = Math.max(
      0,
      elapsedMs - pauseResult.pausedDurationMs - ongoingPauseMs
    );
    watched = checkWatchCompletion(
      currentWatchTimeMs,
      processed.progressMs,
      processed.totalDurationMs,
      await getWatchedThreshold(processed.mediaType)
    );
  }

  // Check if transcode state changed before updating
  const transcodeStateChanged =
    existingSession.videoDecision !== processed.videoDecision ||
    existingSession.audioDecision !== processed.audioDecision;

  // Build update payload
  const updatePayload: Partial<typeof sessions.$inferInsert> = {
    state: newState,
    quality: processed.quality,
    bitrate: processed.bitrate,
    progressMs: processed.progressMs || null,
    lastSeenAt: now, // Update for stale session detection
    lastPausedAt: pauseResult.lastPausedAt,
    pausedDurationMs: pauseResult.pausedDurationMs,
    watched,
    isTranscode: processed.isTranscode,
    videoDecision: processed.videoDecision,
    audioDecision: processed.audioDecision,
  };

  // Update stream details when valid (skip if API returned incomplete data)
  if (processed.sourceAudioCodec || processed.sourceVideoCodec) {
    Object.assign(updatePayload, pickStreamDetailFields(processed));
  }

  // Update session in database. Guarded by isNull(stoppedAt): a stop racing
  // this write must not resurrect the session into the cache.
  const updateResult = await db
    .update(sessions)
    .set(updatePayload)
    .where(and(sessionRowById(existingSession), isNull(sessions.stoppedAt)))
    .returning({ id: sessions.id });

  if (updateResult.length === 0) {
    console.log(
      `[SSEProcessor] Session ${existingSession.id} already stopped, skipping resurrection`
    );
    return;
  }

  const pauseEdge = previousState !== 'paused' && newState === 'paused';

  if (transcodeStateChanged || pauseEdge) {
    try {
      const activeAutomations = await getActiveAutomations();
      if (activeAutomations.length > 0) {
        const ctx = await loadEvaluationContext(
          existingSession.serverId,
          existingSession.serverUserId,
          activeAutomations
        );

        if (ctx) {
          const { server: serverRef, serverUser: serverUserRef, inputs } = ctx;

          if (transcodeStateChanged) {
            const { violations } = await dispatch(
              {
                type: 'session.transcode_changed',
                at: now,
                server: serverRef,
                serverUser: serverUserRef,
                previous: {
                  videoDecision: existingSession.videoDecision,
                  audioDecision: existingSession.audioDecision,
                },
                next: {
                  videoDecision: processed.videoDecision,
                  audioDecision: processed.audioDecision,
                },
                session: toRuleSession(existingSession, pickLiveSessionFields(processed)),
              },
              inputs
            );
            if (violations.length > 0 && pubSubService) {
              await broadcastViolations(violations, existingSession, pubSubService);
            }
          }

          if (pauseEdge) {
            const { violations } = await dispatch(
              {
                type: 'session.paused',
                at: now,
                server: serverRef,
                serverUser: serverUserRef,
                pauseData: {
                  lastPausedAt: pauseResult.lastPausedAt,
                  pausedDurationMs: pauseResult.pausedDurationMs,
                },
                session: toRuleSession(existingSession, {
                  ...pickLiveSessionFields(processed),
                  lastPausedAt: pauseResult.lastPausedAt,
                  pausedDurationMs: pauseResult.pausedDurationMs,
                }),
              },
              inputs
            );
            if (violations.length > 0 && pubSubService) {
              await broadcastViolations(violations, existingSession, pubSubService);
            }
          }
        }
      }
    } catch (error) {
      console.error(
        `[SSEProcessor] Error re-evaluating rules for session ${existingSession.id}:`,
        error
      );
    }
  }

  if (previousState === 'paused' && newState === 'playing') {
    await dispatch({
      type: 'session.resumed',
      at: now,
      sessionId: existingSession.id,
      serverId: existingSession.serverId,
    });
  }

  if (watched && !existingSession.watched) {
    const violations = await dispatchSessionWatched(
      existingSession,
      pickLiveSessionFields(processed),
      now
    );
    await broadcastViolations(violations, existingSession, pubSubService);
  }

  if (cacheService) {
    let cached = await cacheService.getSessionById(existingSession.id);

    if (!cached) {
      const allActive = await cacheService.getAllActiveSessions();
      cached = allActive.find((s) => s.id === existingSession.id) || null;
    }

    if (cached) {
      cached.state = newState;
      cached.buffering = false;
      cached.quality = processed.quality;
      cached.bitrate = processed.bitrate;
      cached.progressMs = processed.progressMs || null;
      cached.lastPausedAt = pauseResult.lastPausedAt;
      cached.pausedDurationMs = pauseResult.pausedDurationMs;
      cached.watched = watched;
      cached.isTranscode = processed.isTranscode;
      cached.videoDecision = processed.videoDecision;
      cached.audioDecision = processed.audioDecision;

      // Update stream details in cache when valid
      if (processed.sourceAudioCodec || processed.sourceVideoCodec) {
        cached.sourceVideoCodec = processed.sourceVideoCodec ?? null;
        cached.sourceAudioCodec = processed.sourceAudioCodec ?? null;
        cached.sourceAudioChannels = processed.sourceAudioChannels ?? null;
        cached.sourceVideoDetails = processed.sourceVideoDetails ?? null;
        cached.sourceAudioDetails = processed.sourceAudioDetails ?? null;
        cached.streamVideoCodec = processed.streamVideoCodec ?? null;
        cached.streamAudioCodec = processed.streamAudioCodec ?? null;
        cached.streamVideoDetails = processed.streamVideoDetails ?? null;
        cached.streamAudioDetails = processed.streamAudioDetails ?? null;
        cached.transcodeInfo = processed.transcodeInfo ?? null;
        cached.subtitleInfo = processed.subtitleInfo ?? null;
      }

      await cacheService.updateActiveSession(cached);

      if (pubSubService) {
        await pubSubService.publish('session:updated', cached);
      }
    }
  }
}

/**
 * Discard a pending session (phantom session cleanup).
 * Called when media changes before 30s confirmation or when session stops before confirmation.
 * Removes from all caches and broadcasts session:stopped.
 *
 * @param serverId Server ID
 * @param sessionKey Session key
 * @param pendingData Pending session data to discard
 */
async function discardPendingSession(
  serverId: string,
  sessionKey: string,
  pendingData: PendingSessionData
): Promise<void> {
  if (!cacheService) return;
  const cache = cacheService;
  const sessionId = pendingData.id;

  // Take the same lock the confirm path uses and re-read the pending entry.
  // A concurrent confirm can persist this session and delete the pending entry
  // before this lock-free discard runs; without the recheck the discard would
  // evict the freshly confirmed session and leave its DB row open until the
  // stale sweep.
  const outcome = await cache.withSessionCreateLock(serverId, sessionKey, async () => {
    const stillPending = await cache.getPendingSession(serverId, sessionKey);
    if (!stillPending) {
      return 'confirmed-elsewhere' as const;
    }
    await cache.deletePendingSession(serverId, sessionKey);
    await cache.removeActiveSession(sessionId);
    return 'discarded' as const;
  });

  if (outcome === 'discarded') {
    // Broadcast session:stopped so UI removes the phantom.
    if (pubSubService) {
      await pubSubService.publish('session:stopped', sessionId);
    }
    return;
  }

  // A confirm won the race: the pending entry was already persisted ('confirmed
  // -elsewhere') or the confirm still holds the lock (null). Either way the
  // pending entry is not this discard's to remove. Close any persisted row
  // through the normal stop path instead of evicting a live session.
  //
  // Known residual (S2 ghost window): confirmPendingSessionAndPersist does its
  // updateActiveSession/broadcast after releasing the create lock, so a confirm
  // that just released can re-add the session to the cache moments after this
  // stop closes it here. The row stays closed in the DB; the stale cache entry
  // self-heals on the next reconciliation tick or its cache TTL. Left as-is
  // because widening the lock to cover the post-persist cache write would hold
  // it across broadcasts for every confirm.
  const persisted = await findActiveSessionsAll({ serverId, sessionKey });
  for (const row of persisted) {
    await stopSession(row);
  }
}

/**
 * Update a pending session (Redis-only, not yet in DB).
 * If the session meets the 30s confirmation threshold, persist to DB and evaluate rules.
 *
 * @param serverId Server ID
 * @param sessionKey Session key
 * @param pendingData Current pending session data
 * @param newState New playback state
 * @param viewOffset Optional view offset from progress event
 */
async function updatePendingSession(
  serverId: string,
  sessionKey: string,
  pendingData: PendingSessionData,
  newState: 'playing' | 'paused',
  viewOffset?: number
): Promise<void> {
  if (!cacheService) return;

  const now = Date.now();
  const previousState = pendingData.currentState;

  // Calculate pause accumulation
  // Note: Using inline logic instead of calculatePauseAccumulation() because:
  // - Pending sessions use epoch numbers (for JSON serialization)
  // - calculatePauseAccumulation() uses Date objects
  // - Avoiding Date object churn on frequent progress events
  let pausedDurationMs = pendingData.pausedDurationMs;
  let lastPausedAt = pendingData.lastPausedAt;

  if (previousState === 'paused' && newState === 'playing') {
    if (lastPausedAt) {
      pausedDurationMs += now - lastPausedAt;
    }
    lastPausedAt = null;
  } else if (previousState === 'playing' && newState === 'paused') {
    lastPausedAt = now;
  }

  // Update confirmation state with progress if provided
  const currentViewOffset = viewOffset ?? pendingData.confirmation.maxViewOffset;
  const updatedConfirmation = updateConfirmationState(pendingData.confirmation, currentViewOffset);

  // Check if playback is now confirmed
  const isConfirmed = isPlaybackConfirmed(updatedConfirmation, currentViewOffset, newState, now);

  if (isConfirmed) {
    // Session is confirmed - persist to DB and evaluate rules
    await confirmPendingSessionAndPersist(serverId, sessionKey, {
      ...pendingData,
      confirmation: { ...updatedConfirmation, confirmedPlayback: true },
      currentState: newState,
      pausedDurationMs,
      lastPausedAt,
      lastSeenAt: now,
    });
  } else {
    // Still pending - update Redis data
    const updatedData: PendingSessionData = {
      ...pendingData,
      confirmation: updatedConfirmation,
      currentState: newState,
      pausedDurationMs,
      lastPausedAt,
      lastSeenAt: now,
    };
    await cacheService.setPendingSession(serverId, sessionKey, updatedData);

    if (previousState !== newState) {
      const cached = await cacheService.getSessionById(pendingData.id);
      if (cached) {
        cached.state = newState;
        cached.lastPausedAt = lastPausedAt ? new Date(lastPausedAt) : null;
        cached.pausedDurationMs = pausedDurationMs;
        await cacheService.updateActiveSession(cached);

        if (pubSubService) {
          await pubSubService.publish('session:updated', cached);
        }
      }
    }
  }
}

/**
 * Confirm a pending session by persisting to DB with rule evaluation.
 * Called when a session meets the 30s confirmation threshold.
 *
 * Since pending sessions now use pre-generated UUIDs, the session ID is stable
 * throughout the lifecycle - no ID change occurs during confirmation.
 * This eliminates UI flicker and broken session detail pages.
 *
 * @param serverId Server ID
 * @param sessionKey Session key
 * @param pendingData Final pending session data (includes pre-generated UUID)
 * @returns true if a session row now sits active in the DB/cache for this identity
 */
async function confirmPendingSessionAndPersist(
  serverId: string,
  sessionKey: string,
  pendingData: PendingSessionData
): Promise<boolean> {
  if (!cacheService) return false;

  // Capture for closure - avoids non-null assertion in callback
  const cache = cacheService;

  // The session ID is stable - pre-generated when pending session was created
  const sessionId = pendingData.id;

  // Delete only after the row is confirmed to exist (persisted here, or already
  // persisted by a concurrent caller), never before the lock. A contended lock
  // must leave the pending entry in Redis for the next confirming caller instead
  // of losing the session with no DB row written.
  const result = await cache.withSessionCreateLock(serverId, sessionKey, async () => {
    // A stop's phantom-discard runs without this lock, so it can delete the
    // pending entry at any point up to here. Recheck before doing anything
    // else: if it's gone, a discard already won and this confirm must not
    // resurrect the session.
    const stillPending = await cache.getPendingSession(serverId, sessionKey);
    if (!stillPending) {
      console.log(
        `[SSEProcessor] Pending session ${sessionKey} was discarded before confirm reached the lock, skipping`
      );
      return null;
    }

    // Double-check no active session was created while we were confirming.
    // Reject a row whose server user differs from this pending session: Plex
    // reuses sessionKey counters across PMS restarts, so a stale open row from
    // another user can carry this key. Bailing against it would drop this
    // confirmed play; leave the foreign row for the stale-sweep and persist.
    const existingActive = await findActiveSession({
      serverId,
      sessionKey,
      ratingKey: pendingData.processed.ratingKey,
    });
    if (existingActive?.serverUserId === pendingData.serverUser.id) {
      console.log(`[SSEProcessor] Active session created while confirming ${sessionKey}, skipping`);
      await cache.deletePendingSession(serverId, sessionKey);
      return null;
    }

    const activeAutomations = await getActiveAutomations();
    const inputs = await assembleEvaluationInputs({
      rules: activeAutomations,
      server: pendingData.server,
      serverUser: pendingData.serverUser,
    });

    const persisted = await confirmAndPersistSession({
      pendingData,
      activeAutomations,
      activeSessions: inputs.activeSessions,
      recentSessions: inputs.recentSessions,
    });

    await cache.deletePendingSession(serverId, sessionKey);
    return persisted;
  });

  if (!result) {
    return false;
  }

  const { insertedSession, violationResults, qualityChange, wasTerminatedByRule, geo } = result;

  // Handle quality change (rare but possible)
  if (qualityChange) {
    await handleQualityChangeFallout(qualityChange, cache, pubSubService);
  }

  // Broadcast any violations
  if (pubSubService) {
    try {
      await broadcastViolations(violationResults, insertedSession, pubSubService);
    } catch (error) {
      console.error('[SSEProcessor] Error broadcasting violations:', error);
    }
  }

  // If terminated by rule, clean up the session from cache. termination.ts
  // already broadcast session:stopped for the kill, so this path must not
  // publish it a second time.
  if (wasTerminatedByRule) {
    await cache.removeActiveSession(sessionId);

    console.log(
      `[SSEProcessor] Confirmed session ${sessionId} was terminated by rule, removed from cache`
    );
    return false;
  }

  // Build the confirmed active session with full DB data
  // The ID is the same pre-generated UUID used throughout
  const activeSession = buildActiveSession({
    session: insertedSession,
    processed: pendingData.processed,
    user: pendingData.serverUser,
    geo,
    server: pendingData.server,
  });

  // Update cache in place - no ID change means simple update, no atomic swap needed
  // The session ID is stable, so we just replace the session data
  await cacheService.updateActiveSession(activeSession);

  // Broadcast session:updated to inform clients the session is now confirmed
  // No stop+start dance needed since the ID is stable
  if (pubSubService) {
    await pubSubService.publish('session:updated', activeSession);
  }

  console.log(
    `[SSEProcessor] Confirmed and persisted session ${sessionId} for ${pendingData.processed.mediaTitle}`
  );
  return true;
}

/**
 * Stop a session
 */
async function stopSession(
  existingSession: typeof sessions.$inferSelect,
  options: Pick<SessionStopInput, 'forceStopped'> = {}
): Promise<void> {
  const { wasUpdated, needsRetry, retryData } = await stopSessionAtomic({
    session: existingSession,
    stoppedAt: new Date(),
    ...options,
  });

  clearDbWriteTracking(existingSession.id);
  fastPathWindowStart.delete(existingSession.id);

  if (needsRetry && retryData && cacheService) {
    await cacheService.addSessionWriteRetry(
      existingSession.id,
      existingSession.startedAt.getTime(),
      retryData
    );
  }

  if (!wasUpdated) {
    console.log(`[SSEProcessor] Session ${existingSession.id} already stopped, skipping`);
    return;
  }

  if (cacheService) {
    await cacheService.removeActiveSession(existingSession.id);
  }

  if (pubSubService) {
    await pubSubService.publish('session:stopped', existingSession.id);
  }

  console.log(`[SSEProcessor] Stopped session ${existingSession.id}`);
}
