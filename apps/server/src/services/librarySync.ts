/**
 * Library Sync Service - Fetches library items from media servers and creates snapshots
 *
 * Orchestrates the library synchronization workflow:
 * 1. Fetch items from media server in batches with rate limiting
 * 2. Upsert items to libraryItems table
 * 3. Detect additions and removals (delta detection)
 * 4. Create snapshot with aggregate statistics
 * 5. Report progress via callback for real-time updates
 */

import { eq, and, inArray, notInArray, or, sql, gte, lt, isNull } from 'drizzle-orm';
import { db } from '../db/client.js';
import { latestSnapshotFor } from '../db/librarySnapshots.js';
import {
  servers,
  libraryItems,
  libraryItemVersions,
  librarySnapshots,
  libraries as librariesTable,
} from '../db/schema.js';
import {
  createMediaServerClient,
  type MediaLibrary,
  type MediaLibraryItem,
} from './mediaServer/index.js';
import {
  FullSyncRequiredError,
  INCREMENTAL_CAP_RATIO,
  NOT_NEEDED,
  type LibraryChangeFeed,
  type NotNeeded,
  type SyncCursor,
} from './mediaServer/types.js';
import { resolveMediaBatch, reconcileMediaDuplicates } from './library/mediaResolutionService.js';
import { parentArtFor, posterOf } from './library/posterArt.js';
import {
  MEDIA_ANNOUNCE_CAP,
  MEDIA_BUFFER_CAP,
  collectMediaChanges,
  createAnnounceRun,
  createMediaAnnounce,
  flushMediaAnnounceRun,
  type MediaAnnounce,
  type MediaAnnounceRun,
  type PriorMediaRow,
  type SyncedMediaRow,
} from './library/mediaAnnounce.js';
import {
  backfillSessionIdentityBatch,
  fullScanFloors,
  hasConfirmedAbsentTrackedRows,
  hasStampableSessionsBefore,
  IDENTITY_PASSES_VERSION,
  markGoneKeyFloorsHandled,
  unhandledGoneKeyFloors,
} from '../jobs/sessionIdentityBackfill.js';
import { maybeEnqueueMaintenanceJob } from '../jobs/maintenanceQueue.js';
import {
  AUTO_LINK_WINDOW_MS,
  listLinkingServers,
  MAX_AUTO_LINK_ATTEMPTS,
} from '../jobs/importedHistoryLinking.js';
import { getSessionsCompressionHorizon, refreshAggregates } from '../db/timescale.js';
import type { LibrarySyncProgress, ServerType } from '@tracearr/shared';
import {
  REDIS_KEYS,
  RESOLUTION_TIERS,
  LEGACY_VERSION_SENTINEL,
  assertNever,
} from '@tracearr/shared';
import {
  bucketMembershipColumns,
  perResolutionBucket,
  readResolutionCounts,
  resolutionRankSql,
} from '../utils/resolutionBuckets.js';
import { getHeavyOpsStatus } from '../jobs/heavyOpsLock.js';
import { sanitizeText, scrubStringFields } from '../utils/sanitizeText.js';
import {
  getImportedHistoryLinkState,
  getSetting,
  getSettings,
  setImportedHistoryLinkState,
  setSetting,
} from './settings.js';
import type { Redis } from 'ioredis';

// Constants for batching and rate limiting.
// Page size is not a Tracearr memory concern (the full-scan accumulators are
// page-size independent); it bounds how large a response the MEDIA server
// must build per request, so the env override is the escape hatch for a
// server that struggles building large containers.
const BATCH_SIZE = Math.min(1000, Math.max(50, Number(process.env.LIBRARY_SYNC_PAGE_SIZE) || 200));
const BATCH_DELAY_MS = 150;
const BATCH_DELAY_MS_INCREMENTAL = 50;
const SYNC_SAFETY_MARGIN_MS = 5 * 60 * 1000; // 5 minutes
export const SYNC_STATE_TTL = 30 * 24 * 60 * 60; // 30 days in seconds

/**
 * Force a full scan when the last one is older than this (safety net for all
 * server types). Time-based, not sync-count-based: event syncs used to advance
 * a per-library cycle counter, so an import burst firing event syncs every 30s
 * dragged the "every 7th sync" full scan down to minutes and re-paged whole
 * libraries from the media server. 84h matches the old floor cadence
 * (7 cycles x 12h cron).
 */
const FULL_SCAN_MAX_AGE_MS = 84 * 60 * 60 * 1000;

/**
 * Cooldown for the count-mismatch drift checks (overcount pre-check and
 * undercount escalation). Each costs a COUNT over library_items; during a 30s
 * event-sync burst that's pure overhead, and drift caught 15 minutes later is
 * caught just as well. lastSyncedAt is stored minus SYNC_SAFETY_MARGIN_MS, so
 * the effective gap between checks is about 10 minutes.
 */
const COUNT_CHECK_MIN_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Floor between full snapshot rebuilds per library. The rebuild is a GROUP BY
 * over the library's items feeding a daily-grain snapshot row - once per burst
 * window is plenty. A skipped rebuild arms a trailing timer so the final state
 * of a burst still lands without waiting for the next scheduled sync.
 */
const SNAPSHOT_REBUILD_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** Cooldown for reconcileMediaDuplicates (five aggregate scans over media). */
const RECONCILE_MIN_INTERVAL_MS = 10 * 60 * 1000;

/** Max gap between an event tombstone and a new copy's first sighting to link them. */
const REPLACEMENT_LINK_WINDOW_MS = 10 * 60 * 1000;

/** More links than this in one pass is a library rebuild, not upgrades - link nothing. */
const REPLACEMENT_LINK_MAX_PER_PASS = 50;

/**
 * Agregarr's "coming soon" stand-ins: a trailer saved as the movie, or as S00E00 of the
 * show, and deleted once the real file lands. The edition names are the three its own
 * cleanup still recognizes. Migration 0125 removed the rows stored before this existed.
 */
const COMING_SOON_PLACEHOLDER =
  /\{edition-(?:Trailer|Placeholder|Coming Soon)\}\.mp4$|(?:^|[\\/])Season 00[\\/]S00E00\.Trailer\.mp4$/;

function isComingSoonPlaceholder(item: MediaLibraryItem): boolean {
  return item.filePath != null && COMING_SOON_PLACEHOLDER.test(item.filePath);
}

/**
 * Incremental sync only returns items whose server updatedAt moved, so two
 * kinds of drift never surface on their own: a same-cycle remove+add (our
 * active row count grows past the server's true total), and a wrong
 * tombstone from a spurious removal event (our active row count falls below
 * it). These two constants set how far our local count can drift from the
 * server's before that's treated as evidence of a missed change and
 * escalated to a full scan (which does real delta detection). Overcount is
 * checked before the incremental sync runs; undercount is checked after,
 * since ordinary library growth also leaves the local count behind the
 * server's until the sync catches it up. Whichever tolerance is larger wins.
 */
const COUNT_MISMATCH_MIN_TOLERANCE = 3;
const COUNT_MISMATCH_RATIO = 0.01;

// Undercount escalation compares the drift against an accepted structural shortfall, not zero - see computeAcceptedShortfall.
/** Music-type library sections: their server totalCount spans a different item universe than we store, so the undercount check is skipped for them. */
const MUSIC_LIBRARY_TYPES = new Set(['music', 'artist']);

/** Sections whose items are their own leaves - Plex serves /allLeaves from the same listing as /all, so a leaf fetch returns every item twice. Plex says 'movie', JF/Emby say 'movies'. */
const FLAT_LIBRARY_TYPES = new Set(['movie', 'movies']);

/**
 * Bump a server type's version when its listing query changes shape. A library
 * stamped with an older version gets one forced full scan, so items the old
 * query left out come back without anyone running a manual sync. Every server
 * type is at 4 since music libraries store album rows.
 */
function libraryScanVersionFor(_serverType: ServerType): number {
  return 4;
}

// Auto-handoff throttles for the compressed-history identity backfill. Only
// an upserted library item can create identity work for the sessions under its
// rating key, so the probe asks only about the keys upserted since it last
// answered, per server. It runs at most once a day; a probe that finds work
// but cannot queue the job (the queue is busy) spends nothing and keeps its
// keys for the next sync. The enqueue floor caps the retry loop when a walk
// keeps failing on a bad chunk - one auto walk per floor interval, while the
// manual button stays unthrottled - and the failure count stops auto walks
// altogether after MAX_AUTO_IDENTITY_ATTEMPTS in a row. Module-level state:
// a restart drops the pending keys and allows one extra probe.
const AUTO_BACKFILL_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AUTO_BACKFILL_ENQUEUE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_AUTO_IDENTITY_ATTEMPTS = 5;
let lastAutoBackfillProbeAt = 0;
let lastAutoBackfillEnqueueAt = 0;
const pendingProbeKeys = new Map<string, Set<string>>();

export function _resetAutoBackfillThrottleForTests(): void {
  lastAutoBackfillProbeAt = 0;
  lastAutoBackfillEnqueueAt = 0;
  pendingProbeKeys.clear();
}

/** True when some server's pending keys still have identity work below the horizon. */
async function pendingKeysHaveIdentityWork(horizon: Date): Promise<boolean> {
  for (const [serverId, keys] of pendingProbeKeys) {
    if (await hasStampableSessionsBefore(horizon, serverId, [...keys])) return true;
  }
  return false;
}

/**
 * Stamp identity onto sessions that predate their library item, at the tail of a library
 * sync. One bounded batch over the uncompressed region, the plays rollup refreshed for the
 * stamped days, and compressed history handed to the maintenance walk under the throttles
 * above. Never runs while an import or maintenance
 * job holds the heavy-ops lock: its walk may be updating the same session rows, and two
 * unordered UPDATE ... FROM joins over them can deadlock. A failure here is logged, never
 * thrown, so the caller's own follow-up work still runs.
 */
export async function stampPendingSessionIdentity(libraryChanged: boolean): Promise<void> {
  if (await getHeavyOpsStatus()) return;
  try {
    // An upgrade that added a pass owes compressed history one walk, library change or not.
    const passesPending = (await getSetting('identityPassesVersion')) < IDENTITY_PASSES_VERSION;
    // A full scan that completed since the last tail can confirm rating keys gone, and the
    // tracked plays on them resolve by title from here with no manual step. Each server's
    // floor is handled once, so a row that cannot resolve costs one attempt per scan cycle.
    const floors = await fullScanFloors();
    const unhandledFloors = await unhandledGoneKeyFloors(floors);
    const goneKeyRows = await hasConfirmedAbsentTrackedRows(unhandledFloors);
    if (unhandledFloors.size > 0 && !goneKeyRows) await markGoneKeyFloorsHandled(unhandledFloors);
    if (!libraryChanged && !passesPending && !goneKeyRows) return;
    const horizon = await getSessionsCompressionHorizon();
    const options = {
      resolveImports: passesPending || goneKeyRows,
      absentKeyFloors: unhandledFloors,
    };
    let repaired = await backfillSessionIdentityBatch(
      10000,
      horizon ? { start: horizon } : undefined,
      undefined,
      options
    );
    let updated = repaired.updated;
    let oldest = repaired.oldest;
    // With nothing compressed there is no walk to finish the job, so a full batch is followed
    // from its cursor until one comes back short; the version below is stamped only then.
    while (!horizon && repaired.examined >= 10000) {
      repaired = await backfillSessionIdentityBatch(10000, undefined, repaired.cursor, options);
      updated += repaired.updated;
      if (repaired.oldest && (!oldest || repaired.oldest < oldest)) oldest = repaired.oldest;
    }
    if (updated > 0 && oldest) {
      await refreshAggregates({ startTime: oldest, endTime: new Date() });
    }
    // Gone-key rows the inline batch could not reach are the walk's; the walk marks the
    // floors it read when it completes, so a throttled or failed hand-off keeps them open.
    const goneKeyWalkOwed =
      goneKeyRows && !!horizon && (await hasConfirmedAbsentTrackedRows(unhandledFloors, horizon));
    // Compressed history can't be stamped here (one sync-tail transaction
    // must not decompress old chunks) - hand it to the maintenance walk
    // instead of relying on someone finding the button. maybeEnqueue
    // dedupes: the queue is single-flight, so a pending job already covers
    // this. See the interval constants for the throttles.
    const now = Date.now();
    if (!horizon) {
      pendingProbeKeys.clear();
      if (passesPending) await setSetting('identityPassesVersion', IDENTITY_PASSES_VERSION);
    } else if (
      (passesPending || goneKeyWalkOwed) &&
      now - lastAutoBackfillEnqueueAt >= AUTO_BACKFILL_ENQUEUE_INTERVAL_MS &&
      (await getSetting('identityBackfillAutoAttempts')) < MAX_AUTO_IDENTITY_ATTEMPTS
    ) {
      if (
        await maybeEnqueueMaintenanceJob('backfill_session_identity', 'system', {
          trigger: 'auto',
        })
      ) {
        lastAutoBackfillEnqueueAt = now;
      }
    } else if (
      pendingProbeKeys.size > 0 &&
      now - lastAutoBackfillEnqueueAt >= AUTO_BACKFILL_ENQUEUE_INTERVAL_MS &&
      now - lastAutoBackfillProbeAt >= AUTO_BACKFILL_PROBE_INTERVAL_MS &&
      (await getSetting('identityBackfillAutoAttempts')) < MAX_AUTO_IDENTITY_ATTEMPTS
    ) {
      if (!(await pendingKeysHaveIdentityWork(horizon))) {
        lastAutoBackfillProbeAt = now;
        pendingProbeKeys.clear();
      } else if (
        await maybeEnqueueMaintenanceJob('backfill_session_identity', 'system', {
          trigger: 'auto',
        })
      ) {
        lastAutoBackfillProbeAt = now;
        lastAutoBackfillEnqueueAt = now;
        pendingProbeKeys.clear();
      }
    }
    if (goneKeyRows && !goneKeyWalkOwed && repaired.examined < 10000) {
      await markGoneKeyFloorsHandled(unhandledFloors);
    }
  } catch (err) {
    console.error('[LibrarySync] Session identity backfill failed, continuing sync:', err);
  }
}

