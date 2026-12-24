/**
 * Library Event Sync - coalesces real-time library add/remove events into
 * targeted syncs.
 *
 * Plex SSE and the Jellyfin/Emby plugin SSE can report individual item
 * add/remove events. Rather than syncing on every single event (a large
 * import can fire hundreds in seconds), events are collected per server for
 * a debounce window and a single targeted sync is enqueued once the window
 * closes. Removals with a resolvable item id are additionally tombstoned
 * within a moment, ahead of that sync, so reads stop showing them right away.
 *
 * Failure stance: this is a latency optimization only. If events never
 * arrive, are malformed, or any step here throws, the scheduled sync cadence
 * and the incremental count-mismatch escalation in librarySync.ts still cover
 * everything - nothing here is load-bearing for correctness.
 */

import { librarySyncService } from './librarySync.js';
import { enqueueLibrarySyncForChange } from '../jobs/librarySyncQueue.js';

export interface LibraryChangeEvent {
  serverId: string;
  serverName: string;
  type: 'added' | 'removed';
  itemId: string | null;
}

// Collect events for this long after the first one before enqueuing a sync.
// Does not reset on later events in the same window, so a long-running import
// still gets synced periodically instead of being pushed back indefinitely.
const DEBOUNCE_WINDOW_MS = 30_000;

const pendingWindows = new Map<string, NodeJS.Timeout>();

// Emptying the trash or deleting a show sends one removal event per item, thousands in minutes.
// Removing them together costs the database one pass per batch instead of one per item.
const REMOVAL_BATCH_MS = 2_000;
const MAX_REMOVAL_ATTEMPTS = 3;

interface PendingRemovals {
  serverName: string;
  itemIds: Set<string>;
  timer: NodeJS.Timeout | null;
  /** The batch being removed; the next one waits for it however long it takes */
  running: Promise<void> | null;
  /** Batches that failed in a row */
  failures: number;
}

const pendingRemovals = new Map<string, PendingRemovals>();

// A playing item the library does not hold yet is offered to the sync once per cooldown,
// not once per poll tick: a play sits on the same unknown key for its whole length, and an
// item the targeted sync cannot bring in (a library Tracearr does not sync, a since-query
// that misses it) would otherwise open a sync window every 30 s until the play ends. The
// scheduled sync stays the backstop. The map is bounded; the oldest entry goes first.
export const UNKNOWN_KEY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const UNKNOWN_KEY_MEMORY_LIMIT = 10_000;
const reportedUnknownKeys = new Map<string, number>();

/**
 * A live play whose rating key has no library item on its server: what is playing exists
 * there, so the item is new and the next incremental sync brings it in. The sync tail then
 * stamps the play by its exact rating key. Same debounce and known-item probe as a server
 * event; a key is offered at most once per cooldown.
 */
export function requestSyncForUnknownKeys(
  server: { id: string; name: string },
  ratingKeys: Iterable<string>
): void {
  const now = Date.now();
  for (const ratingKey of ratingKeys) {
    const key = `${server.id}:${ratingKey}`;
    const last = reportedUnknownKeys.get(key);
    if (last !== undefined && now - last < UNKNOWN_KEY_COOLDOWN_MS) continue;
    reportedUnknownKeys.delete(key);
    reportedUnknownKeys.set(key, now);
    while (reportedUnknownKeys.size > UNKNOWN_KEY_MEMORY_LIMIT) {
      const oldest = reportedUnknownKeys.keys().next().value;
      if (oldest === undefined) break;
      reportedUnknownKeys.delete(oldest);
    }
    recordLibraryEvent({
      serverId: server.id,
      serverName: server.name,
      type: 'added',
      itemId: ratingKey,
    });
  }
}