// The imported history link hand-off keeps its own throttle state on the same
// intervals, so enqueueing it never holds back the identity backfill above.
let lastLinkProbeAt = 0;
let lastLinkEnqueueAt = 0;

export function _resetImportedHistoryLinkThrottleForTests(): void {
  lastLinkProbeAt = 0;
  lastLinkEnqueueAt = 0;
}

/**
 * Hand imported Plex history linking to the maintenance queue after a Plex
 * library sync, until the job reports done, runs out of automatic attempts, or
 * 14 days pass since linking was last re-armed.
 * While any Plex server has a library sync pending the job would skip it, so
 * the hand-off waits for a later sync without spending its throttle, as it
 * does when the maintenance queue refuses the job.
 */
export async function maybeEnqueueImportedHistoryLink(
  addedItems: boolean,
  hasPendingLibrarySync: (serverId: string) => Promise<boolean>
): Promise<void> {
  const link = await getImportedHistoryLinkState();
  if (link.state === 'done') {
    return;
  }

  const linkingServers = await listLinkingServers();
  const tautulli = await getSettings(['tautulliUrl', 'tautulliApiKey']);
  if (!tautulli.tautulliUrl || !tautulli.tautulliApiKey) {
    if (linkingServers.every((server) => link.providerPassDoneServers.includes(server.id))) {
      await setImportedHistoryLinkState(link.generation, {
        ...link,
        state: 'done',
        autoAttempts: 0,
      });
      return;
    }
  }

  if (
    link.autoAttempts >= MAX_AUTO_LINK_ATTEMPTS ||
    Date.now() - Date.parse(link.armedAt) > AUTO_LINK_WINDOW_MS
  ) {
    return;
  }

  const now = Date.now();
  const allowed =
    now - lastLinkEnqueueAt >= AUTO_BACKFILL_ENQUEUE_INTERVAL_MS &&
    (addedItems || now - lastLinkProbeAt >= AUTO_BACKFILL_PROBE_INTERVAL_MS);
  if (!allowed) return;
  for (const server of linkingServers) {
    if (await hasPendingLibrarySync(server.id)) return;
  }
  const enqueued = await maybeEnqueueMaintenanceJob('link_imported_history', 'system', {
    trigger: 'auto',
  });
  if (!enqueued) return;
  lastLinkProbeAt = now;
  lastLinkEnqueueAt = now;
}

// Reconcile throttle: same module-level pattern as the backfill probe above.
// pending remembers a skipped run so the next sync tail (even a no-change
// scheduled one) picks it up once the cooldown has passed - duplicates only
// arise from processed items, so a skip is never silently dropped.
let lastReconcileAt = 0;
let reconcilePending = false;

export function _resetReconcileThrottleForTests(): void {
  lastReconcileAt = 0;
  reconcilePending = false;
}

let redisClient: Redis | null = null;

/**
 * Initialize the library sync service with a Redis client.
 * Required to enable incremental sync state persistence.
 */
export function initLibrarySyncRedis(redis: Redis): void {
  redisClient = redis;
}

/** Precomputed stats writeSnapshot upserts as today's snapshot row */
interface SnapshotStats {
  itemCount: number;
  totalSize: number;
  movieCount: number;
  episodeCount: number;
  seasonCount: number;
  showCount: number;
  musicCount: number;
  count8k: number;
  count4k: number;
  count1440p: number;
  count1080p: number;
  count720p: number;
  count480p: number;
  countSd: number;
  hevcCount: number;
  h264Count: number;
  av1Count: number;
  countHighQuality: number;
  versionCount: number;
}

/**
 * Result of syncing a single library
 */
export interface SyncResult {
  serverId: string;
  libraryId: string;
  libraryName: string;
  itemsProcessed: number;
  itemsAdded: number;
  itemsRemoved: number;
  itemsSkipped: number; // items dropped because the upstream parser produced an empty ratingKey
  snapshotId: string | null; // null when snapshot skipped due to incomplete sync
}

/**
 * Lets a sync job skip the libraries an earlier attempt finished. Libraries are the
 * only abort points: a force-close mid-library leaves the lock to expire and stalled
 * detection resumes from the last completed library.
 */
export interface SyncResume {
  completedLibraryIds: ReadonlySet<string>;
  onLibraryComplete: (libraryId: string) => Promise<void>;
  signal?: AbortSignal;
}

export class SyncInterruptedError extends Error {}

/**
 * Some libraries failed after the rest of the run finished. Carries the results so the
 * caller can still wrap up what did sync; a retry skips the libraries that completed.
 */
export class LibrariesFailedError extends Error {
  constructor(
    readonly results: SyncResult[],
    failures: { libraryName: string; error: unknown }[]
  ) {
    const detail = failures
      .map(({ libraryName, error }) =>
        error instanceof Error ? `${libraryName} (${error.message})` : libraryName
      )
      .join(', ');
    super(`Library sync failed for ${detail}`, { cause: failures[0]?.error });
    this.name = 'LibrariesFailedError';
  }
}

/**
 * Progress callback for real-time updates
 */
export type OnProgressCallback = (progress: LibrarySyncProgress) => void;

/**
 * Rate limit between pages. The page's own fetch and write count toward the
 * pause, so a server slower than the pause is not made to wait twice.
 */
function paceAfter(pageStartedAt: number, pauseMs: number): Promise<void> {
  const remainingMs = pauseMs - (Date.now() - pageStartedAt);
  return remainingMs > 0
    ? new Promise((resolve) => setTimeout(resolve, remainingMs))
    : Promise.resolve();
}

/**
 * Library Sync Service
 *
 * Handles fetching library items from media servers, persisting to database,
 * creating snapshots with quality statistics, and detecting delta changes.
 */
/** Everything one library's sync needs; the ids alone were a twelve-argument call. */
interface LibrarySyncArgs {
  serverId: string;
  serverName: string;
  serverType: ServerType;
  libraryId: string;
  libraryName: string;
  libraryType: string;
  client: ReturnType<typeof createMediaServerClient>;
  onProgress: OnProgressCallback | undefined;
  totalLibraries: number;
  processedLibraries: number;
  startedAt: string;
  triggeredBy: 'manual' | 'scheduled';
  mediaRun: MediaAnnounceRun;
}

export class LibrarySyncService {
  // Snapshot-rebuild throttle, per library. In-process is enough: the Redis
  // leader lease means one instance runs syncs, and a restart just allows one
  // extra rebuild. A skipped rebuild arms a trailing timer so the last events
  // of a burst still land in the snapshot without waiting for the next
  // scheduled sync.
  private lastSnapshotRebuildAt = new Map<string, number>();
  private pendingSnapshotRebuilds = new Map<string, NodeJS.Timeout>();

  /**
   * Rebuild the library snapshot unless one was rebuilt within
   * SNAPSHOT_REBUILD_MIN_INTERVAL_MS. Returns null when throttled (a trailing
   * rebuild is armed) or when a heavy op owns the tables.
   */
  private async maybeRebuildSnapshot(
    serverId: string,
    libraryId: string
  ): Promise<{ id: string } | null> {
    const key = `${serverId}:${libraryId}`;
    const now = Date.now();
    const last = this.lastSnapshotRebuildAt.get(key) ?? 0;
    if (now - last < SNAPSHOT_REBUILD_MIN_INTERVAL_MS) {
      this.armTrailingSnapshotRebuild(
        key,
        serverId,
        libraryId,
        last + SNAPSHOT_REBUILD_MIN_INTERVAL_MS - now
      );
      return null;
    }
    const heavyOps = await getHeavyOpsStatus();
    if (heavyOps) return null;
    this.markSnapshotRebuilt(key, now);
    return this.rebuildSnapshotFromDb(serverId, libraryId);
  }

  private markSnapshotRebuilt(key: string, at: number): void {
    this.lastSnapshotRebuildAt.set(key, at);
    const pending = this.pendingSnapshotRebuilds.get(key);
    if (pending) {
      clearTimeout(pending);
      this.pendingSnapshotRebuilds.delete(key);
    }
  }

  private armTrailingSnapshotRebuild(
    key: string,
    serverId: string,
    libraryId: string,
    delayMs: number
  ): void {
    if (this.pendingSnapshotRebuilds.has(key)) return;
    const timer = setTimeout(() => {
      this.pendingSnapshotRebuilds.delete(key);
      void (async () => {
        try {
          const heavyOps = await getHeavyOpsStatus();
          if (heavyOps) return;
          this.lastSnapshotRebuildAt.set(key, Date.now());
          await this.rebuildSnapshotFromDb(serverId, libraryId);
        } catch (err) {
          console.warn(`[LibrarySync] Trailing snapshot rebuild failed for ${libraryId}:`, err);
        }
      })();
    }, delayMs);
    timer.unref();
    this.pendingSnapshotRebuilds.set(key, timer);
  }

  /**
   * Sync all libraries for a server
   *
   * @param serverId - The server ID to sync
   * @param onProgress - Optional callback for progress updates
   * @param triggeredBy - Whether sync was triggered manually or by scheduler
   * @param resume - Libraries already done by an earlier attempt, and the abort signal
   * @returns Array of SyncResult for each library synced in this call
   */
  async syncServer(
    serverId: string,
    onProgress?: OnProgressCallback,
    triggeredBy: 'manual' | 'scheduled' = 'scheduled',
    resume?: SyncResume
  ): Promise<SyncResult[]> {
    const results: SyncResult[] = [];

    // Get server configuration
    const server = await this.getServer(serverId);
    if (!server) {
      throw new Error(`Server not found: ${serverId}`);
    }

    const startedAt = new Date().toISOString();
    // One budget for the whole run: five libraries rebuilt at once is not five floods.
    const mediaRun = createAnnounceRun({ id: server.id, name: server.name, type: server.type });

    // Create media server client
    const client = createMediaServerClient({
      type: server.type,
      url: server.url,
      token: server.token,
      id: server.id,
      name: server.name,
    });

    // Preflight with the client's 10s bound: an unreachable server fails
    // here immediately with one clear message instead of grinding every
    // library and page through fetch timeouts. Sync state (cycle counter,
    // watermark) is untouched, so the next reachable sync picks up exactly
    // where it left off. The poller owns health-state transitions and
    // up/down notifications; this only guards the sync itself.
    if (!(await client.testConnection())) {
      throw new Error(`${server.name} is unreachable - skipping library sync`);
    }

    // Fetch all libraries and filter out unsupported types (e.g., photo libraries)
    const UNSUPPORTED_LIBRARY_TYPES = new Set(['photo', 'boxsets', 'playlists']);
    const allLibraries = await client.getLibraries();
    const libraries = allLibraries.filter((lib) => {
      if (UNSUPPORTED_LIBRARY_TYPES.has(lib.type.toLowerCase())) {
        console.log(
          `[LibrarySync] Skipping unsupported library type "${lib.type}": ${lib.name} (${lib.id})`
        );
        return false;
      }
      return true;
    });
    const totalLibraries = libraries.length;

    // Report initial progress
    if (onProgress) {
      onProgress({
        serverId,
        serverName: server.name,
        status: 'running',
        totalLibraries,
        processedLibraries: 0,
        totalItems: 0,
        processedItems: 0,
        message: `Starting sync of ${totalLibraries} libraries...`,
        startedAt,
      });
    }

    // One library failing must not hold back the rest: a server that times out listing
    // one library would otherwise keep every other library from ever syncing.
    const failures: { libraryName: string; error: unknown }[] = [];
    for (const [i, library] of libraries.entries()) {
      if (resume?.signal?.aborted) throw new SyncInterruptedError();
      if (resume?.completedLibraryIds.has(library.id)) continue;

      let result: SyncResult;
      try {
        result = await this.syncLibrary({
          serverId,
          serverName: server.name,
          serverType: server.type,
          libraryId: library.id,
          libraryName: library.name,
          libraryType: library.type,
          client,
          onProgress,
          totalLibraries,
          processedLibraries: i,
          startedAt,
          triggeredBy,
          mediaRun,
        });
      } catch (error) {
        console.error(
          `[LibrarySync] ${library.name} failed, continuing with the other libraries:`,
          error
        );
        failures.push({ libraryName: library.name, error });
        continue;
      }

      results.push(result);
      await resume?.onLibraryComplete(library.id);
    }

    // Every library is in, so a season can now absorb the episodes that arrived with it.
    await flushMediaAnnounceRun(mediaRun);

    if (mediaRun.budget.suppressed > 0) {
      console.log(
        `[LibrarySync] Announced ${MEDIA_ANNOUNCE_CAP} media changes for ${server.name}, ` +
          `suppressed at least ${mediaRun.budget.suppressed} more`
      );
    }

    // Clean up items and snapshots for libraries that no longer exist on the server.
    // Skip when server reports 0 libraries (e.g., during restart) to avoid deleting all data.
    if (libraries.length > 0) {
      const currentLibraryIds = new Set(libraries.map((lib) => lib.id));
      const cleanup = await this.cleanupOrphanedLibraries(serverId, currentLibraryIds);
      if (cleanup.removedLibraryIds.length > 0) {
        console.log(
          `[LibrarySync] Cleaned up ${cleanup.removedLibraryIds.length} orphaned libraries ` +
            `for ${server.name}: ${cleanup.removedLibraryIds.join(', ')}`
        );
        // Synthetic result so the queue's itemsRemoved > 0 cache-invalidation check sees this hard delete.
        results.push({
          serverId,
          libraryId: 'orphan-cleanup',
          libraryName: 'Orphaned libraries cleanup',
          itemsProcessed: 0,
          itemsAdded: 0,
          itemsRemoved: cleanup.removedItemCount,
          itemsSkipped: 0,
          snapshotId: null,
        });
      }
    }

    try {
      await this.syncLibraryNames(serverId, libraries);
    } catch (err) {
      console.warn('[LibrarySync] Library name sync failed, continuing sync:', err);
    }

    if (libraries.length > 0) {
      try {
        const linked = await this.linkEventReplacements(serverId, new Date(startedAt));
        if (linked > 0) {
          console.log(`[LibrarySync] Linked ${linked} replaced copies for ${server.name}`);
        }
      } catch (err) {
        console.warn('[LibrarySync] Replacement linking failed, continuing sync:', err);
      }
    }

    // Report completion
    if (onProgress) {
      const totalItems = results.reduce((sum, r) => sum + r.itemsProcessed, 0);
      const totalAdded = results.reduce((sum, r) => sum + r.itemsAdded, 0);
      const totalRemoved = results.reduce((sum, r) => sum + r.itemsRemoved, 0);
      const totalSkipped = results.reduce((sum, r) => sum + r.itemsSkipped, 0);

      const skippedSuffix =
        totalSkipped > 0 ? `, ${totalSkipped} skipped (missing rating_key)` : '';

      onProgress({
        serverId,
        serverName: server.name,
        status: 'complete',
        totalLibraries,
        processedLibraries: totalLibraries,
        totalItems,
        processedItems: totalItems,
        message: `Sync complete: ${totalItems} items, ${totalAdded} added, ${totalRemoved} removed${skippedSuffix}`,
        startedAt,
        completedAt: new Date().toISOString(),
      });
    }

    // Newly synced library items may match sessions that predate identity stamping.
    // Single bounded batch over the uncompressed region only - stamping compressed
    // history decompresses chunk segments and belongs to the maintenance backfill
    // job, not the tail of every sync (an unwindowed batch here is what OOM-crash-
    // looped postgres in the field).
    await stampPendingSessionIdentity(results.some((r) => r.itemsProcessed > 0));

    // Duplicate media rows can only appear when items were actually processed
    // (resolution runs per upserted batch, including updates), so idle syncs
    // skip the five aggregate scans entirely. Bursts are cooled down to one
    // run per RECONCILE_MIN_INTERVAL_MS; a skip sets pending so the next sync
    // tail after the cooldown runs it even if that sync itself changed nothing.
    if (results.some((r) => r.itemsProcessed > 0)) {
      reconcilePending = true;
    }
    if (reconcilePending && Date.now() - lastReconcileAt >= RECONCILE_MIN_INTERVAL_MS) {
      lastReconcileAt = Date.now();
      reconcilePending = false;
      const merges = await reconcileMediaDuplicates();
      if (merges > 0) {
        console.log(`[LibrarySync] Reconciled ${merges} duplicate media rows`);
      }
    }

    if (failures.length > 0) throw new LibrariesFailedError(results, failures);
    return results;
  }

  /**
   * Sync a single library
   *
   * Recomputes latest_added_at once per library, even on failure, never per batch.
   */
  private async syncLibrary(args: LibrarySyncArgs): Promise<SyncResult> {
    const touchedMediaIds = new Set<string>();
    let result: SyncResult;
    try {
      result = await this.runLibrarySync(args, touchedMediaIds);
    } catch (err) {
      await this.recomputeLatestAddedAt([...touchedMediaIds]).catch(() => undefined);
      throw err;
    }
    await this.recomputeLatestAddedAt([...touchedMediaIds]);
    return result;
  }

  private async runLibrarySync(
    args: LibrarySyncArgs,
    touchedMediaIds: Set<string>
  ): Promise<SyncResult> {
    const {
      serverId,
      serverName,
      serverType,
      libraryId,
      libraryName,
      libraryType,
      client,
      onProgress,
      totalLibraries,
      processedLibraries,
      startedAt,
      triggeredBy,
      mediaRun,
    } = args;
    // Music skips the undercount check only - overcount stays on since it's structurally safe there.
    const isMusicLibrary = MUSIC_LIBRARY_TYPES.has(libraryType.toLowerCase());

    // Fetch total count first
    const { totalCount } = await client.getLibraryItems(libraryId, {
      offset: 0,
      limit: 1,
      libraryType,
    });

    // Load sync state from Redis
    const syncState = await this.getSyncState(serverId, libraryId);
    const cursor = await this.storedSyncCursor(
      serverType,
      serverId,
      libraryId,
      syncState.lastSyncedAt
    );

    // Decided once per library, before any page is upserted: a paged first sync
    // must not start announcing on page two.
    const announce = await createMediaAnnounce({
      run: mediaRun,
      libraryName,
      isFirstSync: () => this.isFirstLibrarySync(serverId, libraryId),
    });

    // Overcount-only pre-sync check (see COUNT_MISMATCH_* doc comment above).
    // Cooled down: a null countTolerance also disables the undercount checks
    // downstream for this run, so during an event-sync burst the drift checks
    // run at most once per COUNT_CHECK_MIN_INTERVAL_MS instead of per sync.
    let overcountMismatch = false;
    let localActiveCount: number | null = null;
    let countTolerance: number | null = null;
    const countCheckDue =
      syncState.lastSyncedAt === null ||
      Date.now() - syncState.lastSyncedAt.getTime() >= COUNT_CHECK_MIN_INTERVAL_MS;
    if (triggeredBy !== 'manual' && syncState.lastSyncedAt !== null && countCheckDue) {
      localActiveCount = await this.getActiveItemCount(serverId, libraryId);
      countTolerance = Math.max(
        COUNT_MISMATCH_MIN_TOLERANCE,
        Math.ceil(totalCount * COUNT_MISMATCH_RATIO)
      );
      overcountMismatch = localActiveCount - totalCount > countTolerance;
    }

    // Decision tree: incremental only when we have prior state, count hasn't dropped, and not manual
    const fullScanDue =
      syncState.lastFullScanAt !== null &&
      Date.now() - syncState.lastFullScanAt.getTime() >= FULL_SCAN_MAX_AGE_MS;
    const scanQueryChanged = syncState.scanVersion !== libraryScanVersionFor(serverType);
    // Rows this scan inserts are ones the old listing query skipped. They take the
    // server's added date so the newsletter and media.added do not report them as new.
    const firstSeenFromAdded = scanQueryChanged && syncState.lastSyncedAt !== null;
    const forceFullScan =
      triggeredBy === 'manual' || fullScanDue || overcountMismatch || scanQueryChanged;

    const isIncremental =
      cursor !== null &&
      syncState.lastItemCount !== null &&
      totalCount >= syncState.lastItemCount &&
      !forceFullScan;

    if (isIncremental) {
      console.log(
        `[LibrarySync] Incremental sync for ${libraryName}: last synced ${syncState.lastSyncedAt!.toISOString()}, ` +
          `count ${syncState.lastItemCount} → ${totalCount}`
      );
    } else {
      const fullScanAgeHours = syncState.lastFullScanAt
        ? Math.round((Date.now() - syncState.lastFullScanAt.getTime()) / (60 * 60 * 1000))
        : null;
      const reason = !cursor
        ? 'first sync'
        : totalCount < (syncState.lastItemCount ?? 0)
          ? 'items removed'
          : overcountMismatch
            ? `local active count exceeds server total (local ${localActiveCount} vs server ${totalCount})`
            : forceFullScan && triggeredBy === 'manual'
              ? 'manual trigger'
              : scanQueryChanged
                ? 'listing query changed since the last full scan'
                : forceFullScan
                  ? `periodic full scan (last full scan ${fullScanAgeHours}h ago)`
                  : 'unknown';
      console.log(`[LibrarySync] Full sync for ${libraryName}: ${reason}`);
    }

    // Report starting library
    if (onProgress) {
      onProgress({
        serverId,
        serverName,
        status: 'running',
        currentLibrary: libraryId,
        currentLibraryName: libraryName,
        totalLibraries,
        processedLibraries,
        totalItems: totalCount,
        processedItems: 0,
        message: `Syncing library: ${libraryName} (${totalCount} items)...`,
        startedAt,
      });
    }

    // =========================================================================
    // INCREMENTAL PATH
    // =========================================================================
    if (isIncremental) {
      try {
        const {
          items: newItems,
          totalCount: incrementalCount,
          feed,
        } = await client.getLibraryItemsSince(libraryId, cursor, { libraryType });
        const nextRevision = feed === NOT_NEEDED ? undefined : feed.revision;

        // Check for new episodes/tracks independently — new episodes can arrive
        // for shows that were added months ago (no new Series in the result).
        let newLeaves: MediaLibraryItem[] = [];
        if (!FLAT_LIBRARY_TYPES.has(libraryType.toLowerCase())) {
          try {
            const leaves = await client.getLibraryLeavesSince(libraryId, cursor);
            if (leaves !== NOT_NEEDED) newLeaves = leaves.items;
          } catch (leafErr) {
            console.warn(
              `[LibrarySync] Incremental leaf fetch failed for ${libraryName}, skipping leaves:`,
              leafErr
            );
          }
        }

        let newContainers: MediaLibraryItem[] = [];
        const sectionType = libraryType.toLowerCase();
        const fetchContainersSince =
          sectionType === 'show'
            ? client.getLibrarySeasonsSince.bind(client)
            : sectionType === 'artist'
              ? client.getLibraryAlbumsSince.bind(client)
              : undefined;
        if (fetchContainersSince) {
          try {
            const containers = await fetchContainersSince(libraryId, cursor);
            if (containers !== NOT_NEEDED) newContainers = containers.items;
          } catch (containerErr) {
            console.warn(
              `[LibrarySync] Incremental season/album fetch failed for ${libraryName}, skipping them:`,
              containerErr
            );
          }
        }

        if (
          incrementalCount === 0 &&
          newLeaves.length === 0 &&
          newContainers.length === 0 &&
          (feed === NOT_NEEDED || feed.deletedIds.length === 0) &&
          totalCount === syncState.lastItemCount
        ) {
          if (
            !isMusicLibrary &&
            countTolerance !== null &&
            (await this.hasUndercountMismatch(
              serverId,
              libraryId,
              totalCount,
              countTolerance,
              syncState.acceptedShortfall
            ))
          ) {
            console.log(
              `[LibrarySync] ${libraryName}: no changes reported but local active count is still below server total, escalating to full scan`
            );
            throw new Error('UNDERCOUNT_MISMATCH');
          }
          console.log(`[LibrarySync] ${libraryName}: no changes since last sync, skipping`);
          const snapshot = await this.copyLastSnapshot(serverId, libraryId);
          await this.saveSyncState(
            serverId,
            libraryId,
            serverType,
            totalCount,
            { at: syncState.lastFullScanAt ?? new Date() },
            undefined,
            nextRevision
          );
          return {
            serverId,
            libraryId,
            libraryName,
            itemsProcessed: 0,
            itemsAdded: 0,
            itemsRemoved: 0,
            itemsSkipped: 0,
            snapshotId: snapshot?.id ?? null,
          };
        }

        // Cap check: if too many items were returned, fall through to full scan
        // which also handles orphan detection. Changed entries count as the server counts
        // them, so a tofa show that comes with its episodes counts once.
        const incrementalCap = Math.floor(totalCount * INCREMENTAL_CAP_RATIO);
        const totalIncrementalItems = incrementalCount + newLeaves.length + newContainers.length;

        if (incrementalCap > 0 && totalIncrementalItems > incrementalCap) {
          console.log(
            `[LibrarySync] Incremental returned ${totalIncrementalItems} items (cap: ${incrementalCap}), falling back to full scan`
          );
          throw new Error('CAP_EXCEEDED');
        }

        const allItems = [...newItems, ...newContainers, ...newLeaves];
        const { skippedEmpty: totalSkippedEmpty, placeholderParents } =
          await this.upsertIncremental(serverId, libraryId, allItems, touchedMediaIds, announce);

        await this.dropPlaceholderContainers(
          serverId,
          libraryId,
          placeholderParents,
          touchedMediaIds,
          announce
        );

        const goneKeys =
          feed === NOT_NEEDED ? [] : await this.keysGoneSince(serverId, libraryId, feed, allItems);
        await this.markItemsRemoved(serverId, libraryId, goneKeys, touchedMediaIds);
        const itemsRemoved =
          goneKeys.length +
          (feed === NOT_NEEDED
            ? await this.retireReplacedCopies(
                client,
                serverId,
                { id: libraryId, name: libraryName, type: libraryType },
                allItems.map((item) => item.ratingKey),
                touchedMediaIds
              )
            : 0);

        // Post-sync undercount check, so ordinary growth isn't mistaken for a wrong tombstone.
        if (
          !isMusicLibrary &&
          countTolerance !== null &&
          (await this.hasUndercountMismatch(
            serverId,
            libraryId,
            totalCount,
            countTolerance,
            syncState.acceptedShortfall
          ))
        ) {
          console.log(
            `[LibrarySync] ${libraryName}: local active count still below server total after incremental sync, escalating to full scan`
          );
          throw new Error('UNDERCOUNT_MISMATCH');
        }

        // Snapshot rebuild is local DB work — don't let failures trigger a full
        // scan. Throttled during event bursts; null just means the trailing
        // timer (or the next eligible sync) owns the rebuild.
        let snapshot: { id: string } | null = null;
        try {
          snapshot = await this.maybeRebuildSnapshot(serverId, libraryId);
        } catch (snapshotError) {
          console.warn(
            `[LibrarySync] Failed to rebuild snapshot for ${libraryName} (items were upserted OK):`,
            snapshotError
          );
        }

        await this.saveSyncState(
          serverId,
          libraryId,
          serverType,
          totalCount,
          { at: syncState.lastFullScanAt ?? new Date() },
          undefined,
          nextRevision
        );

        return {
          serverId,
          libraryId,
          libraryName,
          itemsProcessed: allItems.length,
          itemsAdded: allItems.length,
          itemsRemoved,
          itemsSkipped: totalSkippedEmpty,
          snapshotId: snapshot?.id ?? null,
        };
      } catch (error) {
        const isCap = error instanceof Error && error.message === 'CAP_EXCEEDED';
        const isUndercount = error instanceof Error && error.message === 'UNDERCOUNT_MISMATCH';
        const isFullSyncRequired = error instanceof FullSyncRequiredError;
        const msg = isCap
          ? `Incremental sync exceeded cap for ${libraryName}, using full scan`
          : isUndercount
            ? `Local active count for ${libraryName} still below server total, using full scan`
            : isFullSyncRequired
              ? `${error.message}, using full scan for ${libraryName}`
              : `Incremental fetch failed for ${libraryName}, falling back to full scan`;
        if (isCap || isUndercount || isFullSyncRequired) {
          console.warn(`[LibrarySync] ${msg}`);
        } else {
          console.warn(`[LibrarySync] ${msg}`, error);
        }
        // Fall through to full scan path below
      }
    }

    // =========================================================================
    // FULL SCAN PATH (original code, unchanged)
    // =========================================================================

    // Get previous item keys for delta detection
    const previousKeys = await this.getPreviousItemKeys(serverId, libraryId);
    const currentKeys = new Set<string>();
    // Per-type tallies (deduped by rating key) are all the scan retains -
    // the snapshot aggregates in SQL from the rows already upserted, so item
    // objects must not accumulate for the whole scan (hundreds of MB on
    // large libraries, held for minutes)
    const typeCounts: Record<string, number> = { show: 0, episode: 0, artist: 0, track: 0 };
    const noteItem = (item: MediaLibraryItem) => {
      if (item.ratingKey && !currentKeys.has(item.ratingKey) && item.mediaType in typeCounts) {
        typeCounts[item.mediaType] = (typeCounts[item.mediaType] ?? 0) + 1;
      }
      currentKeys.add(item.ratingKey);
    };
    let totalSkippedEmpty = 0;
    const placeholderParents = new Set<string>();

    // The completed-scan marker carries this time: an item added while the scan runs may
    // be listed or not, so only a play older than the scan's start is known to be absent.
    const fullScanStartedAt = new Date();
    const scanRevision = await client.getLibraryRevision();

    // Fetch items in batches with pagination
    let offset = 0;
    let processedItems = 0;

    while (offset < totalCount) {
      const pageStartedAt = Date.now();
      const { items, rawCount } = await client.getLibraryItems(libraryId, {
        offset,
        limit: BATCH_SIZE,
        libraryType,
      });

      // A page that's all extras parses to zero items even though the server page
      // was full, so the empty check must use rawCount, not the filtered items
      if ((rawCount ?? items.length) === 0) break;

      // Track current keys for delta detection
      for (const item of items) {
        noteItem(item);
      }

      // Upsert batch to database
      const itemsRes = await this.upsertItems(
        serverId,
        libraryId,
        items,
        touchedMediaIds,
        announce,
        firstSeenFromAdded
      );
      totalSkippedEmpty += itemsRes.skippedEmpty;
      for (const key of itemsRes.placeholderParents) placeholderParents.add(key);

      processedItems += items.length;
      offset += BATCH_SIZE;

      // Report progress
      if (onProgress) {
        onProgress({
          serverId,
          serverName,
          status: 'running',
          currentLibrary: libraryId,
          currentLibraryName: libraryName,
          totalLibraries,
          processedLibraries,
          totalItems: totalCount,
          processedItems,
          message: `${libraryName}: ${processedItems}/${totalCount} items processed...`,
          startedAt,
        });
      }

      if (offset < totalCount) {
        await paceAfter(pageStartedAt, BATCH_DELAY_MS);
      }
    }

    // Pages one of the follow-up listings below into the scan. A label turns on
    // progress reporting for it.
    const syncListing = async (
      fetchPage: (page: {
        offset: number;
        limit: number;
      }) => Promise<
        { items: MediaLibraryItem[]; totalCount: number; rawCount?: number } | NotNeeded
      >,
      label?: string
    ): Promise<void> => {
      if (label && onProgress) {
        onProgress({
          serverId,
          serverName,
          status: 'running',
          currentLibrary: libraryId,
          currentLibraryName: libraryName,
          totalLibraries,
          processedLibraries,
          totalItems: totalCount,
          processedItems,
          message: `${libraryName}: Fetching ${label}...`,
          startedAt,
        });
      }

      const probe = await fetchPage({ offset: 0, limit: 1 });
      if (probe === NOT_NEEDED) return;
      const listingCount = probe.totalCount;

      let listingOffset = 0;
      let listingProcessed = 0;

      while (listingOffset < listingCount) {
        const pageStartedAt = Date.now();
        const page = await fetchPage({
          offset: listingOffset,
          limit: BATCH_SIZE,
        });
        if (page === NOT_NEEDED || (page.rawCount ?? page.items.length) === 0) break;
        const pageItems = page.items;

        for (const item of pageItems) {
          noteItem(item);
        }

        const pageRes = await this.upsertItems(
          serverId,
          libraryId,
          pageItems,
          touchedMediaIds,
          announce,
          firstSeenFromAdded
        );
        totalSkippedEmpty += pageRes.skippedEmpty;
        for (const key of pageRes.placeholderParents) placeholderParents.add(key);

        listingProcessed += pageItems.length;
        listingOffset += BATCH_SIZE;

        if (label && onProgress) {
          onProgress({
            serverId,
            serverName,
            status: 'running',
            currentLibrary: libraryId,
            currentLibraryName: libraryName,
            totalLibraries,
            processedLibraries,
            totalItems: totalCount + listingCount,
            processedItems: processedItems + listingProcessed,
            message: `${libraryName}: ${listingProcessed}/${listingCount} ${label} processed...`,
            startedAt,
          });
        }

        if (listingOffset < listingCount) {
          await paceAfter(pageStartedAt, BATCH_DELAY_MS);
        }
      }

      processedItems += listingProcessed;
    };

    // For TV libraries (contains shows), also fetch all episodes and seasons
    const hasShows = (typeCounts.show ?? 0) > 0;
    if (hasShows) {
      await syncListing((page) => client.getLibraryLeaves(libraryId, page), 'episodes');
      await syncListing((page) => client.getLibrarySeasons(libraryId, page));
    }

    // For music libraries (contains artists), also fetch all albums and tracks
    const hasArtists = (typeCounts.artist ?? 0) > 0;
    if (hasArtists) {
      await syncListing((page) => client.getLibraryAlbums(libraryId, page));
      await syncListing((page) => client.getLibraryLeaves(libraryId, page), 'tracks');
    }

    await this.dropPlaceholderContainers(
      serverId,
      libraryId,
      placeholderParents,
      touchedMediaIds,
      announce
    );

    // Calculate delta
    const addedKeys = [...currentKeys].filter((k) => !previousKeys.has(k));
    const removedKeys = await this.confirmRemovals(
      client,
      { id: libraryId, name: libraryName, type: libraryType },
      [...previousKeys].filter((k) => !currentKeys.has(k))
    );

    // Mark removed items (delete from database)
    if (removedKeys.length > 0) {
      await this.markItemsRemoved(serverId, libraryId, removedKeys, touchedMediaIds);
    }

    // Validate sync completeness before creating snapshot
    // TV libraries with shows should have episodes, Music libraries with artists should have tracks
    const showCount = typeCounts.show ?? 0;
    const episodeCount = typeCounts.episode ?? 0;
    const artistCount = typeCounts.artist ?? 0;
    const trackCount = typeCounts.track ?? 0;

    if (showCount > 0 && episodeCount === 0) {
      console.warn(
        `[LibrarySync] Skipping snapshot for ${libraryName}: has ${showCount} shows but no episodes (likely incomplete sync). Not saving sync state — next cycle will retry.`
      );
      return {
        serverId,
        libraryId,
        libraryName,
        itemsProcessed: processedItems,
        itemsAdded: addedKeys.length,
        itemsRemoved: removedKeys.length,
        itemsSkipped: totalSkippedEmpty,
        snapshotId: null,
      };
    }

    if (artistCount > 0 && trackCount === 0) {
      console.warn(
        `[LibrarySync] Skipping snapshot for ${libraryName}: has ${artistCount} artists but no tracks (likely incomplete sync). Not saving sync state — next cycle will retry.`
      );
      return {
        serverId,
        libraryId,
        libraryName,
        itemsProcessed: processedItems,
        itemsAdded: addedKeys.length,
        itemsRemoved: removedKeys.length,
        itemsSkipped: totalSkippedEmpty,
        snapshotId: null,
      };
    }

    // Skip snapshot creation if a heavy operation is running (prevents deadlocks)
    // The heavy op (e.g., backfill) will create accurate snapshots when it completes
    const heavyOps = await getHeavyOpsStatus();
    if (heavyOps) {
      console.log(
        `[LibrarySync] Skipping snapshot creation - ${heavyOps.jobType} job is running: ${heavyOps.description}`
      );
      const acceptedShortfall = await this.computeAcceptedShortfall(
        serverId,
        libraryId,
        totalCount,
        isMusicLibrary,
        triggeredBy,
        syncState.acceptedShortfall
      );
      await this.saveSyncState(
        serverId,
        libraryId,
        serverType,
        totalCount,
        { at: new Date(), startedAt: fullScanStartedAt },
        acceptedShortfall,
        scanRevision === NOT_NEEDED ? undefined : scanRevision
      );
      return {
        serverId,
        libraryId,
        libraryName,
        itemsProcessed: processedItems,
        itemsAdded: addedKeys.length,
        itemsRemoved: removedKeys.length,
        itemsSkipped: totalSkippedEmpty,
        snapshotId: null,
      };
    }

    // Snapshot aggregation is local DB work over rows already upserted - a
    // failure must not fail the scan (matches the incremental path's guard).
    // Unthrottled: full scans are rare and their snapshot must land, but stamp
    // the throttle so burst events right after don't rebuild again immediately.
    let snapshot: { id: string } | null = null;
    try {
      snapshot = await this.rebuildSnapshotFromDb(serverId, libraryId);
      this.markSnapshotRebuilt(`${serverId}:${libraryId}`, Date.now());
    } catch (err) {
      console.error('[LibrarySync] Snapshot rebuild failed, continuing sync:', err);
    }

    const acceptedShortfall = await this.computeAcceptedShortfall(
      serverId,
      libraryId,
      totalCount,
      isMusicLibrary,
      triggeredBy,
      syncState.acceptedShortfall
    );
    await this.saveSyncState(
      serverId,
      libraryId,
      serverType,
      totalCount,
      { at: new Date(), startedAt: fullScanStartedAt },
      acceptedShortfall,
      scanRevision === NOT_NEEDED ? undefined : scanRevision
    );

    return {
      serverId,
      libraryId,
      libraryName,
      itemsProcessed: processedItems,
      itemsAdded: addedKeys.length,
      itemsRemoved: removedKeys.length,
      itemsSkipped: totalSkippedEmpty,
      snapshotId: snapshot?.id ?? null,
    };
  }