export function recordLibraryEvent(event: LibraryChangeEvent): void {
  if (event.type === 'removed' && event.itemId) {
    queueRemoval(event.serverId, event.serverName, event.itemId);
  }

  // Plex's timeline fires its "added" terminal state (5) for ANY item that
  // finishes metadata processing - refreshes, analysis, and the entire
  // nightly maintenance window included, not just new media (verified
  // against a live server: refreshing an existing movie ends in state 5).
  // An item Tracearr already tracks is a refresh, not an add, and must not
  // open a sync window - otherwise Plex maintenance makes the dashboard
  // show a library sync every 30 seconds for hours. Unknown items and probe
  // failures fall through to the sync (fail-open: a missed skip costs one
  // redundant incremental sync, a missed add would delay ingestion by up to
  // the 12h scheduled cadence).
  if (event.type === 'added' && event.itemId) {
    if (pendingWindows.has(event.serverId)) {
      return; // a window is already open; ride along without probing
    }
    const itemId = event.itemId;
    void librarySyncService
      .hasActiveItemByRatingKey(event.serverId, itemId)
      .then((known) => {
        if (!known) openSyncWindow(event);
      })
      .catch(() => {
        openSyncWindow(event);
      });
    return;
  }

  openSyncWindow(event);
}

function queueRemoval(serverId: string, serverName: string, itemId: string): void {
  let pending = pendingRemovals.get(serverId);
  if (!pending) {
    pending = { serverName, itemIds: new Set(), timer: null, running: null, failures: 0 };
    pendingRemovals.set(serverId, pending);
  }
  pending.itemIds.add(itemId);
  scheduleRemovals(serverId, pending);
}

function scheduleRemovals(serverId: string, pending: PendingRemovals): void {
  if (pending.timer || pending.running) return;
  pending.timer = setTimeout(() => void removeWaiting(serverId, pending), REMOVAL_BATCH_MS);
}

async function removeWaiting(serverId: string, pending: PendingRemovals): Promise<void> {
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  const itemIds = [...pending.itemIds];
  pending.itemIds.clear();
  pending.running = librarySyncService.tombstoneItemsByRatingKey(serverId, itemIds).then(
    () => {
      pending.failures = 0;
    },
    (err: unknown) => {
      pending.failures++;
      const retrying = pending.failures < MAX_REMOVAL_ATTEMPTS;
      if (retrying) for (const itemId of itemIds) pending.itemIds.add(itemId);
      else pending.failures = 0;
      console.warn(
        `[LibraryEvents] Failed to tombstone ${itemIds.length} item(s) for ${pending.serverName}${retrying ? ', trying again' : ''}:`,
        err
      );
    }
  );
  await pending.running;
  pending.running = null;
  if (pending.itemIds.size > 0) scheduleRemovals(serverId, pending);
  else pendingRemovals.delete(serverId);
}

/**
 * Removes what is still waiting right away, for one server or all. The server does not repeat a
 * removal event, so what a closing process dropped would stay in the library until a full scan.
 */
export async function flushPendingRemovals(serverId?: string): Promise<void> {
  const servers = serverId === undefined ? [...pendingRemovals.keys()] : [serverId];
  await Promise.all(
    servers.map(async (id) => {
      const pending = pendingRemovals.get(id);
      if (!pending) return;
      await pending.running;
      if (pending.itemIds.size > 0) await removeWaiting(id, pending);
    })
  );
}

function openSyncWindow(event: LibraryChangeEvent): void {
  if (pendingWindows.has(event.serverId)) {
    return; // a window is already open for this server; this event rides along
  }

  const timer = setTimeout(() => {
    pendingWindows.delete(event.serverId);
    // The window above was the delay
    void enqueueLibrarySyncForChange(event.serverId, 0).catch((err: unknown) => {
      console.warn(
        `[LibraryEvents] Failed to enqueue event-triggered sync for ${event.serverName}:`,
        err
      );
    });
  }, DEBOUNCE_WINDOW_MS);

  pendingWindows.set(event.serverId, timer);
}

/**
 * Clear all pending debounce windows without enqueuing their syncs. Used on
 * shutdown so a closing process doesn't leave dangling timers.
 */
export function clearPendingLibraryEventSync(serverId: string): void {
  const timer = pendingWindows.get(serverId);
  if (timer) {
    clearTimeout(timer);
    pendingWindows.delete(serverId);
  }
}

export function clearPendingLibraryEventSyncs(): void {
  reportedUnknownKeys.clear();
  for (const timer of pendingWindows.values()) {
    clearTimeout(timer);
  }
  pendingWindows.clear();
}