  /** Upserts an incremental sync's items a page at a time, paced for the media server. */
  private async upsertIncremental(
    serverId: string,
    libraryId: string,
    items: MediaLibraryItem[],
    touchedMediaIds: Set<string>,
    announce: MediaAnnounce | null
  ): Promise<{ skippedEmpty: number; placeholderParents: Set<string> }> {
    let skippedEmpty = 0;
    const placeholderParents = new Set<string>();
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const pageStartedAt = Date.now();
      const batchRes = await this.upsertItems(
        serverId,
        libraryId,
        items.slice(i, i + BATCH_SIZE),
        touchedMediaIds,
        announce
      );
      skippedEmpty += batchRes.skippedEmpty;
      for (const key of batchRes.placeholderParents) placeholderParents.add(key);

      if (i + BATCH_SIZE < items.length) {
        await paceAfter(pageStartedAt, BATCH_DELAY_MS_INCREMENTAL);
      }
    }
    return { skippedEmpty, placeholderParents };
  }

  /**
   * The rows a change feed leaves behind: a deleted item with its seasons and episodes, and the
   * children a wholly listed item no longer has.
   */
  private async keysGoneSince(
    serverId: string,
    libraryId: string,
    feed: LibraryChangeFeed,
    listed: MediaLibraryItem[]
  ): Promise<string[]> {
    const parents = [...feed.deletedIds, ...feed.wholeIds];
    if (parents.length === 0) return [];
    const rows = await db
      .select({ ratingKey: libraryItems.ratingKey })
      .from(libraryItems)
      .where(
        and(
          eq(libraryItems.serverId, serverId),
          eq(libraryItems.libraryId, libraryId),
          isNull(libraryItems.removedAt),
          or(
            inArray(libraryItems.ratingKey, feed.deletedIds),
            inArray(libraryItems.parentRatingKey, parents),
            inArray(libraryItems.grandparentRatingKey, parents)
          )
        )
      );
    const kept = new Set(listed.map((item) => item.ratingKey));
    return rows.map((row) => row.ratingKey).filter((key) => !kept.has(key));
  }

  /**
   * Where an incremental sync of the library picks up. Plex, Jellyfin and Emby list what changed
   * after the last sync's time; tofa lists its changes after the revision the last sync read.
   */
  private async storedSyncCursor(
    serverType: ServerType,
    serverId: string,
    libraryId: string,
    lastSyncedAt: Date | null
  ): Promise<SyncCursor | null> {
    if (lastSyncedAt === null) return null;
    switch (serverType) {
      case 'plex':
      case 'jellyfin':
      case 'emby':
      case 'silo':
        return { kind: 'date', since: lastSyncedAt };
      case 'tofa': {
        const revision = await redisClient?.get(
          REDIS_KEYS.LIBRARY_SYNC_REVISION(serverId, libraryId)
        );
        return revision ? { kind: 'revision', since: Number(revision) } : null;
      }
      default:
        return assertNever(serverType);
    }
  }

  /**
   * Load incremental sync state for a library from Redis.
   */
  private async getSyncState(
    serverId: string,
    libraryId: string
  ): Promise<{
    lastSyncedAt: Date | null;
    lastItemCount: number | null;
    lastFullScanAt: Date | null;
    acceptedShortfall: number;
    scanVersion: number | null;
  }> {
    if (!redisClient)
      return {
        lastSyncedAt: null,
        lastItemCount: null,
        lastFullScanAt: null,
        acceptedShortfall: 0,
        scanVersion: null,
      };

    const [lastStr, countStr, fullScanStr, shortfallStr, scanVersionStr] = await Promise.all([
      redisClient.get(REDIS_KEYS.LIBRARY_SYNC_LAST(serverId, libraryId)),
      redisClient.get(REDIS_KEYS.LIBRARY_SYNC_COUNT(serverId, libraryId)),
      redisClient.get(REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_AT(serverId, libraryId)),
      redisClient.get(REDIS_KEYS.LIBRARY_SYNC_SHORTFALL(serverId, libraryId)),
      redisClient.get(REDIS_KEYS.LIBRARY_SYNC_SCAN_VERSION(serverId, libraryId)),
    ]);

    return {
      lastSyncedAt: lastStr ? new Date(lastStr) : null,
      lastItemCount: countStr ? parseInt(countStr, 10) : null,
      lastFullScanAt: fullScanStr ? new Date(fullScanStr) : null,
      acceptedShortfall: shortfallStr ? parseInt(shortfallStr, 10) : 0,
      scanVersion: scanVersionStr ? parseInt(scanVersionStr, 10) : null,
    };
  }

  /**
   * Persist incremental sync state for a library to Redis.
   * Stores the current time minus a safety margin so items added during sync
   * are not missed on the next incremental run.
   * lastFullScanAt is passed through on incremental saves (seeded to now when
   * absent, e.g. right after an upgrade from the cycle-counter scheme) and set
   * to now by the full-scan paths.
   * A completed full scan (startedAt set) also records the marker the identity backfill trusts,
   * stamped with the time the scan started listing.
   * acceptedShortfall is omitted unless a full scan just recomputed it, leaving the prior baseline in place.
   * revision is tofa's, where its next incremental sync picks up.
   */
  private async saveSyncState(
    serverId: string,
    libraryId: string,
    serverType: ServerType,
    itemCount: number,
    fullScan: { at: Date; startedAt?: Date },
    acceptedShortfall?: number,
    revision?: number
  ): Promise<void> {
    if (!redisClient) return;

    const safeTimestamp = new Date(Date.now() - SYNC_SAFETY_MARGIN_MS).toISOString();

    const writes = [
      redisClient.set(
        REDIS_KEYS.LIBRARY_SYNC_LAST(serverId, libraryId),
        safeTimestamp,
        'EX',
        SYNC_STATE_TTL
      ),
      redisClient.set(
        REDIS_KEYS.LIBRARY_SYNC_COUNT(serverId, libraryId),
        String(itemCount),
        'EX',
        SYNC_STATE_TTL
      ),
      redisClient.set(
        REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_AT(serverId, libraryId),
        fullScan.at.toISOString(),
        'EX',
        SYNC_STATE_TTL
      ),
      redisClient.set(
        REDIS_KEYS.LIBRARY_SYNC_SCAN_VERSION(serverId, libraryId),
        String(libraryScanVersionFor(serverType)),
        'EX',
        SYNC_STATE_TTL
      ),
    ];
    if (fullScan.startedAt) {
      writes.push(
        redisClient.set(
          REDIS_KEYS.LIBRARY_SYNC_FULL_SCAN_DONE(serverId, libraryId),
          fullScan.startedAt.toISOString(),
          'EX',
          SYNC_STATE_TTL
        )
      );
    }
    if (acceptedShortfall !== undefined) {
      writes.push(
        redisClient.set(
          REDIS_KEYS.LIBRARY_SYNC_SHORTFALL(serverId, libraryId),
          String(acceptedShortfall),
          'EX',
          SYNC_STATE_TTL
        )
      );
    }
    if (revision !== undefined) {
      writes.push(
        redisClient.set(
          REDIS_KEYS.LIBRARY_SYNC_REVISION(serverId, libraryId),
          String(revision),
          'EX',
          SYNC_STATE_TTL
        )
      );
    }
    await Promise.all(writes);
  }

  /** Post-full-scan gap versus server total is now authoritative - record it as the new accepted shortfall baseline. */
  private async computeAcceptedShortfall(
    serverId: string,
    libraryId: string,
    totalCount: number,
    isMusicLibrary: boolean,
    triggeredBy: 'manual' | 'scheduled',
    previousShortfall: number
  ): Promise<number | undefined> {
    // Manual and music syncs never read this baseline, so skip the extra query.
    if (isMusicLibrary || triggeredBy === 'manual') return undefined;
    // Best-effort: a failure here must not fail a sync that already succeeded.
    try {
      const postScanActiveCount = await this.getActiveItemCount(serverId, libraryId);
      const newShortfall = Math.max(0, totalCount - postScanActiveCount);
      const driftTolerance = Math.max(
        COUNT_MISMATCH_MIN_TOLERANCE,
        Math.ceil(totalCount * COUNT_MISMATCH_RATIO)
      );
      if (Math.abs(newShortfall - previousShortfall) > driftTolerance) {
        console.warn(
          `[LibrarySync] Accepted shortfall baseline for library ${libraryId} drifted from ${previousShortfall} to ${newShortfall} (tolerance ${driftTolerance})`
        );
      }
      return newShortfall;
    } catch (err) {
      console.warn(
        `[LibrarySync] Failed to compute accepted shortfall for library ${libraryId}, leaving previous baseline in place:`,
        err
      );
      return undefined;
    }
  }

  /**
   * Whether this library has no rows at all. Durable on purpose: the Redis sync
   * state would make a flushed cache re-announce a whole library.
   */
  private async isFirstLibrarySync(serverId: string, libraryId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: libraryItems.id })
      .from(libraryItems)
      .where(and(eq(libraryItems.serverId, serverId), eq(libraryItems.libraryId, libraryId)))
      .limit(1);
    return row === undefined;
  }

  /** The quality signature these rating keys held before the upsert, on the unique index. */
  private async readPriorQuality(
    serverId: string,
    ratingKeys: string[]
  ): Promise<Map<string, PriorMediaRow>> {
    const rows = await db
      .select({
        ratingKey: libraryItems.ratingKey,
        resolution: libraryItems.videoResolution,
        dynamicRange: libraryItems.videoDynamicRange,
        videoCodec: libraryItems.videoCodec,
        audioCodec: libraryItems.audioCodec,
        audioChannels: libraryItems.audioChannels,
        fileSize: libraryItems.fileSize,
      })
      .from(libraryItems)
      .where(and(eq(libraryItems.serverId, serverId), inArray(libraryItems.ratingKey, ratingKeys)));

    return new Map(
      rows.map((row) => [
        row.ratingKey,
        {
          quality: {
            resolution: row.resolution,
            dynamicRange: row.dynamicRange,
            videoCodec: row.videoCodec,
            audioCodec: row.audioCodec,
            audioChannels: row.audioChannels,
            fileSize: row.fileSize,
          },
        },
      ])
    );
  }

  /**
   * Upsert items to libraryItems table
   *
   * Uses Drizzle's onConflictDoUpdate for atomic bulk upserts.
   * Conflict target: serverId + ratingKey
   * Wrapped in transaction for atomicity - partial failures will rollback.
   */
  async upsertItems(
    serverId: string,
    libraryId: string,
    items: MediaLibraryItem[],
    touchedMediaIds?: Set<string>,
    announce?: MediaAnnounce | null,
    firstSeenFromAdded = false
  ): Promise<{ skippedEmpty: number; collapsedDuplicates: number; placeholderParents: string[] }> {
    let skippedEmpty = 0;
    let placeholders = 0;
    const placeholderParents = new Set<string>();
    const deduped = new Map<string, MediaLibraryItem>();
    for (const item of items) {
      if (!item.ratingKey) {
        skippedEmpty++;
        continue;
      }
      if (isComingSoonPlaceholder(item)) {
        placeholders++;
        if (item.parentRatingKey) placeholderParents.add(item.parentRatingKey);
        if (item.grandparentRatingKey) placeholderParents.add(item.grandparentRatingKey);
        continue;
      }
      deduped.set(item.ratingKey, item);
    }
    const uniqueItems = Array.from(deduped.values());
    const collapsedDuplicates = items.length - skippedEmpty - placeholders - uniqueItems.length;
    const skipped = {
      skippedEmpty,
      collapsedDuplicates,
      placeholderParents: [...placeholderParents],
    };

    if (skippedEmpty > 0) {
      console.warn(
        `[LibrarySync] Dropped ${skippedEmpty} item(s) with empty rating_key ` +
          `for server ${serverId} library ${libraryId}`
      );
    }
    if (collapsedDuplicates > 0) {
      console.warn(
        `[LibrarySync] Collapsed ${collapsedDuplicates} duplicate rating_key(s) ` +
          `for server ${serverId} library ${libraryId} (${items.length} → ${uniqueItems.length})`
      );
    }

    if (uniqueItems.length === 0) return skipped;

    const mediaIdByRatingKey = await resolveMediaBatch(
      uniqueItems.map((item) => ({
        mediaType: item.mediaType,
        imdbId: item.imdbId ?? null,
        tmdbId: item.tmdbId ?? null,
        tvdbId: item.tvdbId ?? null,
        musicBrainzId: item.musicBrainzId ?? null,
        title: item.title,
        year: item.year ?? null,
        serverId,
        ratingKey: item.ratingKey,
        grandparentRatingKey: item.grandparentRatingKey ?? null,
        parentRatingKey: item.parentRatingKey ?? null,
        grandparentTitle: item.grandparentTitle ?? null,
        parentTitle: item.parentTitle ?? null,
        seasonNumber: item.parentIndex ?? null,
        episodeNumber: item.itemIndex ?? null,
      }))
    );

    const parentArt = await parentArtFor(serverId, uniqueItems);

    // Past the cap the run announces nothing more, so it stops reading and diffing too;
    // the suppressed count then reports the batch that hit the cap, not every later one.
    // The cap is spent at flush, so what gates the prior-quality read here is buffer room.
    const announcing =
      announce && announce.run.collected.length < MEDIA_BUFFER_CAP ? announce : null;
    // Read before the upsert overwrites it; without a listener the diff costs nothing.
    const prior = announcing
      ? await this.readPriorQuality(
          serverId,
          uniqueItems.map((item) => item.ratingKey)
        )
      : null;

    const truncatedGenreKeys = uniqueItems
      .filter((item) => item.genresTruncated)
      .map((item) => item.ratingKey);

    // Bulk upsert with transaction for atomicity
    const firstSeen = new Date();
    let changed: SyncedMediaRow[] = [];
    await db.transaction(async (tx) => {
      const upsert = tx
        .insert(libraryItems)
        .values(
          uniqueItems.map((item) => {
            // Defensive: ensure addedAt is a valid Date before passing to Drizzle.
            // An Invalid Date object (from malformed API data) would crash toISOString()
            let createdAt = item.addedAt;
            if (!(createdAt instanceof Date) || isNaN(createdAt.getTime())) {
              console.warn(
                `[LibrarySync] Invalid addedAt for item "${item.title}" (${item.ratingKey}), using current time`
              );
              createdAt = new Date();
            }

            return scrubStringFields({
              serverId,
              libraryId,
              ratingKey: item.ratingKey,
              title: item.title,
              mediaType: item.mediaType,
              year: item.year ?? null,
              imdbId: item.imdbId ?? null,
              tmdbId: item.tmdbId ?? null,
              tvdbId: item.tvdbId ?? null,
              plexGuid: item.plexGuid ?? null,
              videoResolution: item.videoResolution ?? null,
              videoCodec: item.videoCodec ?? null,
              videoDynamicRange: item.videoDynamicRange ?? null,
              audioCodec: item.audioCodec ?? null,
              audioChannels: item.audioChannels ?? null,
              fileSize: item.fileSize ?? null,
              versionCount: item.versions?.length ?? 0,
              versionsFingerprint: item.versionsFingerprint ?? null,
              filePath: item.filePath ?? null,
              // Hierarchy fields (for episodes and tracks)
              grandparentTitle: item.grandparentTitle ?? null,
              grandparentRatingKey: item.grandparentRatingKey ?? null,
              parentTitle: item.parentTitle ?? null,
              parentRatingKey: item.parentRatingKey ?? null,
              parentIndex: item.parentIndex ?? null,
              itemIndex: item.itemIndex ?? null,
              mediaId: mediaIdByRatingKey.get(item.ratingKey) ?? null,
              genres: item.genres ?? null,
              ...posterOf(item, parentArt),
              removedAt: null,
              // insert-only: the conflict update never touches it
              firstSeenAt: firstSeenFromAdded ? createdAt : firstSeen,
              createdAt,
            });
          })
        )
        .onConflictDoUpdate({
          target: [libraryItems.serverId, libraryItems.ratingKey],
          set: {
            libraryId,
            title: sql`excluded.title`,
            mediaType: sql`excluded.media_type`,
            year: sql`excluded.year`,
            imdbId: sql`excluded.imdb_id`,
            tmdbId: sql`excluded.tmdb_id`,
            tvdbId: sql`excluded.tvdb_id`,
            plexGuid: sql`excluded.plex_guid`,
            videoResolution: sql`excluded.video_resolution`,
            videoCodec: sql`excluded.video_codec`,
            videoDynamicRange: sql`excluded.video_dynamic_range`,
            audioCodec: sql`excluded.audio_codec`,
            audioChannels: sql`excluded.audio_channels`,
            fileSize: sql`excluded.file_size`,
            versionCount: sql`excluded.version_count`,
            versionsFingerprint: sql`excluded.versions_fingerprint`,
            filePath: sql`excluded.file_path`,
            // Hierarchy fields (for episodes and tracks)
            grandparentTitle: sql`excluded.grandparent_title`,
            grandparentRatingKey: sql`excluded.grandparent_rating_key`,
            parentTitle: sql`excluded.parent_title`,
            parentRatingKey: sql`excluded.parent_rating_key`,
            parentIndex: sql`excluded.parent_index`,
            itemIndex: sql`excluded.item_index`,
            mediaId: sql`excluded.media_id`,
            // A row whose full genre list could not be read keeps the one it has.
            genres: truncatedGenreKeys.length
              ? sql`CASE WHEN excluded.rating_key IN (SELECT jsonb_array_elements_text(${JSON.stringify(truncatedGenreKeys)}::jsonb)) THEN ${libraryItems.genres} ELSE excluded.genres END`
              : sql`excluded.genres`,
            // Re-synced posters must update. dominant_color is write-once by the image
            // pipeline, except on rows that move onto their parent's art (see posterArt.ts).
            thumbPath: sql`excluded.thumb_path`,
            dominantColor: sql`CASE
              WHEN excluded.media_type IN ('episode', 'track')
                AND ${libraryItems.thumbPath} IS DISTINCT FROM excluded.thumb_path
              THEN excluded.dominant_color
              ELSE ${libraryItems.dominantColor}
            END`,
            removedAt: null,
            removedSource: null,
            // Fix created_at with Plex's addedAt (for existing items with wrong dates)
            createdAt: sql`excluded.created_at`,
            updatedAt: new Date(),
          },
          // A full scan revisits every item every cycle even when nothing on the
          // server changed - without this guard that rewrites all ~40k rows every
          // time (dead tuples, WAL, index churn) just like the m.genres guard
          // below. Only fire the update when a tracked column would actually
          // change, or when reviving a tombstoned row (removed_at was set).
          // No consumer reads library_items.updated_at as a change signal, so
          // leaving it un-bumped on a no-op conflict is safe. dominant_color only
          // changes with thumb_path, so it needs no clause of its own.
          setWhere: sql`
            ${libraryItems.libraryId} IS DISTINCT FROM excluded.library_id OR
            ${libraryItems.title} IS DISTINCT FROM excluded.title OR
            ${libraryItems.mediaType} IS DISTINCT FROM excluded.media_type OR
            ${libraryItems.year} IS DISTINCT FROM excluded.year OR
            ${libraryItems.imdbId} IS DISTINCT FROM excluded.imdb_id OR
            ${libraryItems.tmdbId} IS DISTINCT FROM excluded.tmdb_id OR
            ${libraryItems.tvdbId} IS DISTINCT FROM excluded.tvdb_id OR
            ${libraryItems.plexGuid} IS DISTINCT FROM excluded.plex_guid OR
            ${libraryItems.videoResolution} IS DISTINCT FROM excluded.video_resolution OR
            ${libraryItems.videoCodec} IS DISTINCT FROM excluded.video_codec OR
            ${libraryItems.videoDynamicRange} IS DISTINCT FROM excluded.video_dynamic_range OR
            ${libraryItems.audioCodec} IS DISTINCT FROM excluded.audio_codec OR
            ${libraryItems.audioChannels} IS DISTINCT FROM excluded.audio_channels OR
            ${libraryItems.fileSize} IS DISTINCT FROM excluded.file_size OR
            ${libraryItems.versionsFingerprint} IS DISTINCT FROM excluded.versions_fingerprint OR
            ${libraryItems.filePath} IS DISTINCT FROM excluded.file_path OR
            ${libraryItems.grandparentTitle} IS DISTINCT FROM excluded.grandparent_title OR
            ${libraryItems.grandparentRatingKey} IS DISTINCT FROM excluded.grandparent_rating_key OR
            ${libraryItems.parentTitle} IS DISTINCT FROM excluded.parent_title OR
            ${libraryItems.parentRatingKey} IS DISTINCT FROM excluded.parent_rating_key OR
            ${libraryItems.parentIndex} IS DISTINCT FROM excluded.parent_index OR
            ${libraryItems.itemIndex} IS DISTINCT FROM excluded.item_index OR
            ${libraryItems.mediaId} IS DISTINCT FROM excluded.media_id OR
            ${libraryItems.genres} IS DISTINCT FROM excluded.genres OR
            ${libraryItems.thumbPath} IS DISTINCT FROM excluded.thumb_path OR
            ${libraryItems.createdAt} IS DISTINCT FROM excluded.created_at OR
            ${libraryItems.removedAt} IS NOT NULL
          `,
        });

      // Only inserted/updated rows return, and the versions_fingerprint clause above
      // puts version-only changes among them. A run with nothing to announce ships
      // just the two columns the version reconcile needs.
      const changedRows = announcing
        ? await upsert
            .returning({
              id: libraryItems.id,
              ratingKey: libraryItems.ratingKey,
              mediaId: libraryItems.mediaId,
              firstSeenAt: libraryItems.firstSeenAt,
              title: libraryItems.title,
              grandparentTitle: libraryItems.grandparentTitle,
              parentTitle: libraryItems.parentTitle,
              grandparentRatingKey: libraryItems.grandparentRatingKey,
              parentRatingKey: libraryItems.parentRatingKey,
              parentIndex: libraryItems.parentIndex,
              itemIndex: libraryItems.itemIndex,
              mediaType: libraryItems.mediaType,
              year: libraryItems.year,
              imdbId: libraryItems.imdbId,
              tmdbId: libraryItems.tmdbId,
              tvdbId: libraryItems.tvdbId,
              thumbPath: libraryItems.thumbPath,
              resolution: libraryItems.videoResolution,
              dynamicRange: libraryItems.videoDynamicRange,
              videoCodec: libraryItems.videoCodec,
              audioCodec: libraryItems.audioCodec,
              audioChannels: libraryItems.audioChannels,
              fileSize: libraryItems.fileSize,
            })
            .then((rows) => {
              changed = rows.map((row) => ({
                id: row.id,
                ratingKey: row.ratingKey,
                mediaId: row.mediaId,
                firstSeenAt: row.firstSeenAt,
                title: row.title,
                grandparentTitle: row.grandparentTitle,
                parentTitle: row.parentTitle,
                grandparentRatingKey: row.grandparentRatingKey,
                parentRatingKey: row.parentRatingKey,
                parentIndex: row.parentIndex,
                itemIndex: row.itemIndex,
                mediaType: row.mediaType,
                year: row.year,
                imdbId: row.imdbId,
                tmdbId: row.tmdbId,
                tvdbId: row.tvdbId,
                thumbPath: row.thumbPath,
                quality: {
                  resolution: row.resolution,
                  dynamicRange: row.dynamicRange,
                  videoCodec: row.videoCodec,
                  audioCodec: row.audioCodec,
                  audioChannels: row.audioChannels,
                  fileSize: row.fileSize,
                },
              }));
              return rows;
            })
        : await upsert.returning({ id: libraryItems.id, ratingKey: libraryItems.ratingKey });

      if (changedRows.length > 0) {
        await this.reconcileItemVersions(tx, changedRows, deduped);
      }
    });

    // After the commit: an automation acting on a row the transaction rolled back would be a lie.
    if (announcing && prior) {
      collectMediaChanges({
        announce: announcing,
        libraryId,
        rows: changed,
        prior,
        firstSeen,
      });
    }

    const genreMediaIds = new Set(
      uniqueItems
        .filter((i) => i.genres?.length)
        .map((i) => mediaIdByRatingKey.get(i.ratingKey))
        .filter((id): id is string => !!id)
    );
    if (genreMediaIds.size > 0) {
      // Rebuilt from every server's active copy so an edit on the server lands.
      // Servers that disagree settle on the longest list, then the lowest
      // server id and rating key, so they never take turns overwriting the
      // row; the random row id would pick differently in another database.
      const ids = `{${[...genreMediaIds].join(',')}}`;
      await db.execute(sql`
        UPDATE media m SET genres = best.genres, updated_at = now()
        FROM (
          SELECT DISTINCT ON (media_id) media_id, genres
          FROM library_items
          WHERE removed_at IS NULL AND cardinality(genres) > 0 AND media_id = ANY(${ids}::uuid[])
          ORDER BY media_id, cardinality(genres) DESC, server_id, rating_key COLLATE "C"
        ) best
        WHERE m.id = best.media_id AND m.genres IS DISTINCT FROM best.genres
      `);
    }

    const probeKeys = pendingProbeKeys.get(serverId) ?? new Set<string>();
    for (const item of uniqueItems) probeKeys.add(item.ratingKey);
    pendingProbeKeys.set(serverId, probeKeys);

    const resolvedIds = uniqueItems.map((i) => mediaIdByRatingKey.get(i.ratingKey));
    if (touchedMediaIds) {
      for (const id of resolvedIds) if (id) touchedMediaIds.add(id);
    } else {
      await this.recomputeLatestAddedAt(resolvedIds);
    }

    return skipped;
  }

  /**
   * Shows and seasons whose only episode is a coming-soon placeholder. Runs once the
   * library's listings are all in: Plex lists a show before its episodes and its seasons
   * after them. Dropped rows leave the run's announcements too.
   */
  private async dropPlaceholderContainers(
    serverId: string,
    libraryId: string,
    parentKeys: Set<string>,
    touchedMediaIds: Set<string>,
    announce: MediaAnnounce | null
  ): Promise<void> {
    if (parentKeys.size === 0) return;
    const result = await db.execute(sql`
      DELETE FROM library_items c
      WHERE c.server_id = ${serverId} AND c.library_id = ${libraryId}
        AND c.media_type IN ('show', 'season')
        AND c.rating_key IN ${[...parentKeys]}
        AND NOT EXISTS (
          SELECT 1 FROM library_items e
          WHERE e.server_id = c.server_id AND e.media_type = 'episode'
            AND e.grandparent_rating_key =
              CASE WHEN c.media_type = 'show' THEN c.rating_key ELSE c.parent_rating_key END
            AND (c.media_type = 'show' OR e.parent_rating_key = c.rating_key)
        )
      RETURNING c.rating_key, c.media_id
    `);
    const rows = result.rows as Array<{ rating_key: string; media_id: string | null }>;
    if (rows.length === 0) return;
    for (const row of rows) if (row.media_id) touchedMediaIds.add(row.media_id);
    if (announce) {
      const dropped = new Set(rows.map((row) => row.rating_key));
      announce.run.collected = announce.run.collected.filter(
        (c) => c.libraryId !== libraryId || !dropped.has(c.change.row.ratingKey)
      );
    }
  }

  /**
   * Diff child version rows for items whose upsert reported a change.
   * Sentinel placeholders are hard deleted (they describe the same file as
   * one of the real versions replacing them); observed versions upsert with
   * revival; versions absent from the incoming set are tombstoned, never
   * deleted, so upgrade and deletion history survives.
   */
  private async reconcileItemVersions(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    changedRows: Array<{ id: string; ratingKey: string }>,
    itemsByRatingKey: Map<string, MediaLibraryItem>
  ): Promise<void> {
    const itemIds = changedRows.map((r) => r.id);

    await tx
      .delete(libraryItemVersions)
      .where(
        and(
          inArray(libraryItemVersions.libraryItemId, itemIds),
          eq(libraryItemVersions.serverVersionKey, LEGACY_VERSION_SENTINEL)
        )
      );

    const now = new Date();
    const seen = new Set<string>();
    const versionRows: Array<typeof libraryItemVersions.$inferInsert> = [];
    for (const row of changedRows) {
      for (const version of itemsByRatingKey.get(row.ratingKey)?.versions ?? []) {
        const dedupeKey = `${row.id}:${version.serverVersionKey}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        versionRows.push(
          scrubStringFields({
            libraryItemId: row.id,
            serverVersionKey: version.serverVersionKey,
            videoResolution: version.videoResolution ?? null,
            videoCodec: version.videoCodec ?? null,
            videoDynamicRange: version.videoDynamicRange ?? null,
            audioCodec: version.audioCodec ?? null,
            audioChannels: version.audioChannels ?? null,
            audioAtmos: version.audioAtmos ?? false,
            editionTitle: version.editionTitle ?? null,
            container: version.container ?? null,
            bitrate: version.bitrate ?? null,
            fileSize: version.fileSize ?? null,
            partCount: version.partCount,
            filePath: version.filePath ?? null,
            removedAt: null,
            updatedAt: now,
          })
        );
      }
    }

    if (versionRows.length > 0) {
      await tx
        .insert(libraryItemVersions)
        .values(versionRows)
        .onConflictDoUpdate({
          target: [libraryItemVersions.libraryItemId, libraryItemVersions.serverVersionKey],
          set: {
            videoResolution: sql`excluded.video_resolution`,
            videoCodec: sql`excluded.video_codec`,
            videoDynamicRange: sql`excluded.video_dynamic_range`,
            audioCodec: sql`excluded.audio_codec`,
            audioChannels: sql`excluded.audio_channels`,
            audioAtmos: sql`excluded.audio_atmos`,
            editionTitle: sql`excluded.edition_title`,
            container: sql`excluded.container`,
            bitrate: sql`excluded.bitrate`,
            fileSize: sql`excluded.file_size`,
            partCount: sql`excluded.part_count`,
            filePath: sql`excluded.file_path`,
            // Revival: a restored file reuses its row and keeps first_seen_at
            removedAt: null,
            updatedAt: now,
          },
        });
    }

    const keepPairs = versionRows.map(
      (row) => sql`(${row.libraryItemId}::uuid, ${row.serverVersionKey})`
    );
    await tx
      .update(libraryItemVersions)
      .set({ removedAt: now, updatedAt: now })
      .where(
        and(
          inArray(libraryItemVersions.libraryItemId, itemIds),
          isNull(libraryItemVersions.removedAt),
          keepPairs.length > 0
            ? sql`(${libraryItemVersions.libraryItemId}, ${libraryItemVersions.serverVersionKey}) NOT IN (${sql.join(keepPairs, sql`, `)})`
            : undefined
        )
      );
  }

  /**
   * Refresh media.latest_added_at for the given media ids from their active
   * library_items rows. LEFT JOIN against the full touched-id list so an id with
   * zero active copies left resets to NULL instead of keeping a stale value.
   */
  private async recomputeLatestAddedAt(mediaIds: Array<string | null | undefined>): Promise<void> {
    const uniqueIds = Array.from(new Set(mediaIds.filter((id): id is string => !!id)));
    const CHUNK = 10000;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const chunk = `{${uniqueIds.slice(i, i + CHUNK).join(',')}}`;
      await db.execute(sql`
        UPDATE media m SET latest_added_at = sub.max_added
        FROM (SELECT unnest(${chunk}::uuid[]) AS media_id) ids
        LEFT JOIN (
          SELECT media_id, MAX(created_at) AS max_added
          FROM library_items
          WHERE removed_at IS NULL AND media_id = ANY(${chunk}::uuid[])
          GROUP BY media_id
        ) sub ON sub.media_id = ids.media_id
        WHERE m.id = ids.media_id AND m.latest_added_at IS DISTINCT FROM sub.max_added
      `);
    }
  }

  /**
   * Upsert today's snapshot row from precomputed stats (fed by
   * rebuildSnapshotFromDb for both full and incremental syncs). Rows are only
   * written when valid (has storage size) - see snapshotValidation.ts.
   */
  private async writeSnapshot(
    serverId: string,
    libraryId: string,
    stats: SnapshotStats
  ): Promise<{ id: string } | null> {
    // Don't create snapshots with no storage size (invalid per snapshotValidation.ts)
    if (stats.totalSize === 0) {
      return null;
    }

    // Check for existing snapshot today for this library
    // Update it if exists (better data), otherwise insert new
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const [existing] = await db
      .select({
        id: librarySnapshots.id,
        itemCount: librarySnapshots.itemCount,
        totalSize: librarySnapshots.totalSize,
        movieCount: librarySnapshots.movieCount,
        episodeCount: librarySnapshots.episodeCount,
        seasonCount: librarySnapshots.seasonCount,
        showCount: librarySnapshots.showCount,
        musicCount: librarySnapshots.musicCount,
        count8k: librarySnapshots.count8k,
        count4k: librarySnapshots.count4k,
        count1440p: librarySnapshots.count1440p,
        count1080p: librarySnapshots.count1080p,
        count720p: librarySnapshots.count720p,
        count480p: librarySnapshots.count480p,
        countSd: librarySnapshots.countSd,
        hevcCount: librarySnapshots.hevcCount,
        h264Count: librarySnapshots.h264Count,
        av1Count: librarySnapshots.av1Count,
        countHighQuality: librarySnapshots.countHighQuality,
        versionCount: librarySnapshots.versionCount,
      })
      .from(librarySnapshots)
      .where(
        and(
          eq(librarySnapshots.serverId, serverId),
          eq(librarySnapshots.libraryId, libraryId),
          gte(librarySnapshots.snapshotTime, today),
          lt(librarySnapshots.snapshotTime, tomorrow)
        )
      )
      .limit(1);

    // Update existing snapshot if this one has more/better data, otherwise insert
    // Note: Don't update snapshotTime - TimescaleDB doesn't allow updates that
    // would move a row to a different chunk (causes constraint_1 violation)
    if (existing && stats.itemCount >= existing.itemCount) {
      // Identical stats rewrite nothing - mirrors the upsertItems setWhere
      // guard, so unchanged libraries stop leaving a dead tuple per sync
      const keys = Object.keys(stats) as (keyof SnapshotStats)[];
      if (keys.every((k) => existing[k] === stats[k])) {
        return { id: existing.id };
      }
      // The day window it was found in, so only that chunk is opened
      await db
        .update(librarySnapshots)
        .set(stats)
        .where(
          and(
            eq(librarySnapshots.id, existing.id),
            gte(librarySnapshots.snapshotTime, today),
            lt(librarySnapshots.snapshotTime, tomorrow)
          )
        );
      return { id: existing.id };
    }

    // No existing snapshot today, or existing has more items (don't overwrite with partial data)
    if (existing) {
      return { id: existing.id };
    }

    const [snapshot] = await db
      .insert(librarySnapshots)
      .values({
        serverId,
        libraryId,
        snapshotTime: new Date(),
        ...stats,
      })
      .returning({ id: librarySnapshots.id });

    return { id: snapshot!.id };
  }

  /**
   * Rebuild a snapshot from current library_items in the database.
   * Used after incremental syncs that added items — the DB has accurate
   * totals after upserts, so we aggregate directly from it.
   */
  private async rebuildSnapshotFromDb(
    serverId: string,
    libraryId: string
  ): Promise<{ id: string } | null> {
    // One aggregate pass in the database - the same item-grain rollup shape
    // the history backfill uses - instead of loading every item and version
    // row of the library into Node just to count buckets. Sentinel rows
    // stand in for items not yet re-scanned.
    const result = await db.execute(sql`
      WITH item_rollup AS (
        SELECT
          li.id,
          li.file_size,
          li.media_type,
          ${bucketMembershipColumns('v.video_resolution')},
          BOOL_OR(${resolutionRankSql('v.video_resolution')} >= ${RESOLUTION_TIERS['1080p']}) AS high_quality,
          BOOL_OR(v.video_codec IN ('hevc', 'h265', 'x265', 'HEVC', 'H265', 'X265')) AS has_hevc,
          BOOL_OR(v.video_codec IN ('h264', 'avc', 'x264', 'H264', 'AVC', 'X264')) AS has_h264,
          BOOL_OR(v.video_codec IN ('av1', 'AV1')) AS has_av1,
          COUNT(v.id)::int AS version_cnt
        FROM library_items li
        LEFT JOIN library_item_versions v
          ON v.library_item_id = li.id AND v.removed_at IS NULL
        WHERE li.server_id = ${serverId}
          AND li.library_id = ${libraryId}
          AND li.removed_at IS NULL
        GROUP BY li.id
      )
      SELECT
        COUNT(*) FILTER (WHERE file_size > 0)::int AS item_count,
        COALESCE(SUM(file_size) FILTER (WHERE file_size > 0), 0)::bigint AS total_size,
        COUNT(*) FILTER (WHERE file_size > 0 AND media_type = 'movie')::int AS movie_count,
        COUNT(*) FILTER (WHERE file_size > 0 AND media_type = 'episode')::int AS episode_count,
        COUNT(*) FILTER (WHERE media_type = 'season')::int AS season_count,
        COUNT(*) FILTER (WHERE media_type = 'show')::int AS show_count,
        COUNT(*) FILTER (WHERE file_size > 0 AND media_type IN ('artist', 'album', 'track'))::int AS music_count,
        ${perResolutionBucket((bucket) => `COUNT(*) FILTER (WHERE file_size > 0 AND has_${bucket})::int AS count_${bucket}`)},
        COUNT(*) FILTER (WHERE file_size > 0 AND high_quality)::int AS count_high_quality,
        COUNT(*) FILTER (WHERE file_size > 0 AND has_hevc)::int AS hevc_count,
        COUNT(*) FILTER (WHERE file_size > 0 AND has_h264)::int AS h264_count,
        COUNT(*) FILTER (WHERE file_size > 0 AND has_av1)::int AS av1_count,
        COALESCE(SUM(version_cnt) FILTER (WHERE file_size > 0), 0)::int AS version_count
      FROM item_rollup
    `);

    const row = result.rows[0] as
      | {
          item_count: number;
          total_size: string | number;
          movie_count: number;
          episode_count: number;
          season_count: number;
          show_count: number;
          music_count: number;
          count_high_quality: number;
          hevc_count: number;
          h264_count: number;
          av1_count: number;
          version_count: number;
        }
      | undefined;
    if (!row) return null;
    const counts = readResolutionCounts(row);

    return this.writeSnapshot(serverId, libraryId, {
      itemCount: row.item_count,
      totalSize: Number(row.total_size),
      movieCount: row.movie_count,
      episodeCount: row.episode_count,
      seasonCount: row.season_count,
      showCount: row.show_count,
      musicCount: row.music_count,
      count8k: counts['8k'],
      count4k: counts['4k'],
      count1440p: counts['1440p'],
      count1080p: counts['1080p'],
      count720p: counts['720p'],
      count480p: counts['480p'],
      countSd: counts.sd,
      hevcCount: row.hevc_count,
      h264Count: row.h264_count,
      av1Count: row.av1_count,
      countHighQuality: row.count_high_quality,
      versionCount: row.version_count,
    });
  }

  /**
   * Copy the most recent snapshot to today if one doesn't already exist.
   * Used during incremental syncs when nothing changed — the library stats
   * are identical, but the growth timeline needs a data point for today.
   */
  private async copyLastSnapshot(
    serverId: string,
    libraryId: string
  ): Promise<{ id: string } | null> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Already have a snapshot today? Nothing to do.
    const [existing] = await db
      .select({ id: librarySnapshots.id })
      .from(librarySnapshots)
      .where(
        and(
          eq(librarySnapshots.serverId, serverId),
          eq(librarySnapshots.libraryId, libraryId),
          gte(librarySnapshots.snapshotTime, today),
          lt(librarySnapshots.snapshotTime, tomorrow)
        )
      )
      .limit(1);

    if (existing) return { id: existing.id };

    const latest = await latestSnapshotFor(serverId, libraryId);

    if (!latest) return null;

    // Insert a copy with today's timestamp
    const [copy] = await db
      .insert(librarySnapshots)
      .values({
        serverId,
        libraryId,
        snapshotTime: new Date(),
        itemCount: latest.itemCount,
        totalSize: latest.totalSize,
        movieCount: latest.movieCount,
        episodeCount: latest.episodeCount,
        seasonCount: latest.seasonCount,
        showCount: latest.showCount,
        musicCount: latest.musicCount,
        count8k: latest.count8k,
        count4k: latest.count4k,
        count1440p: latest.count1440p,
        count1080p: latest.count1080p,
        count720p: latest.count720p,
        count480p: latest.count480p,
        countSd: latest.countSd,
        hevcCount: latest.hevcCount,
        h264Count: latest.h264Count,
        av1Count: latest.av1Count,
        countHighQuality: latest.countHighQuality,
        versionCount: latest.versionCount,
      })
      .returning({ id: librarySnapshots.id });

    return { id: copy!.id };
  }

  /**
   * Get server configuration from database
   */
  private async getServer(serverId: string): Promise<{
    id: string;
    name: string;
    type: ServerType;
    url: string;
    token: string;
  } | null> {
    const [server] = await db
      .select({
        id: servers.id,
        name: servers.name,
        type: servers.type,
        url: servers.url,
        token: servers.token,
      })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);

    return server ?? null;
  }

  /**
   * Cheap COUNT(*) of active (non-tombstoned) items for a library, used by the
   * count-mismatch escalation. Raw SQL (not db.select) so it never disturbs the
   * ordering of the query-builder select calls elsewhere in a sync run.
   */
  private async getActiveItemCount(serverId: string, libraryId: string): Promise<number> {
    // Top-level items only: the server's totalCount for a section counts
    // shows/movies/artists, never their episodes/tracks/seasons/albums, and those
    // leaves share this library_id - counting them here would make the
    // mismatch check fire on every sync of a non-flat library.
    const result = await db.execute(sql`
      SELECT count(*)::int AS count FROM library_items
      WHERE server_id = ${serverId} AND library_id = ${libraryId} AND removed_at IS NULL
        AND media_type NOT IN ('episode', 'track', 'season', 'album')
    `);
    const row = result?.rows?.[0] as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /** Post-sync check: is the local active count short of the server total by more than the accepted shortfall plus tolerance? */
  private async hasUndercountMismatch(
    serverId: string,
    libraryId: string,
    totalCount: number,
    tolerance: number,
    acceptedShortfall: number
  ): Promise<boolean> {
    const postSyncCount = await this.getActiveItemCount(serverId, libraryId);
    return totalCount - postSyncCount - acceptedShortfall > tolerance;
  }

  /**
   * Get existing item keys for a library (for delta detection)
   */
  private async getPreviousItemKeys(serverId: string, libraryId: string): Promise<Set<string>> {
    const rows = await db
      .select({ ratingKey: libraryItems.ratingKey })
      .from(libraryItems)
      .where(
        and(
          eq(libraryItems.serverId, serverId),
          eq(libraryItems.libraryId, libraryId),
          isNull(libraryItems.removedAt)
        )
      );

    return new Set(rows.map((r) => r.ratingKey));
  }

  /**
   * A listing can leave out items the server still has (Jellyfin 12 folded
   * collection members into their box set), so every key the scan did not see
   * is checked by id before it is tombstoned. When the check itself fails the
   * items stay until the next scan.
   */
  private async confirmRemovals(
    client: ReturnType<typeof createMediaServerClient>,
    library: { id: string; name: string; type: string },
    missingKeys: string[]
  ): Promise<string[]> {
    if (missingKeys.length === 0) return missingKeys;

    let stillPresent: Set<string>;
    try {
      stillPresent = await client.findExistingRatingKeys(missingKeys, library);
    } catch (err) {
      console.warn(
        `[LibrarySync] ${library.name}: could not confirm ${missingKeys.length} removals, keeping the items until the next scan:`,
        err
      );
      return [];
    }
    if (stillPresent.size > 0) {
      console.warn(
        `[LibrarySync] ${library.name}: listing left out ${stillPresent.size} of ${missingKeys.length} missing items the server still has - keeping them`
      );
    }
    return missingKeys.filter((k) => !stillPresent.has(k));
  }

  /**
   * A server that re-creates an item gives it a new id and leaves the library count alone, so an
   * incremental sync adds the new copy and the old one would stay live until the next full scan.
   * Other live copies of the media just synced are checked by id, as a full scan confirms
   * removals, and retired once the server no longer has them. A server with a change feed reports
   * a re-created item as a delete and is not asked here.
   */
  private async retireReplacedCopies(
    client: ReturnType<typeof createMediaServerClient>,
    serverId: string,
    library: { id: string; name: string; type: string },
    syncedKeys: string[],
    touchedMediaIds: Set<string>
  ): Promise<number> {
    if (syncedKeys.length === 0) return 0;
    const keys = JSON.stringify(syncedKeys);
    const result = await db.execute(sql`
      SELECT DISTINCT old.rating_key
      FROM library_items synced
      JOIN library_items old
        ON old.server_id = synced.server_id AND old.library_id = synced.library_id
        AND old.media_id = synced.media_id AND old.removed_at IS NULL
      WHERE synced.server_id = ${serverId} AND synced.library_id = ${library.id}
        AND synced.rating_key IN (SELECT jsonb_array_elements_text(${keys}::jsonb))
        AND old.rating_key NOT IN (SELECT jsonb_array_elements_text(${keys}::jsonb))
    `);
    const candidates = (result.rows as { rating_key: string }[]).map((row) => row.rating_key);
    const gone = await this.confirmRemovals(client, library, candidates);
    await this.markItemsRemoved(serverId, library.id, gone, touchedMediaIds);
    if (gone.length > 0) {
      console.log(`[LibrarySync] ${library.name}: replaced copies retired: ${gone.length}`);
    }
    return gone.length;
  }

  /**
   * Tombstone items that no longer exist in the library (soft delete)
   */
  async markItemsRemoved(
    serverId: string,
    libraryId: string,
    ratingKeys: string[],
    touchedMediaIds?: Set<string>
  ): Promise<void> {
    if (ratingKeys.length === 0) return;

    // Update in batches to avoid query size limits
    const BATCH_SIZE = 100;
    const removedMediaIds: Array<string | null> = [];
    for (let i = 0; i < ratingKeys.length; i += BATCH_SIZE) {
      const batch = ratingKeys.slice(i, i + BATCH_SIZE);
      const rows = await db.transaction(async (tx) => {
        const updated = await tx
          .update(libraryItems)
          // 'scan': removed_at is when the diff noticed, not when the file vanished
          .set({ removedAt: new Date(), removedSource: 'scan', updatedAt: new Date() })
          .where(
            and(
              eq(libraryItems.serverId, serverId),
              eq(libraryItems.libraryId, libraryId),
              inArray(libraryItems.ratingKey, batch),
              isNull(libraryItems.removedAt)
            )
          )
          .returning({ id: libraryItems.id, mediaId: libraryItems.mediaId });
        await this.tombstoneVersionsForItems(
          tx,
          updated.map((r) => r.id)
        );
        return updated;
      });
      removedMediaIds.push(...rows.map((r) => r.mediaId));
    }

    if (touchedMediaIds) {
      for (const id of removedMediaIds) if (id) touchedMediaIds.add(id);
    } else {
      await this.recomputeLatestAddedAt(removedMediaIds);
    }
  }

  /**
   * Whether an active (non-tombstoned) item with this rating key exists for
   * the server. Point lookup on the (server_id, rating_key) unique index -
   * used by the event path to tell a genuine add from a metadata refresh of
   * an item Tracearr already tracks.
   */
  async hasActiveItemByRatingKey(serverId: string, ratingKey: string): Promise<boolean> {
    const [row] = await db
      .select({ id: libraryItems.id })
      .from(libraryItems)
      .where(
        and(
          eq(libraryItems.serverId, serverId),
          eq(libraryItems.ratingKey, ratingKey),
          isNull(libraryItems.removedAt)
        )
      )
      .limit(1);
    return row !== undefined;
  }

  /**
   * Tombstone items by server + rating key alone (no libraryId needed - real-time
   * removal events arrive with only an item id). Self-healing: if the guess is
   * wrong, the next sync's upsert clears removed_at for any item the server
   * still reports, so a bad tombstone never survives past that sync.
   */
  async tombstoneItemsByRatingKey(serverId: string, ratingKeys: string[]): Promise<void> {
    if (ratingKeys.length === 0) return;

    const BATCH_SIZE = 100;
    const touchedMediaIds: Array<string | null> = [];
    for (let i = 0; i < ratingKeys.length; i += BATCH_SIZE) {
      const batch = ratingKeys.slice(i, i + BATCH_SIZE);
      const rows = await db.transaction(async (tx) => {
        const updated = await tx
          .update(libraryItems)
          // 'event': the SSE removal arrived seconds after the file vanished
          .set({ removedAt: new Date(), removedSource: 'event', updatedAt: new Date() })
          .where(
            and(
              eq(libraryItems.serverId, serverId),
              inArray(libraryItems.ratingKey, batch),
              isNull(libraryItems.removedAt)
            )
          )
          .returning({ id: libraryItems.id, mediaId: libraryItems.mediaId });
        await this.tombstoneVersionsForItems(
          tx,
          updated.map((r) => r.id)
        );
        return updated;
      });
      touchedMediaIds.push(...rows.map((r) => r.mediaId));
    }

    await this.recomputeLatestAddedAt(touchedMediaIds);

    try {
      await this.linkEventReplacements(serverId, new Date(Date.now() - REPLACEMENT_LINK_WINDOW_MS));
    } catch (err) {
      console.warn('[LibrarySync] Replacement linking failed after event tombstone:', err);
    }
  }

  /**
   * Point copies first seen near an event tombstone of the same media at that
   * tombstone. Scan tombstones never qualify: their removed_at says when a
   * diff noticed, so pairing against them would fabricate swap stories.
   */
  async linkEventReplacements(serverId: string, newRowsSince: Date): Promise<number> {
    const candidates = await db.execute(sql`
      WITH ranked AS (
        SELECT act.id AS new_id, old.id AS old_id, old.removed_at,
               ROW_NUMBER() OVER (
                 PARTITION BY old.id
                 ORDER BY abs(extract(epoch FROM act.first_seen_at - old.removed_at))
               ) AS act_rank
        FROM library_items act
        JOIN library_items old
          ON old.server_id = act.server_id
         AND old.library_id = act.library_id
         AND old.media_id = act.media_id
         AND old.id <> act.id
        WHERE act.server_id = ${serverId}
          AND act.media_type IN ('movie', 'episode')
          AND act.removed_at IS NULL
          AND act.replaces_library_item_id IS NULL
          AND act.media_id IS NOT NULL
          AND act.first_seen_at >= ${newRowsSince}
          AND old.removed_at IS NOT NULL
          AND old.removed_source = 'event'
          AND old.removed_at BETWEEN act.first_seen_at - ${REPLACEMENT_LINK_WINDOW_MS / 1000} * interval '1 second'
                                 AND act.first_seen_at + ${REPLACEMENT_LINK_WINDOW_MS / 1000} * interval '1 second'
          -- an unchanged copy (byte-identical, same resolution) is a re-key, not a replacement
          AND (old.video_resolution IS DISTINCT FROM act.video_resolution
               OR old.file_size IS DISTINCT FROM act.file_size)
      )
      SELECT DISTINCT ON (new_id) new_id, old_id
      FROM ranked
      WHERE act_rank = 1
      ORDER BY new_id, removed_at DESC
    `);
    const rows = candidates.rows as unknown as Array<{ new_id: string; old_id: string }>;
    if (rows.length === 0) return 0;
    if (rows.length > REPLACEMENT_LINK_MAX_PER_PASS) {
      console.warn(
        `[LibrarySync] Skipping replacement linking: ${rows.length} candidates in one pass looks like a library rebuild`
      );
      return 0;
    }

    const pairs = sql.join(
      rows.map((r) => sql`(${r.new_id}::uuid, ${r.old_id}::uuid)`),
      sql`, `
    );
    const updated = await db.execute(sql`
      UPDATE library_items li
      SET replaces_library_item_id = v.old_id, updated_at = now()
      FROM (VALUES ${pairs}) AS v(new_id, old_id)
      WHERE li.id = v.new_id AND li.replaces_library_item_id IS NULL
    `);
    return updated.rowCount ?? 0;
  }

  /**
   * Tombstoning an item cascades to its versions; revival happens via the
   * next upsert's version diff, which restores whatever the server reports.
   * Runs inside the caller's item-tombstone transaction and re-checks the
   * parent is still tombstoned: without both, a concurrent sync reviving the
   * item between the two writes would leave an ACTIVE item with zero active
   * versions - and since revival clears the fingerprint trigger, nothing
   * would ever repair it.
   */
  private async tombstoneVersionsForItems(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    itemIds: string[]
  ): Promise<void> {
    if (itemIds.length === 0) return;
    const idList = sql.join(
      itemIds.map((id) => sql`${id}::uuid`),
      sql`, `
    );
    await tx.execute(sql`
      UPDATE library_item_versions v
      SET removed_at = now(), updated_at = now()
      FROM library_items li
      WHERE li.id = v.library_item_id
        AND v.library_item_id IN (${idList})
        AND v.removed_at IS NULL
        AND li.removed_at IS NOT NULL
    `);
  }

  /**
   * Upsert library name/media type for the browse detail page's per-copy
   * breakdown, and drop rows for libraries the server no longer reports.
   * Library names are newly tracked as of this table: copies synced before
   * a server's next sync show no library name until that sync runs.
   */
  private async syncLibraryNames(serverId: string, libraries: MediaLibrary[]): Promise<void> {
    if (libraries.length === 0) return;

    await db
      .insert(librariesTable)
      .values(
        libraries.map((lib) => ({
          serverId,
          libraryId: lib.id,
          name: sanitizeText(lib.name),
          mediaType: sanitizeText(lib.type),
        }))
      )
      .onConflictDoUpdate({
        target: [librariesTable.serverId, librariesTable.libraryId],
        set: {
          name: sql`excluded.name`,
          mediaType: sql`excluded.media_type`,
          updatedAt: new Date(),
        },
      });

    await db.delete(librariesTable).where(
      and(
        eq(librariesTable.serverId, serverId),
        notInArray(
          librariesTable.libraryId,
          libraries.map((lib) => lib.id)
        )
      )
    );
  }

  /**
   * Detect and remove items/snapshots for libraries that no longer exist on the media server.
   *
   * When users move content between libraries or delete/recreate libraries,
   * items get new IDs and the old libraryId entries become orphans.
   */
  private async cleanupOrphanedLibraries(
    serverId: string,
    currentLibraryIds: Set<string>
  ): Promise<{ removedLibraryIds: string[]; removedItemCount: number }> {
    // Find distinct library IDs that exist in the DB for this server
    const itemLibraryRows = await db
      .selectDistinct({ libraryId: libraryItems.libraryId })
      .from(libraryItems)
      .where(eq(libraryItems.serverId, serverId));

    const snapshotLibraryRows = await db
      .selectDistinct({ libraryId: librarySnapshots.libraryId })
      .from(librarySnapshots)
      .where(eq(librarySnapshots.serverId, serverId));

    // Combine and subtract current library IDs to find orphans
    const allDbLibraryIds = new Set<string>();
    for (const row of itemLibraryRows) allDbLibraryIds.add(row.libraryId);
    for (const row of snapshotLibraryRows) allDbLibraryIds.add(row.libraryId);

    const orphanedIds = [...allDbLibraryIds].filter((id) => !currentLibraryIds.has(id));
    if (orphanedIds.length === 0) {
      return { removedLibraryIds: [], removedItemCount: 0 };
    }

    // Delete orphaned items and snapshots per library.
    const cleanedIds: string[] = [];
    let deletedSnapshots = false;
    let removedItemCount = 0;
    const touchedMediaIds: Array<string | null> = [];

    for (const libraryId of orphanedIds) {
      try {
        // .returning() so the caller can count these rows for cache invalidation - see syncServer.
        const deletedItems = await db
          .delete(libraryItems)
          .where(and(eq(libraryItems.serverId, serverId), eq(libraryItems.libraryId, libraryId)))
          .returning({ id: libraryItems.id, mediaId: libraryItems.mediaId });
        removedItemCount += deletedItems.length;
        touchedMediaIds.push(...deletedItems.map((i) => i.mediaId));

        await db
          .delete(librarySnapshots)
          .where(
            and(eq(librarySnapshots.serverId, serverId), eq(librarySnapshots.libraryId, libraryId))
          );

        cleanedIds.push(libraryId);
        if (snapshotLibraryRows.some((row) => row.libraryId === libraryId)) {
          deletedSnapshots = true;
        }
      } catch (err) {
        console.warn(`[LibrarySync] Failed to clean up orphaned library ${libraryId}:`, err);
      }
    }

    await this.recomputeLatestAddedAt(touchedMediaIds);

    if (deletedSnapshots) {
      try {
        await db.execute(
          sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, NULL)`
        );
        await db.execute(
          sql`CALL refresh_continuous_aggregate('content_quality_daily'::regclass, NULL, NULL)`
        );
      } catch (err) {
        console.warn('[LibrarySync] Failed to refresh aggregates after orphan cleanup:', err);
      }
    }

    return { removedLibraryIds: cleanedIds, removedItemCount };
  }
}

// Export singleton instance
export const librarySyncService = new LibrarySyncService();
