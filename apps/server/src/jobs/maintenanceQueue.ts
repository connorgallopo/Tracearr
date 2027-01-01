/**
 * Maintenance Queue - BullMQ-based maintenance job processing
 *
 * Provides reliable, resumable maintenance job processing with:
 * - Restart resilience (job state persisted in Redis)
 * - Progress tracking via WebSocket
 * - Single job at a time (prevents resource contention)
 *
 * Available maintenance jobs:
 * - normalize_players: Normalize player/device/platform names in historical sessions
 */

import { randomUUID } from 'node:crypto';
import {
  DelayedError,
  Queue,
  Worker,
  UnrecoverableError,
  type Job,
  type ConnectionOptions,
  type JobsOptions,
} from 'bullmq';
import { getBullPrefix, queueConnectionOptions } from './queueConnection.js';
import { isMaintenance } from '../serverState.js';
import { REDIS_KEYS } from '@tracearr/shared';
import { DEFAULT_LOCK_DURATION_MS, extendJobLock } from './lockUtils.js';
import {
  WORKER_DEFAULTS,
  addSingleton,
  checkpoint,
  registerQueue,
  registerWorker,
  yieldJob,
} from './jobSafety.js';
import {
  acquireHeavyOpsLock,
  releaseHeavyOpsLock,
  extendHeavyOpsLock,
  isImportWaiting,
  startHeavyOpsLockHeartbeat,
  getHeavyOpsStatus,
  HEAVY_OPS_WAIT_INTERVAL_MS,
  type HeavyOpsLockHolder,
} from './heavyOpsLock.js';
import type {
  MaintenanceJobProgress,
  MaintenanceJobResult,
  MaintenanceJobType,
} from '@tracearr/shared';
import { WS_EVENTS, RESOLUTION_TIERS } from '@tracearr/shared';
import { sql, or, eq, ne } from 'drizzle-orm';
import { db } from '../db/client.js';
import { servers, sessions, serverUsers } from '../db/schema.js';
import {
  bucketMembershipColumns,
  perResolutionBucket,
  resolutionRankSql,
} from '../utils/resolutionBuckets.js';
import { flooredLibraryDay } from '../utils/libraryDates.js';
import { floorToUtcDay } from '../db/sessions/rules.js';
import {
  dropExpiredLibrarySnapshots,
  hasPreFloorLibraryHistory,
  scheduleLibrarySnapshotRetention,
  trimPreFloorLibraryHistory,
} from '../db/librarySnapshotChunks.js';
import { restoreExpiredSnapshots, writeBackStoredDays } from '../db/librarySnapshots.js';
import { getCacheService, getPubSubService } from '../services/cache.js';
import { resumeStoppedJobs } from '../services/databaseDump.js';
import { getSetting, getSettings, setSetting } from '../services/settings.js';
import { recomputeAllIdentityDates } from '../services/userService.js';
import {
  LIBRARY_SNAPSHOT_RETENTION_DAYS,
  LibraryHistoryBusyError,
  acceptPlayHistoryGaps,
  dropLibrarySnapshotChunks,
  getBackfillMarker,
  hasUnsavedLibraryHistory,
  holdLibrarySnapshotRetentionOff,
  isStartupRebuildingLibraryStats,
  isLibrarySnapshotRetentionPaused,
  libraryStatsRebuildPending,
  playHistoryGaps,
  refreshLibraryAggregates,
  refreshLibraryHistory,
  rebuildTimescaleViews,
  safeFullRefreshAllAggregates,
  safeFullRefreshAggregate,
  getTimescaleStatus,
  aggregatesReadingSessionColumns,
  uncapDecompressionForTx,
  withExpiredSnapshotsLock,
  withoutHoldingUpReaders,
  withSessionsCompressionPaused,
  invalidateTimescaleStatusCache,
  getCompressedSessionChunkRanges,
  getSessionChunkRanges,
  type AggregateRefreshProgress,
  type FailedRefreshBatch,
} from '../db/timescale.js';
import {
  IDENTITY_PASSES_VERSION,
  runSessionIdentityBackfillWalk,
} from './sessionIdentityBackfill.js';
import { runImportDuplicateCleanupWalk } from './importDuplicateCleanup.js';
import {
  IMPORTED_HISTORY_LINK_WRITES,
  importedHistoryLinkDeps,
  runImportedHistoryLinkingWalk,
  type ImportedHistoryLinkDeps,
} from './importedHistoryLinking.js';
import { runServerLocationSyncWalk } from './serverLocationSync.js';
import {
  IMPORTED_LINK_REPAIR_VERSION,
  IMPORTED_LINK_REPAIR_WRITES,
  hasRepairWork,
  heldRepairServers,
  runImportedLinkRepair,
  type RepairCount,
} from './importedLinkRepair.js';
import { linkTofaPlayProfiles } from './tofaProfileBackfill.js';
import { invalidateLibraryCaches } from './librarySyncQueue.js';
import {
  PROGRESS_COLUMNS,
  walkFixImportedProgress,
  walkNormalizeCodecs,
  walkNormalizeCountries,
  walkNormalizePlayers,
  walkNormalizeResolutions,
} from './sessionNormalize.js';
import {
  INVALID_SNAPSHOT_CONDITION,
  VALID_LIBRARY_ITEM_CONDITION,
  validLibraryItemCondition,
} from '../utils/snapshotValidation.js';
// Human-readable descriptions for maintenance job types (used in "Waiting for X" messages)
function getMaintenanceJobDescription(type: MaintenanceJobType): string {
  const descriptions: Record<MaintenanceJobType, string> = {
    normalize_players: 'Player normalization',
    normalize_countries: 'Country normalization',
    fix_imported_progress: 'Progress fix',
    rebuild_timescale_views: 'TimescaleDB view rebuild',
    normalize_codecs: 'Codec normalization',
    normalize_resolutions: 'Resolution normalization',
    backfill_user_dates: 'User dates backfill',
    backfill_library_snapshots: 'Library snapshots backfill',
    normalize_library_snapshots: 'Snapshot history normalization',
    cleanup_old_chunks: 'Old chunks cleanup',
    full_aggregate_rebuild: 'Full aggregate rebuild',
    repair_corrupted_chunks: 'Corrupted chunks repair',
    backfill_session_identity: 'Media identity backfill',
    remove_import_duplicates: 'Import duplicate cleanup',
    link_imported_history: 'Imported history linking',
    sync_server_locations: 'Server location sync',
    backfill_tofa_profiles: 'tofa profile backfill',
    repair_imported_links: 'Imported Plex link repair',
    trim_pre_floor_library_history: 'Pre-2015 library history trim',
  };
  return descriptions[type] || type;
}

// Job data types
export interface MaintenanceJobData {
  type: MaintenanceJobType;
  userId: string; // Audit trail - who initiated the job
  options?: {
    /** For rebuild_timescale_views: refresh all historical data (slow but complete) */
    fullRefresh?: boolean;
    /** For link_imported_history, sync_server_locations and repair_imported_links: 'auto' when the server enqueued it; missing means manual */
    trigger?: 'manual' | 'auto';
    /** For backfill_tofa_profiles: the server whose plays to link */
    serverId?: string;
  };
  /** backfill_library_snapshots that gave the lock to an import: its snapshots are written */
  backfillResume?: SnapshotBackfillResume;
}

interface SnapshotBackfillCounts {
  processed: number;
  created: number;
  cleanedUp: number;
  errors: number;
}

interface SnapshotBackfillResume extends SnapshotBackfillCounts {
  earliest: string;
  refreshFrom: string;
  startedAt: number;
}

// Queue configuration
const QUEUE_NAME = 'maintenance';

// Connection and instances
let connectionOptions: ConnectionOptions | null = null;
let maintenanceQueue: Queue<MaintenanceJobData> | null = null;
let maintenanceWorker: Worker<MaintenanceJobData> | null = null;
let cleanupCheck: NodeJS.Timeout | null = null;
const CLEANUP_CHECK_MS = 60 * 60 * 1000;
let playHistoryCheck: NodeJS.Timeout | null = null;
/** Once the server is up and past the rush of its start */
const PLAY_HISTORY_CHECK_MS = 60 * 1000;

// Track active job state
let activeJobProgress: MaintenanceJobProgress | null = null;

// Snapshot backfills under way: two while the first run of a stalled job winds down beside its retry
let backfillsKeepingHistory = 0;

// Throttled lock checks must run more often than the lock can expire.
const LOCK_EXTENSION_INTERVAL = DEFAULT_LOCK_DURATION_MS / 2;

const WALK_BATCH_PAUSE_MS = 100;

/**
 * Initialize the maintenance queue with Redis connection
 */
export function initMaintenanceQueue(redisUrl: string): void {
  if (maintenanceQueue) {
    console.log('Maintenance queue already initialized');
    return;
  }

  connectionOptions = queueConnectionOptions(redisUrl);
  const bullPrefix = getBullPrefix();

  maintenanceQueue = new Queue<MaintenanceJobData>(QUEUE_NAME, {
    connection: connectionOptions,
    prefix: bullPrefix,
    defaultJobOptions: {
      attempts: 3, // Allow retries for stalled job recovery after server restart
      backoff: { type: 'exponential', delay: 10_000 }, // A database restart outlasts instant retries
      removeOnComplete: {
        count: 50, // Keep last 50 completed jobs
        age: 7 * 24 * 60 * 60, // 7 days
      },
      removeOnFail: {
        count: 25,
        age: 7 * 24 * 60 * 60,
      },
    },
  });
  maintenanceQueue.on('error', (err) => {
    if (!isMaintenance()) console.error('[Maintenance] Queue error:', err);
  });
  registerQueue(maintenanceQueue);

  console.log('Maintenance queue initialized');
}

/**
 * Start the maintenance worker to process queued jobs
 *
 * Recovery of jobs orphaned by a crash or restart is BullMQ's native
 * stalled-job detection (lockDuration expiry, swept every stalledInterval,
 * poison-capped by maxStalledCount below) - not a custom pass here. Three
 * previous attempts at boot-time custom recovery (reclaim-on-boot, a
 * multi-instance mutex around it, a recovery-attempt cap) each fixed one bug
 * and introduced a subtler one: multi-instance double-processing, a TOCTOU
 * race between reading a lock and acting on it, and an async recovery call
 * blocking `app.listen()` on BullMQ's connection retry. Do not re-add
 * custom recovery here - see lockUtils.ts and heavyOpsLock.ts for the
 * concurrency fixes that make relying on native stalled detection safe.
 *
 * Only the heavy-ops wait yields on the abort signal; a running handler stops at
 * its next fail-closed extendJobLock after a force-close, or is reclaimed by
 * stalled detection.
 */
export function startMaintenanceWorker(): void {
  if (!connectionOptions) {
    throw new Error('Maintenance queue not initialized. Call initMaintenanceQueue first.');
  }

  if (maintenanceWorker) {
    console.log('Maintenance worker already running');
    return;
  }

  const bullPrefix = getBullPrefix();

  maintenanceWorker = new Worker<MaintenanceJobData>(
    QUEUE_NAME,
    async (job: Job<MaintenanceJobData>, _token?: string, signal?: AbortSignal) => {
      const startTime = Date.now();
      const jobStartedAt = new Date().toISOString();
      const jobDescription = getMaintenanceJobDescription(job.data.type);
      console.log(`[Maintenance] Starting job ${job.id} (${job.data.type})`);

      // Initialize cached progress immediately so Running Tasks can show it
      activeJobProgress = {
        type: job.data.type,
        status: 'waiting',
        totalRecords: 0,
        processedRecords: 0,
        updatedRecords: 0,
        skippedRecords: 0,
        errorRecords: 0,
        message: 'Starting...',
        startedAt: jobStartedAt,
      };

      // Acquire heavy operations lock (waits if another heavy op is running)
      // One token for this whole processor invocation - see heavyOpsLock.ts
      // for why job.id alone can't prove ownership across concurrent runs.
      const runToken = randomUUID();
      let lockHolder: HeavyOpsLockHolder | null;
      const pubSubService = getPubSubService();
      const MAX_WAIT_MS = 4 * 60 * 60 * 1000; // Max 4 hours wait
      let waitedMs = 0;

      while (
        (lockHolder = await acquireHeavyOpsLock(
          'maintenance',
          job.id!,
          jobDescription,
          runToken
        )) !== null
      ) {
        if (signal?.aborted) {
          activeJobProgress = null;
          await yieldJob(job, job.token, 0);
        }

        // Update cached progress with waiting status
        activeJobProgress = {
          type: job.data.type,
          status: 'waiting',
          totalRecords: 0,
          processedRecords: 0,
          updatedRecords: 0,
          skippedRecords: 0,
          errorRecords: 0,
          message: `Waiting for ${lockHolder.description} to complete...`,
          startedAt: jobStartedAt,
          waitingFor: {
            jobType: lockHolder.jobType,
            description: lockHolder.description,
            startedAt: lockHolder.startedAt,
          },
        };

        // Broadcast waiting status to frontend
        if (pubSubService) {
          void pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
        }

        console.log(
          `[Maintenance] Job ${job.id} waiting for ${lockHolder.jobType} job: ${lockHolder.description}`
        );

        // Extend BullMQ job lock while waiting
        await extendJobLock(job);

        // Wait before retry
        await new Promise((resolve) => setTimeout(resolve, HEAVY_OPS_WAIT_INTERVAL_MS));
        waitedMs += HEAVY_OPS_WAIT_INTERVAL_MS;

        // A backfill that stepped aside for an import waits for it however long it runs
        if (waitedMs >= MAX_WAIT_MS && !job.data.backfillResume) {
          activeJobProgress = null;
          throw new Error(
            `Timed out waiting for ${lockHolder.description} after ${MAX_WAIT_MS / 1000 / 60} minutes`
          );
        }
      }

      // Update status now that we have the lock
      activeJobProgress.status = 'running';
      activeJobProgress.message = 'Acquired lock, starting...';
      activeJobProgress.waitingFor = undefined;

      console.log(`[Maintenance] Job ${job.id} acquired heavy ops lock`);

      // Backstop renewal - some batch loops below don't call extendHeavyOpsLock on every iteration.
      const stopHeartbeat = startHeavyOpsLockHeartbeat(job.id!, runToken);
      try {
        const result = await processMaintenanceJob(job).catch((error: unknown) => {
          // Retrying would keep the one maintenance slot from other jobs; what is left to store is
          // stored by enqueueLibraryHistoryTrimIfNeeded later
          if (!(error instanceof LibraryHistoryBusyError)) throw error;
          return completeWithNothingToDo(job.data.type, error.message);
        });
        const duration = Math.round((Date.now() - startTime) / 1000);
        console.log(`[Maintenance] Job ${job.id} completed in ${duration}s:`, result);
        return result;
      } catch (error) {
        const duration = Math.round((Date.now() - startTime) / 1000);
        if (error instanceof DelayedError) {
          console.log(`[Maintenance] Job ${job.id} gave up the lock after ${duration}s`);
        } else {
          console.error(`[Maintenance] Job ${job.id} failed after ${duration}s:`, error);
        }
        throw error;
      } finally {
        stopHeartbeat();
        // Always release the heavy ops lock
        await releaseHeavyOpsLock(job.id!);
        console.log(`[Maintenance] Job ${job.id} released heavy ops lock`);
      }
    },
    {
      connection: connectionOptions,
      prefix: bullPrefix,
      concurrency: 1, // Only 1 maintenance job at a time
      // Stalled detection is the crash recovery; see startMaintenanceWorker's doc comment.
      ...WORKER_DEFAULTS,
    }
  );
  registerWorker(maintenanceWorker);

  // Handle stalled jobs - clear state so UI updates correctly
  maintenanceWorker.on('stalled', (jobId) => {
    console.warn(`[Maintenance] Job ${jobId} stalled - will be retried`);
    activeJobProgress = null;
  });

  // Handle job failures
  maintenanceWorker.on('failed', (job, error) => {
    if (!job) return;
    activeJobProgress = null;

    // Finished only once it has no retry of its own left
    if (job.data.type === 'normalize_library_snapshots' && job.finishedOn) {
      giveUpNormalizing('The snapshot history').catch((err: unknown) =>
        console.error('[Maintenance] Could not count the failed normalization:', err)
      );
    }

    const pubSubService = getPubSubService();
    if (pubSubService) {
      void pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, {
        type: job.data.type,
        status: 'error',
        totalRecords: 0,
        processedRecords: 0,
        updatedRecords: 0,
        skippedRecords: 0,
        errorRecords: 0,
        message: `Job failed: ${error?.message || 'Unknown error'}`,
      });
    }

    // A failed location sync waits for the next startup or save instead of retrying in a loop.
    if (job.data.type !== 'sync_server_locations') void checkServerLocationSync();
  });

  maintenanceWorker.on('completed', () => {
    void checkServerLocationSync();
    void checkImportedLinkRepair();
  });

  maintenanceWorker.on('error', (error) => {
    if (!isMaintenance()) console.error('[Maintenance] Worker error:', error);
  });

  // Whoever switched the cleanup of library snapshots off can fail to switch it on again, and
  // without a reachable server no library sync comes to ask
  cleanupCheck = setInterval(() => {
    if (isMaintenance()) return;
    enqueueLibraryHistoryTrimIfNeeded().catch((err: unknown) =>
      console.warn('[Maintenance] Library snapshot cleanup check failed:', err)
    );
    // A backup command that was killed cannot turn them on again
    resumeStoppedJobs().catch((err: unknown) =>
      console.warn('[Maintenance] Check for jobs that a backup left off failed:', err)
    );
  }, CLEANUP_CHECK_MS);
  cleanupCheck.unref();

  // Until it has had its answer once: what goes missing later is found after the next start
  const schedulePlayHistoryCheck = (delayMs: number): void => {
    playHistoryCheck = setTimeout(() => {
      const check = isMaintenance() ? Promise.resolve('later') : enqueuePlayHistoryRefillIfNeeded();
      void check
        .catch((err: unknown) => {
          console.warn('[Maintenance] Check for days missing from the statistics failed:', err);
          return 'later';
        })
        .then((outcome) => {
          if (outcome === 'later' && maintenanceWorker) schedulePlayHistoryCheck(CLEANUP_CHECK_MS);
        });
    }, delayMs);
    playHistoryCheck.unref();
  };
  schedulePlayHistoryCheck(PLAY_HISTORY_CHECK_MS);

  console.log('Maintenance worker started');
}

/**
 * Process a single maintenance job (routes to appropriate handler)
 */
async function processMaintenanceJob(job: Job<MaintenanceJobData>): Promise<MaintenanceJobResult> {
  switch (job.data.type) {
    case 'normalize_players':
      return processNormalizePlayersJob(job);
    case 'normalize_countries':
      return processNormalizeCountriesJob(job);
    case 'fix_imported_progress':
      return processFixImportedProgressJob(job);
    case 'rebuild_timescale_views':
      return processRebuildTimescaleViewsJob(job);
    case 'normalize_codecs':
      return processNormalizeCodecsJob(job);
    case 'normalize_resolutions':
      return processNormalizeResolutionsJob(job);
    case 'backfill_user_dates':
      return processBackfillUserDatesJob(job);
    case 'backfill_library_snapshots':
      return processBackfillLibrarySnapshotsJob(job);
    case 'normalize_library_snapshots':
      return processNormalizeLibrarySnapshotsJob(job);
    case 'cleanup_old_chunks':
      return processCleanupOldChunksJob(job);
    case 'full_aggregate_rebuild':
      return processFullAggregateRebuildJob(job);
    case 'repair_corrupted_chunks':
      return processRepairCorruptedChunksJob(job);
    case 'backfill_session_identity':
      return processBackfillSessionIdentityJob(job);
    case 'remove_import_duplicates':
      return runImportDuplicateCleanup(job);
    case 'link_imported_history':
      return runImportedHistoryLinking(job, await importedHistoryLinkDeps(job.data.options));
    case 'sync_server_locations':
      return processSyncServerLocationsJob(job);
    case 'backfill_tofa_profiles':
      return processBackfillTofaProfilesJob(job);
    case 'repair_imported_links':
      return processImportedLinkRepairJob(job);
    case 'trim_pre_floor_library_history':
      return processTrimPreFloorLibraryHistoryJob(job);
    default:
      throw new Error(`Unknown maintenance job type: ${job.data.type}`);
  }
}

/**
 * Normalize player names in historical sessions
 *
 * Updates the `device` and `platform` columns based on the existing
 * `product` and `playerName` values using the platformNormalizer utility.
 */
export async function processNormalizePlayersJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'normalize_players',
    startMessage: 'Normalizing player names...',
    progressMessage: (total) => `Checked ${total.toLocaleString()} sessions...`,
    completeMessage: (total) => `Completed! Normalized ${total.toLocaleString()} sessions`,
    resultMessage: (total) => `Normalized ${total.toLocaleString()} sessions`,
    failurePrefix: 'Player normalization skipped',
    totalCountsUpdates: false,
    walk: (onBatch) => walkNormalizePlayers({ onBatch }),
  });
}

/**
 * Normalize country names to ISO codes in historical sessions
 *
 * Converts full country names (e.g., "United States") to ISO 3166-1 alpha-2 codes (e.g., "US").
 * This fixes historical data from before the system was updated to store country codes.
 */
export async function processNormalizeCountriesJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'normalize_countries',
    startMessage: 'Normalizing country names...',
    progressMessage: (total) => `Checked ${total.toLocaleString()} sessions...`,
    completeMessage: (total) =>
      `Completed! Converted ${total.toLocaleString()} country names to ISO codes`,
    resultMessage: (total) => `Converted ${total.toLocaleString()} country names to ISO codes`,
    failurePrefix: 'Country normalization skipped',
    totalCountsUpdates: false,
    walk: (onBatch) => walkNormalizeCountries({ onBatch }),
  });
}

/**
 * Fix imported sessions with missing progress data
 *
 * Tautulli imports made before Tracearr 1.3.9 wrote null for both progressMs and
 * totalDurationMs. This estimates both for those rows. A row that already has either
 * value keeps it: Jellystat imports store the runtime from the media server with no
 * progress, and an estimate must never replace it.
 */
export async function processFixImportedProgressJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'fix_imported_progress',
    startMessage: 'Fixing imported sessions with missing progress...',
    progressMessage: (total) => `Checked ${total.toLocaleString()} imported sessions...`,
    completeMessage: (total) =>
      `Completed! Fixed progress data for ${total.toLocaleString()} sessions`,
    resultMessage: (total) => `Fixed progress data for ${total.toLocaleString()} sessions`,
    failurePrefix: 'Imported progress fix skipped',
    totalCountsUpdates: false,
    writes: PROGRESS_COLUMNS,
    walk: (onBatch, onCommit) => walkFixImportedProgress({ onBatch, onCommit }),
  });
}

/** Clears every cached number that reads the rebuilt aggregates */
async function clearStatisticsCaches(): Promise<void> {
  const cacheService = getCacheService();
  await Promise.all([
    invalidateLibraryCaches(),
    ...[REDIS_KEYS.DASHBOARD_STATS, REDIS_KEYS.MY_STATS, REDIS_KEYS.REQUESTS_ANALYTICS].map((key) =>
      cacheService?.invalidatePattern(`${key}*`)
    ),
  ]);
}

/**
 * Rebuild TimescaleDB views and continuous aggregates
 *
 * Drops and recreates all engagement tracking views to fix broken views
 * or apply updated view definitions after an upgrade.
 */
export async function processRebuildTimescaleViewsJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  // Initialize progress
  activeJobProgress = {
    type: 'rebuild_timescale_views',
    status: 'running',
    totalRecords: 9, // Total steps in the rebuild process
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Starting TimescaleDB view rebuild...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();

    const fullRefresh = job.data.options?.fullRefresh ?? true;

    // Track last lock extension to avoid excessive Redis calls
    let lastLockExtension = Date.now();

    // progressCallback is synchronous, so a lock-loss rejection from
    // extendJobLock can't be awaited in place - capture its message here and
    // rethrow once the rebuild call returns.
    let lockLostMessage: string | null = null;

    // Call the rebuild function with options
    const result = await rebuildTimescaleViews({
      fullRefresh,
      progressCallback: (step, total, message) => {
        if (activeJobProgress) {
          activeJobProgress.processedRecords = step;
          activeJobProgress.totalRecords = total;
          activeJobProgress.message = message;
          void publishProgress();
        }

        // Update job progress percentage
        const percent = Math.round((step / total) * 100);
        void job.updateProgress(percent);

        // Extend lock periodically to prevent stalled job detection
        if (Date.now() - lastLockExtension > LOCK_EXTENSION_INTERVAL) {
          extendJobLock(job).catch((err: unknown) => {
            lockLostMessage = err instanceof Error ? err.message : String(err);
          });
          lastLockExtension = Date.now();
        }
      },
    });

    // Fail-closed: a rebuild that lost its lock must surface as a failed
    // job, not a silent success.
    if (lockLostMessage) {
      throw new Error(lockLostMessage);
    }

    const durationMs = Date.now() - startTime;

    if (result.success) {
      if (await libraryStatsRebuildPending()) {
        libraryHistoryRetryAt = Date.now() + LIBRARY_HISTORY_RETRY_MS;
      } else {
        await resumeLibrarySnapshotCleanup(job).catch((err: unknown) =>
          console.warn('[Maintenance] Old library snapshots stay until the next library sync:', err)
        );
      }

      await clearStatisticsCaches();

      activeJobProgress.status = 'complete';
      activeJobProgress.processedRecords = 9;
      activeJobProgress.updatedRecords = 6; // Number of views created
      activeJobProgress.message = `${result.message} in ${Math.round(durationMs / 1000)}s`;
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
      activeJobProgress = null;

      return {
        success: true,
        type: 'rebuild_timescale_views',
        processed: 9,
        updated: 6,
        skipped: 0,
        errors: 0,
        durationMs,
        message: result.message,
      };
    }

    // Fail-closed: a rebuild failure must surface as a failed job, not a
    // silent success, matching every other handler in this file.
    activeJobProgress.status = 'error';
    activeJobProgress.errorRecords = 1;
    activeJobProgress.message = result.message;
    await publishProgress();
    activeJobProgress = null;
    throw new Error(result.message);
  } catch (error) {
    if (activeJobProgress && !(error instanceof LibraryHistoryBusyError)) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = error instanceof Error ? error.message : 'Unknown error';
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  }
}

/**
 * Backfill canonical media identity onto historical sessions.
 *
 * Walks sessions in batches, copying media_id and provider ids from
 * library_items keyed on (server_id, rating_key). Runs with sessions
 * compression paused so old chunks stay writable, then refreshes the
 * continuous aggregates over the touched time range in batches at the end.
 */
async function processBackfillSessionIdentityJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  let result: MaintenanceJobResult;
  try {
    result = await walkSessionIdentity(job);
  } catch (error) {
    if (job.data.options?.trigger === 'auto') {
      await getSetting('identityBackfillAutoAttempts')
        .then((attempts) => setSetting('identityBackfillAutoAttempts', attempts + 1))
        .catch((err: unknown) =>
          console.error('[Maintenance] Could not count the failed identity backfill:', err)
        );
    }
    throw error;
  }
  await setSetting('identityBackfillAutoAttempts', 0);
  await setSetting('identityPassesVersion', IDENTITY_PASSES_VERSION);
  return result;
}

function walkSessionIdentity(job: Job<MaintenanceJobData>): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'backfill_session_identity',
    startMessage: 'Backfilling media identity onto history sessions...',
    progressMessage: (total) => `Stamped identity onto ${total.toLocaleString()} sessions...`,
    completeMessage: (total) =>
      `Completed! Stamped identity onto ${total.toLocaleString()} sessions`,
    resultMessage: (total) => `Stamped identity onto ${total} sessions`,
    failurePrefix: 'Identity backfill skipped',
    totalCountsUpdates: true,
    walk: async (onBatch, onCommit) => ({
      ...(await runSessionIdentityBackfillWalk({
        batchSize: 5000,
        getCompressedRanges: getCompressedSessionChunkRanges,
        getChunkRanges: getSessionChunkRanges,
        onBatch,
        onCommit,
      })),
      details: '',
    }),
  });
}

/**
 * Writes each server's location entries onto its local sessions, or the Local Network label where
 * none applies. Automatic runs walk the servers whose entries changed; a manual run walks every server.
 */
async function processSyncServerLocationsJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'sync_server_locations',
    startMessage: 'Applying server locations to local sessions...',
    progressMessage: (total) => `Updated ${total.toLocaleString()} local sessions...`,
    completeMessage: (total) => `Completed! Updated ${total.toLocaleString()} local sessions`,
    resultMessage: (total) => `Updated ${total} local sessions`,
    failurePrefix: 'Server location sync skipped',
    totalCountsUpdates: true,
    walk: async (onBatch) => ({
      ...(await runServerLocationSyncWalk({
        scope: job.data.options?.trigger === 'auto' ? 'behind' : 'all',
        onBatch,
      })),
      details: '',
    }),
  });
}

/** Publishes a job that found nothing to do as complete and returns its empty result */
async function completeWithNothingToDo(
  type: MaintenanceJobType,
  message: string
): Promise<MaintenanceJobResult> {
  const now = new Date().toISOString();
  activeJobProgress = {
    type,
    status: 'complete',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message,
    startedAt: now,
    completedAt: now,
  };
  await getPubSubService()?.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
  activeJobProgress = null;
  return {
    success: true,
    type,
    processed: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    durationMs: 0,
    message,
  };
}

/**
 * Links a tofa server's plays stored without a profile to their profiles, once per server. The
 * user sync queues it for a server not yet done.
 */
export async function processBackfillTofaProfilesJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const serverId = job.data.options?.serverId;
  if (!serverId) throw new UnrecoverableError('backfill_tofa_profiles needs a server');
  const done = await getSetting('profileBackfillDoneServers');
  // Two syncs can each queue the job before the first run marks the server done
  if (done.includes(serverId)) {
    return completeWithNothingToDo(
      'backfill_tofa_profiles',
      'Profiles already linked on this server'
    );
  }
  let result: MaintenanceJobResult;
  try {
    result = await runSessionMaintenanceWalk(job, {
      type: 'backfill_tofa_profiles',
      startMessage: 'Linking tofa plays to their profiles...',
      progressMessage: (total) => `Linked ${total.toLocaleString()} plays to their profiles...`,
      completeMessage: (total) =>
        `Completed! Linked ${total.toLocaleString()} plays to their profiles`,
      resultMessage: (total) => `Linked ${total} plays to their profiles`,
      failurePrefix: 'Profile backfill skipped',
      totalCountsUpdates: true,
      writes: ['profile_id'],
      walk: async (onBatch) => ({
        total: await linkTofaPlayProfiles(serverId, onBatch),
        failedRanges: [],
        details: '',
      }),
    });
  } catch (error) {
    await getSetting('profileBackfillFailedRuns')
      .then((failedRuns) =>
        setSetting('profileBackfillFailedRuns', {
          ...failedRuns,
          [serverId]: (failedRuns[serverId] ?? 0) + 1,
        })
      )
      .catch((err: unknown) =>
        console.error('[Maintenance] Could not count the failed profile backfill:', err)
      );
    throw error;
  }
  await setSetting('profileBackfillDoneServers', [...done, serverId]);
  return result;
}

async function updateImportedLinkRepair(
  patch: Partial<Awaited<ReturnType<typeof getSetting<'importedLinkRepair'>>>>
): Promise<void> {
  await setSetting('importedLinkRepair', { ...(await getSetting('importedLinkRepair')), ...patch });
}

/**
 * Unlinks imported Plex plays whose link disagrees with their own fields and links them again
 * through the import resolver. An automatic run leaves servers the breaker trips untouched and
 * records them; a manual run repairs every server. The oldest play a run unlinked is kept in
 * the setting as the aggregate refresh start until a refresh from it succeeds, so a run that
 * stopped after unlinking is refreshed by the next one.
 */
export async function processImportedLinkRepairJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const auto = job.data.options?.trigger === 'auto';
  const state = await getSetting('importedLinkRepair');
  // Counted at the start, so a run killed before it could fail still counts toward the cap.
  const attempts = state.attemptsResetFor < IMPORTED_LINK_REPAIR_VERSION ? 0 : state.autoAttempts;
  if (auto || state.attemptsResetFor < IMPORTED_LINK_REPAIR_VERSION) {
    await updateImportedLinkRepair({
      autoAttempts: attempts + (auto ? 1 : 0),
      attemptsResetFor: IMPORTED_LINK_REPAIR_VERSION,
    });
  }
  // Checked before the walk, which pauses compression even when it has nothing to read.
  if (state.refreshFrom === null && !(await hasRepairWork())) {
    await updateImportedLinkRepair({ version: IMPORTED_LINK_REPAIR_VERSION, breaker: null });
    return completeWithNothingToDo('repair_imported_links', 'No imported Plex links to repair');
  }
  let tripped: RepairCount[] = [];
  const result = await runSessionMaintenanceWalk(job, {
    type: 'repair_imported_links',
    startMessage: 'Repairing imported Plex links...',
    progressMessage: (total) => `Repaired ${total.toLocaleString()} imported play links...`,
    completeMessage: (_total, details) => `Completed! ${details}`,
    resultMessage: (_total, details) => details,
    failurePrefix: 'Imported link repair skipped',
    totalCountsUpdates: true,
    writes: IMPORTED_LINK_REPAIR_WRITES,
    walk: async (onBatch, onCommit) => {
      let stored = state.refreshFrom ? new Date(state.refreshFrom) : null;
      onCommit(stored);
      const repair = await runImportedLinkRepair({
        skipBreaker: !auto,
        onBatch,
        onCommit,
        beforeUnlink: async (oldest) => {
          const start = new Date(oldest);
          if (stored && stored <= start) return;
          stored = start;
          await updateImportedLinkRepair({ refreshFrom: start.toISOString() });
        },
      });
      tripped = repair.trippedServers;
      const unlinked = repair.unlinked + repair.foldUnlinked;
      const held = tripped.length > 0 ? `, held ${tripped.length} server(s)` : '';
      return {
        total: unlinked + repair.relinked,
        failedRanges: repair.failedRanges,
        details: `Unlinked ${unlinked} imported plays and linked ${repair.relinked} again${held}`,
      };
    },
  });
  for (const server of tripped) {
    console.warn(
      `[Maintenance] Imported link repair held server ${server.serverId}: ${server.candidates} of ${server.linked} imported plays look linked to the wrong media`
    );
  }
  await updateImportedLinkRepair({
    version: IMPORTED_LINK_REPAIR_VERSION,
    refreshFrom: null,
    breaker: tripped.length > 0 ? { at: new Date().toISOString(), servers: tripped } : null,
  });
  return result;
}

/**
 * Delete imported sessions that duplicate a tracked play without losing anything.
 * Manual only: never enqueued automatically.
 */
export async function runImportDuplicateCleanup(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'remove_import_duplicates',
    startMessage: 'Looking for imported sessions that duplicate tracked history...',
    progressMessage: (total) => `Checked ${total.toLocaleString()} duplicate pairs...`,
    completeMessage: (_total, details) => `Completed! ${details}`,
    resultMessage: (_total, details) => details,
    failurePrefix: 'Import duplicate cleanup skipped',
    totalCountsUpdates: false,
    walk: (onBatch, onCommit) => runImportDuplicateCleanupWalk({ onBatch, onCommit }),
  });
}

/**
 * Link orphaned imported Plex sessions to canonical media by provider id and by
 * the Plex guid Tautulli recorded. Runs from Settings > Jobs and after Plex
 * library syncs until its link state is done.
 */
export async function runImportedHistoryLinking(
  job: Job<MaintenanceJobData>,
  deps: ImportedHistoryLinkDeps
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'link_imported_history',
    startMessage: 'Linking imported Plex history to library media...',
    progressMessage: (total) => `Linked ${total.toLocaleString()} imported plays...`,
    completeMessage: (_total, details) => `Completed! ${details}`,
    resultMessage: (_total, details) => details,
    failurePrefix: 'Imported history linking skipped',
    totalCountsUpdates: true,
    writes: IMPORTED_HISTORY_LINK_WRITES,
    walk: (onBatch, onCommit) => runImportedHistoryLinkingWalk({ ...deps, onBatch, onCommit }),
  });
}

/**
 * Shared tail of the maintenance jobs that walk the sessions hypertable: runs
 * the walk with sessions compression paused, publishes progress and extends
 * the job lock after every batch, refreshes the continuous aggregates from the
 * earliest committed started_at, and fails the job if any range or refresh
 * batch was skipped.
 *
 * The walk reports each committed batch's oldest started_at through onCommit,
 * so a walk that throws after committing still gets its refresh before the
 * job fails. Only a lost lock skips it: another worker may already own the job.
 */
export async function runSessionMaintenanceWalk(
  job: Job<MaintenanceJobData>,
  opts: {
    type: MaintenanceJobType;
    startMessage: string;
    progressMessage: (total: number) => string;
    completeMessage: (total: number, details: string) => string;
    resultMessage: (total: number, details: string) => string;
    failurePrefix: string;
    /** False when the running total counts rows looked at, not rows changed. */
    totalCountsUpdates: boolean;
    /** The sessions columns the walk changes; only continuous aggregates reading one are refreshed. Absent means all. */
    writes?: string[];
    /** Sleep after every batch, so a single-core Postgres can serve the poller between them. */
    batchPauseMs?: number;
    walk: (
      onBatch: (
        total: number,
        counts?: { updated: number; skipped: number; errors: number }
      ) => Promise<void>,
      onCommit: (oldest: Date | null) => void
    ) => Promise<{
      total: number;
      failedRanges: string[];
      details: string;
      /** Rows looked at, when that differs from total */
      processed?: number;
      skipped?: number;
      errors?: number;
    }>;
  }
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  activeJobProgress = {
    type: opts.type,
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: opts.startMessage,
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  let lastLockExtension = Date.now();
  let lockLost = false;
  let earliest: Date | null = null;

  const extendLock = async () => {
    try {
      await extendJobLock(job);
    } catch (err) {
      lockLost = true;
      throw err;
    }
  };

  const refreshFrom = async (start: Date): Promise<string[]> => {
    // A full-history walk hands back a multi-year window, so refresh it in
    // batches rather than one CALL per aggregate that would outlive the job
    // lock. safeFullRefreshAggregate's onProgress is sync-typed, so a
    // lock-loss rejection can't be awaited in place - capture it and rethrow
    // once the loop returns (same shape as processRebuildTimescaleViewsJob).
    let lockLostMessage: string | null = null;
    const refreshEnd = new Date();
    // Catalog-driven, not the static aggregate list: getTimescaleStatus reads
    // the continuous-aggregate catalog filtered to the sessions hypertable, so
    // this skips cleanly on plain postgres and never refreshes aggregates that
    // don't exist or belong to library_snapshots (the job only writes sessions
    // rows). It's the same call the stats routes and the health tick gate on.
    const timescale = await getTimescaleStatus();
    let readers: string[] | null = null;
    if (opts.writes && timescale.extensionInstalled) {
      readers = await aggregatesReadingSessionColumns(opts.writes).catch((err: unknown) => {
        console.error(`[${opts.type}] Aggregate lookup failed, refreshing every aggregate:`, err);
        return null;
      });
    }
    const aggregates = (timescale.extensionInstalled ? timescale.continuousAggregates : []).filter(
      (name) => !readers || readers.includes(name)
    );
    const refreshFailures: FailedRefreshBatch[] = [];

    for (const aggregate of aggregates) {
      // Bail the moment the lock is gone - refreshing the remaining aggregates
      // would be minutes of work another worker may already be redoing.
      if (lockLostMessage) break;
      const failures = await safeFullRefreshAggregate(aggregate, start, refreshEnd, {
        onProgress: () => {
          if (Date.now() - lastLockExtension > LOCK_EXTENSION_INTERVAL) {
            extendLock().catch((err: unknown) => {
              lockLostMessage = err instanceof Error ? err.message : String(err);
            });
            lastLockExtension = Date.now();
          }
        },
      });
      refreshFailures.push(...failures);
    }

    if (lockLostMessage) {
      throw new Error(lockLostMessage);
    }
    return refreshFailures.map((f) => `refresh ${f.aggregate} [${f.startDate} → ${f.endDate}]`);
  };

  try {
    await publishProgress();

    let walked: Awaited<ReturnType<typeof opts.walk>>;
    try {
      // Ordering is load-bearing: the walk must read its chunk list inside the
      // pause, or a chunk compressed in between would escape its window bounds.
      walked = await withSessionsCompressionPaused(() =>
        opts.walk(
          async (runningTotal, counts) => {
            if (activeJobProgress) {
              activeJobProgress.processedRecords = runningTotal;
              if (opts.totalCountsUpdates) activeJobProgress.updatedRecords = runningTotal;
              if (counts) {
                activeJobProgress.updatedRecords = counts.updated;
                activeJobProgress.skippedRecords = counts.skipped;
                activeJobProgress.errorRecords = counts.errors;
              }
              activeJobProgress.message = opts.progressMessage(runningTotal);
              await publishProgress();
            }
            await job.updateProgress(runningTotal);
            if (Date.now() - lastLockExtension > LOCK_EXTENSION_INTERVAL) {
              await extendLock();
              lastLockExtension = Date.now();
            }
            await new Promise((resolve) =>
              setTimeout(resolve, opts.batchPauseMs ?? WALK_BATCH_PAUSE_MS)
            );
          },
          (oldest) => {
            if (oldest && (!earliest || oldest < earliest)) earliest = oldest;
          }
        )
      );
    } catch (walkError) {
      if (earliest && !lockLost) {
        try {
          const refreshFailures = await refreshFrom(earliest);
          if (refreshFailures.length > 0) {
            console.error(
              `[${opts.type}] Refresh after the failed walk skipped: ${refreshFailures.join(', ')}`
            );
          }
        } catch (refreshError) {
          console.error(`[${opts.type}] Refresh after the failed walk failed:`, refreshError);
        }
      }
      throw walkError;
    }
    const { total, failedRanges, details } = walked;

    const allFailures = [...failedRanges];
    if (earliest) {
      allFailures.push(...(await refreshFrom(earliest)));
    }

    // Fail-closed like every other handler in this file: skipped ranges and
    // failed refresh batches must surface as a failed job, but only after the
    // successful ranges' work (including the refresh above) has landed. Not
    // retried: a retry re-walks from the newest chunk and re-refreshes, only
    // to fail on the same ranges.
    if (allFailures.length > 0) {
      const shown = allFailures.slice(0, 5).join(', ');
      const more = allFailures.length > 5 ? ` … and ${allFailures.length - 5} more` : '';
      throw new UnrecoverableError(
        `${opts.failurePrefix} ${allFailures.length} range(s)/refresh batch(es): ${shown}${more}`
      );
    }

    const durationMs = Date.now() - startTime;
    if (activeJobProgress) {
      activeJobProgress.status = 'complete';
      activeJobProgress.message = `${opts.completeMessage(total, details)} in ${Math.round(durationMs / 1000)}s`;
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
      activeJobProgress = null;
    }

    return {
      success: true,
      type: opts.type,
      processed: walked.processed ?? total,
      updated: total,
      skipped: walked.skipped ?? 0,
      errors: walked.errors ?? 0,
      durationMs,
      message: opts.resultMessage(total, details),
    };
  } catch (error) {
    if (activeJobProgress) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = error instanceof Error ? error.message : 'Unknown error';
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  }
}

/**
 * Normalize codec names to uppercase in historical sessions
 *
 * Converts codec values (source_video_codec, source_audio_codec, stream_video_codec,
 * stream_audio_codec) to uppercase for consistency. This fixes data imported before
 * the Tautulli enrichment was updated to uppercase codecs.
 */
export async function processNormalizeCodecsJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'normalize_codecs',
    startMessage: 'Normalizing codec names...',
    progressMessage: (total) => `Normalized ${total.toLocaleString()} sessions...`,
    completeMessage: (total) => `Completed! Normalized ${total.toLocaleString()} codec values`,
    resultMessage: (total) => `Normalized ${total.toLocaleString()} codec values to uppercase`,
    failurePrefix: 'Codec normalization skipped',
    totalCountsUpdates: true,
    walk: (onBatch) => walkNormalizeCodecs({ onBatch }),
  });
}

/**
 * Recompute session resolution labels from stored source dimensions
 *
 * Sessions ingested before the resolution classifier fix could have `quality`
 * stamped wrong by the old strict width/height cutoffs (e.g. 1916x1036 landed
 * on "720p" instead of "1080p") or by the Jellyfin/Emby width-only bug on
 * non-16:9 content. source_video_width/source_video_height were always stored
 * alongside the label, so this recomputes quality from those dimensions using
 * the shared dimension ladder and updates only rows where the label changes.
 *
 * Rows with no source dimensions are left untouched - the stored label,
 * whatever produced it, is the best information left for them.
 *
 * library_items has no raw width/height columns to recompute from (Plex sends
 * its own correct label directly; Jellyfin/Emby library sync only ever stored
 * the computed label). Those rows self-correct the next time a full library
 * sync runs, now that jellyfinEmbyParser.ts uses the fixed classifier.
 *
 * Exported for direct integration testing (see normalizeResolutions.integration.test.ts).
 */
export async function processNormalizeResolutionsJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  return runSessionMaintenanceWalk(job, {
    type: 'normalize_resolutions',
    startMessage: 'Checking sessions with source dimensions...',
    progressMessage: (total) => `Checked ${total.toLocaleString()} sessions...`,
    completeMessage: (total) => `Completed! Relabeled ${total.toLocaleString()} sessions`,
    resultMessage: (total) => `Relabeled ${total.toLocaleString()} session resolutions`,
    failurePrefix: 'Resolution normalization skipped',
    totalCountsUpdates: false,
    walk: (onBatch) => walkNormalizeResolutions({ onBatch }),
  });
}

/**
 * Backfill joinedAt and lastActivityAt for server_users from session history
 *
 * Sets:
 * - joinedAt: Earliest session start time for each user (if currently NULL)
 * - lastActivityAt: Most recent session start time for each user (always updates)
 *
 * This fixes users who were synced before Tracearr tracked activity timestamps,
 * or where imports didn't populate these fields.
 */
async function processBackfillUserDatesJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  // Initialize progress
  activeJobProgress = {
    type: 'backfill_user_dates',
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Counting users needing backfill...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();

    // Count users that have sessions but missing dates
    const [countResult] = await db
      .select({ count: sql<number>`count(DISTINCT ${serverUsers.id})::int` })
      .from(serverUsers)
      .innerJoin(sessions, eq(sessions.serverUserId, serverUsers.id))
      .where(or(sql`${serverUsers.joinedAt} IS NULL`, sql`${serverUsers.lastActivityAt} IS NULL`));

    const totalRecords = countResult?.count ?? 0;
    activeJobProgress.totalRecords = totalRecords;

    if (totalRecords === 0) {
      activeJobProgress.status = 'complete';
      activeJobProgress.message = 'All users already have activity dates populated';
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
      activeJobProgress = null;

      return {
        success: true,
        type: 'backfill_user_dates',
        processed: 0,
        updated: 0,
        skipped: 0,
        errors: 0,
        durationMs: Date.now() - startTime,
        message: 'All users already have activity dates populated',
      };
    }

    activeJobProgress.message = `Backfilling dates for ${totalRecords.toLocaleString()} users...`;
    await publishProgress();

    let joinedAtUpdated = 0;
    let lastActivityUpdated = 0;
    let totalErrors = 0;

    // Step 1: Update joinedAt to earliest session for users with NULL joinedAt
    activeJobProgress.message = 'Setting joinedAt from earliest sessions...';
    await publishProgress();

    try {
      const joinedResult = await db.execute(sql`
        UPDATE server_users su
        SET joined_at = earliest.min_started
        FROM (
          SELECT server_user_id, MIN(started_at) as min_started
          FROM sessions
          GROUP BY server_user_id
        ) earliest
        WHERE su.id = earliest.server_user_id
          AND su.joined_at IS NULL
      `);
      joinedAtUpdated = Number(joinedResult.rowCount ?? 0);
      // Nothing recomputes users.first_joined_at / last_activity_at off a bulk
      // account rewrite, so the identity rollups follow each step explicitly.
      await recomputeAllIdentityDates();
    } catch (error) {
      console.error('[Maintenance] Error updating joinedAt:', error);
      totalErrors++;
    }

    activeJobProgress.processedRecords = joinedAtUpdated;
    activeJobProgress.message = `Updated joinedAt for ${joinedAtUpdated} users. Now updating lastActivityAt...`;
    await job.updateProgress(50);
    await publishProgress();

    // Extend locks after first bulk update - these can take time on large databases
    await extendLocks(job);

    // Step 2: Update lastActivityAt to most recent session for all users with sessions
    // We update even if not NULL to ensure it's the most recent activity
    try {
      const activityResult = await db.execute(sql`
        UPDATE server_users su
        SET last_activity_at = latest.max_started
        FROM (
          SELECT server_user_id, MAX(started_at) as max_started
          FROM sessions
          GROUP BY server_user_id
        ) latest
        WHERE su.id = latest.server_user_id
          AND (su.last_activity_at IS NULL OR su.last_activity_at < latest.max_started)
      `);
      lastActivityUpdated = Number(activityResult.rowCount ?? 0);
      await recomputeAllIdentityDates();
    } catch (error) {
      console.error('[Maintenance] Error updating lastActivityAt:', error);
      totalErrors++;
    }

    // Extend locks after second bulk update
    await extendLocks(job);

    const totalUpdated = joinedAtUpdated + lastActivityUpdated;
    const durationMs = Date.now() - startTime;

    activeJobProgress.status = 'complete';
    activeJobProgress.processedRecords = totalRecords;
    activeJobProgress.updatedRecords = totalUpdated;
    activeJobProgress.errorRecords = totalErrors;
    activeJobProgress.message = `Completed! Updated joinedAt for ${joinedAtUpdated} users, lastActivityAt for ${lastActivityUpdated} users in ${Math.round(durationMs / 1000)}s`;
    activeJobProgress.completedAt = new Date().toISOString();
    await job.updateProgress(100);
    await publishProgress();

    activeJobProgress = null;

    return {
      success: true,
      type: 'backfill_user_dates',
      processed: totalRecords,
      updated: totalUpdated,
      skipped: 0,
      errors: totalErrors,
      durationMs,
      message: `Updated joinedAt for ${joinedAtUpdated} users, lastActivityAt for ${lastActivityUpdated} users`,
    };
  } catch (error) {
    if (activeJobProgress) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = error instanceof Error ? error.message : 'Unknown error';
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  }
}

type LibraryBackfillSpan = {
  server_id: string;
  library_id: string;
  start_date: string;
  end_date: string;
  item_count: string;
};

/**
 * Every server+library with its backfill date range. Only items with a valid
 * file_size count (consistent with INVALID_SNAPSHOT_CONDITION, which deletes
 * snapshots with total_size=0); otherwise backfill would create snapshots for
 * items without file_size, cleanup would delete them, and the next check would
 * trigger backfill again.
 */
export async function libraryBackfillSpans(): Promise<LibraryBackfillSpan[]> {
  const result = await db.execute(sql`
    SELECT
      server_id,
      library_id,
      ${flooredLibraryDay(sql`MIN(created_at)::date`)} AS start_date,
      CURRENT_DATE AS end_date,
      COUNT(*) AS item_count
    FROM library_items
    WHERE created_at IS NOT NULL
      AND removed_at IS NULL
      AND ${VALID_LIBRARY_ITEM_CONDITION}
    GROUP BY server_id, library_id
  `);
  return result.rows as LibraryBackfillSpan[];
}

/**
 * Backfill library snapshots from library_items.created_at
 *
 * Creates historical snapshots by reconstructing library state over time using
 * cumulative window functions on item creation dates. This enables proper
 * deletion/upgrade tracking in charts by preserving historical state.
 *
 * OPTIMIZED: Single-pass algorithm (O(n) instead of O(n²))
 *
 * This maintains batch INSERTs for lock management while eliminating redundant
 * cumulative recalculations that previously made each batch scan the entire history.
 *
 * Exported for direct integration testing (see maintenanceQueueRecovery.integration.test.ts) -
 * calling it directly, rather than through the queue, lets a test run two
 * invocations genuinely concurrently instead of serialized by the worker's
 * concurrency: 1 setting.
 */
export async function processBackfillLibrarySnapshotsJob(
  job: Job<MaintenanceJobData>,
  onLibraryFailed?: (library: string) => void
): Promise<MaintenanceJobResult> {
  const startTime = job.data.backfillResume?.startedAt ?? Date.now();
  const pubSubService = getPubSubService();

  // Batch size in days to avoid exhausting PostgreSQL's lock table
  // TimescaleDB hypertables create locks per chunk, so large date ranges
  // spanning many chunks can hit max_locks_per_transaction limits
  const BATCH_SIZE_DAYS = 90;
  const HIGH_QUALITY_RANK = RESOLUTION_TIERS['1080p'];

  // Refreshing the days this fills needs the raw rows of every library, which the retention policy
  // must not drop meanwhile
  const keepsHistory = (await getTimescaleStatus()).extensionInstalled;
  // The normalization works out the days of libraries the server still has anew
  const regenerates = job.data.type === 'normalize_library_snapshots';
  if (keepsHistory && (await isStartupRebuildingLibraryStats())) {
    return completeWithNothingToDo('backfill_library_snapshots', LIBRARY_STATS_BUSY);
  }
  if (keepsHistory) backfillsKeepingHistory++;
  let everyDaySaved = false;
  let cleanup: { release: () => Promise<void> } | undefined;

  // Initialize progress
  activeJobProgress = {
    type: 'backfill_library_snapshots',
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Analyzing libraries...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();

    const restoreFrom = async (day: string) => {
      if (!keepsHistory || regenerates) return;
      await restoreExpiredSnapshots(new Date(day), () => extendLocks(job));
    };
    if (keepsHistory) cleanup = await holdLibrarySnapshotRetentionOff();

    const resume = job.data.backfillResume;
    if (resume) {
      await restoreFrom(resume.refreshFrom);
      const { result, saved } = await refreshBackfilledSnapshots(
        job,
        resume,
        resume,
        startTime,
        publishProgress
      );
      everyDaySaved = saved;
      return result;
    }

    // Extend locks before initial scan - can be slow on large libraries
    await extendLocks(job);

    const libraries = await libraryBackfillSpans();

    if (libraries.length === 0) {
      if (activeJobProgress) {
        activeJobProgress.status = 'complete';
        activeJobProgress.message = 'No libraries with valid items found to backfill';
        activeJobProgress.completedAt = new Date().toISOString();
        await publishProgress();
        activeJobProgress = null;
      }

      everyDaySaved = true;
      return {
        success: true,
        type: 'backfill_library_snapshots',
        processed: 0,
        updated: 0,
        skipped: 0,
        errors: 0,
        durationMs: Date.now() - startTime,
        message: 'No libraries with valid items found to backfill',
      };
    }

    // Null check: activeJobProgress can be null if job stalled and retry completed
    if (activeJobProgress) {
      activeJobProgress.totalRecords = libraries.length;
      activeJobProgress.message = `Processing ${libraries.length} libraries...`;
      await publishProgress();
    }

    // Extend locks before starting the long processing loop
    await extendLocks(job);

    const [earliest] = libraries.map((lib) => lib.start_date).sort();
    if (earliest) await restoreFrom(earliest);

    let totalProcessed = 0;
    let totalSnapshotsCreated = 0;
    let totalErrors = 0;

    for (const lib of libraries) {
      const heldByServer = libraries
        .filter((other) => other.server_id === lib.server_id)
        .map((other) => other.library_id);
      try {
        // Calculate date range for this library
        const libStartDate = new Date(lib.start_date);
        const libEndDate = new Date(lib.end_date);
        const libStartStr = lib.start_date;
        const libEndStr = libEndDate.toISOString().split('T')[0];
        let librarySnapshotsCreated = 0;

        // Extend locks before the pre-computation phase
        await extendLocks(job);

        // Wrap all temp table operations in a single transaction to ensure
        // the temp table is visible across all queries on the same connection
        await db.transaction(async (tx) => {
          // PHASE 1: Pre-compute cumulative data ONCE for the entire library
          // Drop and recreate temp table for each library
          await tx.execute(sql`DROP TABLE IF EXISTS backfill_cumulative`);
          await tx.execute(sql`
            CREATE TEMP TABLE backfill_cumulative (
              day date PRIMARY KEY,
              item_count int,
              total_size bigint,
              movie_count int,
              episode_count int,
              season_count int,
              show_count int,
              music_count int,
              ${perResolutionBucket((bucket) => `count_${bucket} int`)},
              hevc_count int,
              h264_count int,
              av1_count int,
              count_high_quality int,
              version_count int
            )
          `);

          // Single scan of library_items + single window function pass
          // This replaces the O(n²) approach where each batch rescanned the entire history
          await tx.execute(sql`
            INSERT INTO backfill_cumulative
            WITH item_rollup AS (
              -- One row per item with per-version bucket membership. Buckets
              -- are overlapping (a 4K+1080p title lands in both), matching
              -- the live snapshot writer. Versions are dated by the item's
              -- created_at: late-added versions are misdated, an accepted
              -- limit of reconstruction.
              SELECT
                li.id,
                ${flooredLibraryDay(sql`DATE(li.created_at)`)} AS day,
                li.file_size,
                li.media_type,
                ${bucketMembershipColumns('v.video_resolution')},
                BOOL_OR(${resolutionRankSql('v.video_resolution')} >= ${HIGH_QUALITY_RANK}) AS high_quality,
                BOOL_OR(v.video_codec IN ('hevc', 'h265', 'x265', 'HEVC', 'H265', 'X265')) AS has_hevc,
                BOOL_OR(v.video_codec IN ('h264', 'avc', 'x264', 'H264', 'AVC', 'X264')) AS has_h264,
                BOOL_OR(v.video_codec IN ('av1', 'AV1')) AS has_av1,
                COUNT(v.id) AS version_cnt
              FROM library_items li
              LEFT JOIN library_item_versions v
                ON v.library_item_id = li.id AND v.removed_at IS NULL
              WHERE li.server_id = ${lib.server_id}::uuid
                AND li.library_id = ${lib.library_id}
                AND li.removed_at IS NULL
                AND ${validLibraryItemCondition('li')}
              GROUP BY li.id
            ),
            daily_additions AS (
              SELECT
                day,
                COUNT(*) AS items,
                SUM(file_size) AS size,
                COUNT(*) FILTER (WHERE media_type = 'movie') AS movies,
                COUNT(*) FILTER (WHERE media_type = 'episode') AS episodes,
                COUNT(*) FILTER (WHERE media_type = 'season') AS seasons,
                COUNT(*) FILTER (WHERE media_type = 'show') AS shows,
                COUNT(*) FILTER (WHERE media_type IN ('artist', 'album', 'track')) AS music,
                ${perResolutionBucket((bucket) => `COUNT(*) FILTER (WHERE has_${bucket}) AS count_${bucket}`)},
                COUNT(*) FILTER (WHERE has_hevc) AS hevc,
                COUNT(*) FILTER (WHERE has_h264) AS h264,
                COUNT(*) FILTER (WHERE has_av1) AS av1,
                COUNT(*) FILTER (WHERE high_quality) AS chq,
                SUM(version_cnt) AS vcnt
              FROM item_rollup
              GROUP BY day
            ),
            date_range AS (
              -- Generate complete date series from first item to today
              SELECT d::date AS day FROM generate_series(
                ${libStartStr}::date, ${libEndStr}::date, '1 day'
              ) d
            ),
            filled AS (
              -- Fill in zeros for days with no additions
              SELECT dr.day,
                COALESCE(da.items, 0) AS items, COALESCE(da.size, 0) AS size,
                COALESCE(da.movies, 0) AS movies, COALESCE(da.episodes, 0) AS episodes,
                COALESCE(da.seasons, 0) AS seasons, COALESCE(da.shows, 0) AS shows,
                COALESCE(da.music, 0) AS music,
                ${perResolutionBucket((bucket) => `COALESCE(da.count_${bucket}, 0) AS count_${bucket}`)},
                COALESCE(da.hevc, 0) AS hevc, COALESCE(da.h264, 0) AS h264,
                COALESCE(da.av1, 0) AS av1,
                COALESCE(da.chq, 0) AS chq, COALESCE(da.vcnt, 0) AS vcnt
              FROM date_range dr
              LEFT JOIN daily_additions da ON da.day = dr.day
            ),
            cumulative AS (
              -- Single window function pass over entire date range
              SELECT
                f.day,
                SUM(items) OVER w AS item_count,
                SUM(size) OVER w AS total_size,
                SUM(movies) OVER w AS movie_count,
                SUM(episodes) OVER w AS episode_count,
                SUM(seasons) OVER w AS season_count,
                SUM(shows) OVER w AS show_count,
                SUM(music) OVER w AS music_count,
                ${perResolutionBucket((bucket) => `SUM(count_${bucket}) OVER w AS count_${bucket}`)},
                SUM(hevc) OVER w AS hevc_count,
                SUM(h264) OVER w AS h264_count,
                SUM(av1) OVER w AS av1_count,
                SUM(chq) OVER w AS count_high_quality,
                SUM(vcnt) OVER w AS version_count
              FROM filled f
              WINDOW w AS (ORDER BY day ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
            )
            SELECT
              day,
              item_count::int,
              total_size::bigint,
              movie_count::int,
              episode_count::int,
              season_count::int,
              show_count::int,
              music_count::int,
              ${perResolutionBucket((bucket) => `count_${bucket}::int`)},
              hevc_count::int,
              h264_count::int,
              av1_count::int,
              count_high_quality::int,
              version_count::int
            FROM cumulative
            -- Only include days with actual content (prevents empty leading snapshots)
            WHERE item_count > 0 AND total_size > 0
          `);

          // Extend locks after pre-computation
          await extendLocks(job);

          // Batch INSERT from pre-computed temp table
          // Each batch is now a simple SELECT from the temp table
          let batchStart = libStartDate;
          while (batchStart <= libEndDate) {
            const batchEnd = new Date(batchStart);
            batchEnd.setDate(batchEnd.getDate() + BATCH_SIZE_DAYS - 1);
            if (batchEnd > libEndDate) {
              batchEnd.setTime(libEndDate.getTime());
            }

            const batchStartStr = batchStart.toISOString().split('T')[0];
            const batchEndStr = batchEnd.toISOString().split('T')[0];

            // Extend locks before each batch INSERT
            await extendLocks(job);

            // Only days nobody saw: a day this library already has, or one the server has
            // for a library deleted since, which may be this one under its old id. Timestamp
            // bounds, as dates would have every chunk of every year planned for each batch
            const result = await tx.execute(sql`
              WITH seen_days AS (
                SELECT DISTINCT (snapshot_time AT TIME ZONE 'UTC')::date AS day
                FROM library_snapshots
                WHERE server_id = ${lib.server_id}::uuid
                  AND snapshot_time >= ${`${batchStartStr}T00:00:00Z`}::timestamptz
                  AND snapshot_time < ${`${batchEndStr}T00:00:00Z`}::timestamptz + INTERVAL '1 day'
                  AND (library_id = ${lib.library_id} OR library_id NOT IN ${heldByServer})
                ${
                  keepsHistory && regenerates
                    ? sql`UNION (SELECT (day AT TIME ZONE 'UTC')::date FROM library_stats_daily
                        WHERE server_id = ${lib.server_id}::uuid
                          AND day >= ${`${batchStartStr}T00:00:00Z`}::timestamptz
                          AND day < ${`${batchEndStr}T00:00:00Z`}::timestamptz + INTERVAL '1 day'
                          AND library_id NOT IN ${heldByServer}
                        EXCEPT SELECT (day AT TIME ZONE 'UTC')::date FROM library_stats_daily
                        WHERE server_id = ${lib.server_id}::uuid AND library_id = ${lib.library_id})`
                    : sql``
                }
              )
              INSERT INTO library_snapshots (
                server_id, library_id, snapshot_time,
                item_count, total_size,
                movie_count, episode_count, season_count, show_count, music_count,
                ${perResolutionBucket((bucket) => `count_${bucket}`)},
                hevc_count, h264_count, av1_count,
                count_high_quality, version_count
              )
              SELECT
                ${lib.server_id}::uuid,
                ${lib.library_id},
                (bc.day + INTERVAL '23 hours 59 minutes 59 seconds') AT TIME ZONE 'UTC',
                bc.item_count,
                bc.total_size,
                bc.movie_count,
                bc.episode_count,
                bc.season_count,
                bc.show_count,
                bc.music_count,
                ${perResolutionBucket((bucket) => `bc.count_${bucket}`)},
                bc.hevc_count,
                bc.h264_count,
                bc.av1_count,
                bc.count_high_quality,
                bc.version_count
              FROM backfill_cumulative bc
              WHERE bc.day >= ${batchStartStr}::date
                AND bc.day <= ${batchEndStr}::date
                AND bc.day NOT IN (SELECT day FROM seen_days)
              -- Idempotent and safe under concurrent runs: the unique index on
              -- (server_id, library_id, snapshot_time) makes this atomic at the
              -- database level, unlike the old WHERE NOT EXISTS check/insert
              -- which raced a concurrent run between its own check and insert.
              ON CONFLICT (server_id, library_id, snapshot_time) DO NOTHING
            `);

            librarySnapshotsCreated += Number(result.rowCount ?? 0);

            // Extend locks after each batch
            await extendLocks(job);

            // Move to next batch
            batchStart = new Date(batchEnd);
            batchStart.setDate(batchStart.getDate() + 1);
          }
        });

        totalSnapshotsCreated += librarySnapshotsCreated;
        totalProcessed++;

        // Null check: activeJobProgress can be null if job stalled and retry completed
        if (activeJobProgress) {
          activeJobProgress.processedRecords = totalProcessed;
          activeJobProgress.updatedRecords = totalSnapshotsCreated;
          activeJobProgress.message = `Processed ${totalProcessed} of ${libraries.length} libraries (${totalSnapshotsCreated} snapshots created)...`;
        }

        const percent = Math.round((totalProcessed / libraries.length) * 100);
        await job.updateProgress(percent);
        await publishProgress();

        // Extend locks after each library as well
        await extendLocks(job);
      } catch (error) {
        console.error(
          `[Maintenance] Error processing library ${lib.server_id}/${lib.library_id}:`,
          error
        );
        totalErrors++;
        onLibraryFailed?.(`${lib.server_id}/${lib.library_id}`);
        // Null check: activeJobProgress can be null if job stalled and retry completed
        if (activeJobProgress) {
          activeJobProgress.errorRecords = totalErrors;
        }
      }
    }

    // Clean up invalid snapshots in batches to avoid lock exhaustion
    // See snapshotValidation.ts for the definition: snapshots need both items AND size
    // Note: With the VALID_LIBRARY_ITEM_CONDITION filter, this should rarely find anything
    if (activeJobProgress) {
      activeJobProgress.message = 'Cleaning up invalid snapshots...';
    }
    await publishProgress();

    let totalCleanedUp = 0;
    const CLEANUP_BATCH_SIZE = 1000;

    try {
      let cleanupBatchCount: number;
      do {
        const cleanupResult = await db.execute(sql`
          DELETE FROM library_snapshots
          WHERE id IN (
            SELECT id FROM library_snapshots
            WHERE ${INVALID_SNAPSHOT_CONDITION}
            LIMIT ${CLEANUP_BATCH_SIZE}
          )
        `);
        cleanupBatchCount = Number(cleanupResult.rowCount ?? 0);
        totalCleanedUp += cleanupBatchCount;

        if (cleanupBatchCount > 0 && activeJobProgress) {
          activeJobProgress.skippedRecords = totalCleanedUp;
          await publishProgress();
        }
      } while (cleanupBatchCount === CLEANUP_BATCH_SIZE);

      if (totalCleanedUp > 0) {
        console.log(`[Maintenance] Cleaned up ${totalCleanedUp} invalid snapshots`);
      }
    } catch (error) {
      // Don't fail the entire job if cleanup fails - the backfill succeeded
      // and cleanup can be retried on the next run
      console.error('[Maintenance] Error during snapshot cleanup:', error);
    }

    // Get the earliest snapshot date to refresh from
    const earliestResult = await db.execute(sql`
      SELECT MIN(snapshot_time)::date AS earliest FROM library_snapshots
    `);
    const earliestDate = (earliestResult.rows[0] as { earliest: string | null })?.earliest;

    const { result, saved } = await refreshBackfilledSnapshots(
      job,
      {
        processed: totalProcessed,
        created: totalSnapshotsCreated,
        cleanedUp: totalCleanedUp,
        errors: totalErrors,
      },
      earliestDate ? { earliest: earliestDate, refreshFrom: earliestDate } : null,
      startTime,
      publishProgress
    );
    everyDaySaved = saved;
    return result;
  } catch (error) {
    if (error instanceof DelayedError) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isCorruptedChunk = errorMessage.includes('pg_attribute catalog is missing');

    if (activeJobProgress && !(error instanceof LibraryHistoryBusyError)) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = isCorruptedChunk
        ? 'Database has corrupted compressed chunks. Go to Settings > Jobs and run "Repair Corrupted Chunks" first, then retry this job.'
        : errorMessage;
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  } finally {
    await cleanup?.release();
    // A run that failed or stepped aside comes back for its raw snapshots, and one that lost its
    // job lock already has a replacement working from them. enqueueLibraryHistoryTrimIfNeeded
    // resumes the policy where no run gets to.
    if (keepsHistory && --backfillsKeepingHistory === 0 && everyDaySaved) {
      const holdsLock = await extendJobLock(job).then(
        () => true,
        () => false
      );
      if (holdsLock) await scheduleLibrarySnapshotRetention(true);
    }
  }
}

/**
 * Refreshes library_stats_daily over the backfilled span. Between refresh batches the lock goes
 * to an import that is waiting for it: the job saves where it stopped, steps back for longer than
 * the import takes to try again, and resumes from there. Every run refreshes at least one batch.
 * `saved` is false when a batch failed and raw snapshots are still all there is of some days.
 */
async function refreshBackfilledSnapshots(
  job: Job<MaintenanceJobData>,
  counts: SnapshotBackfillCounts,
  span: { earliest: string; refreshFrom: string } | null,
  startTime: number,
  publishProgress: () => Promise<void>
): Promise<{ result: MaintenanceJobResult; saved: boolean }> {
  let saved = true;
  const { processed, created, cleanedUp, errors } = counts;
  if (activeJobProgress) {
    activeJobProgress.message = 'Refreshing library_stats_daily continuous aggregate...';
    await publishProgress();
  }

  if (span) {
    // Batched, never one CALL over the whole span: a backfill reaching
    // years back makes a single-call refresh materialize the entire range
    // in one transaction, which can OOM postgres on memory-limited
    // containers - and the crash loop re-triggers this very job through
    // the gap check. A failed batch (such as one that overlaps the policy
    // refresh) ends it and is logged, not fatal: a later check stores the rest.
    let refreshLockExtension = Date.now();
    let jobLockHeld: Promise<void> = Promise.resolve();
    let refreshedTo = span.refreshFrom;
    let importWaiting = false;
    const regenerates = job.data.type === 'normalize_library_snapshots';
    const refreshFailures = await refreshLibraryAggregates(new Date(span.refreshFrom), new Date(), {
      // Nothing reads content_quality_daily, so only the normalization brings it along
      views: regenerates ? undefined : ['library_stats_daily'],
      regenerated: regenerates,
      onProgress: (progress) => {
        refreshedTo = progress.currentBatchEnd;
        if (Date.now() - refreshLockExtension > LOCK_EXTENSION_INTERVAL) {
          refreshLockExtension = Date.now();
          jobLockHeld = extendJobLock(job);
          jobLockHeld.catch(() => undefined);
          void extendHeavyOpsLock(job.id!);
        }
      },
      pauseWhen: async () => {
        // A run that took over may finish first, and the raw snapshots go once it has
        await jobLockHeld;
        // Only the backfill job yields: the snapshot normalization runs this refresh as its tail
        if (job.data.type !== 'backfill_library_snapshots') return false;
        return (importWaiting = await isImportWaiting());
      },
    });
    if (refreshFailures.length > 0) {
      if (regenerates) {
        throw new Error('The regenerated library history could not be refreshed');
      }
      // A batch also fails when the refresh policy or another fill has its days at that moment
      saved = !(await hasUnsavedLibraryHistory());
      console.warn(
        `[Maintenance] ${refreshFailures.length} aggregate refresh batch(es) failed; ${saved ? 'every expired day is stored' : 'raw snapshots are kept until a later refresh'}`
      );
    }

    if (importWaiting) {
      await checkpoint(job, {
        backfillResume: { ...counts, ...span, refreshFrom: refreshedTo, startedAt: startTime },
      });
      console.log(`[Maintenance] Job ${job.id} steps aside for a waiting import at ${refreshedTo}`);
      activeJobProgress = null;
      await yieldJob(job, job.token, HEAVY_OPS_WAIT_INTERVAL_MS * 2);
    }

    // Verify the refresh succeeded by checking aggregate has data
    const verifyResult = await db.execute(sql`
      SELECT COUNT(*)::int as count FROM library_stats_daily
      WHERE day >= ${span.earliest}::date
    `);
    const aggregateCount = (verifyResult.rows[0] as { count: number })?.count ?? 0;

    if (aggregateCount === 0 && created > 0) {
      console.warn(
        `[Maintenance] Aggregate refresh may have failed - created ${created} snapshots but aggregate has no data from ${span.earliest}`
      );
    } else {
      console.log(
        `[Maintenance] Aggregate refresh verified - ${aggregateCount} days of data from ${span.earliest}`
      );
    }
  }

  const durationMs = Date.now() - startTime;
  const summary = `Created ${created.toLocaleString()} snapshots for ${processed} libraries${cleanedUp > 0 ? `, cleaned up ${cleanedUp} invalid` : ''}`;
  if (activeJobProgress) {
    activeJobProgress.status = 'complete';
    activeJobProgress.processedRecords = processed;
    activeJobProgress.skippedRecords = cleanedUp;
    activeJobProgress.message = `Completed! ${summary} in ${Math.round(durationMs / 1000)}s`;
    activeJobProgress.completedAt = new Date().toISOString();
    await publishProgress();
  }

  activeJobProgress = null;

  return {
    result: {
      success: true,
      type: 'backfill_library_snapshots',
      processed,
      updated: created,
      skipped: cleanedUp,
      errors,
      durationMs,
      message: summary,
    },
    saved,
  };
}

const LIBRARY_STATS_BUSY =
  'Library history is still being refreshed; old snapshots are kept until that is done';
const LIBRARY_HISTORY_RETRY_MS = 24 * 60 * 60 * 1000;
// After a rebuilt view differed from the one in use: trying again reads the whole history
let libraryHistoryRetryAt = 0;

async function extendLocks(job: Job<MaintenanceJobData>): Promise<void> {
  await extendJobLock(job);
  if (job.id) await extendHeavyOpsLock(job.id);
}

/**
 * Puts everything that only raw snapshots hold into library_stats_daily, finishing a rebuild of it
 * that stopped halfway. False when that cannot be done now, and then no raw snapshot may be
 * dropped.
 */
async function saveLibraryHistory(job: Job<MaintenanceJobData>): Promise<boolean> {
  if (!(await getTimescaleStatus()).extensionInstalled) return true;
  if (backfillsKeepingHistory > 0) return false;
  if (!(await hasUnsavedLibraryHistory())) return true;
  if (await isStartupRebuildingLibraryStats()) return false;

  const { failed, complete } = await refreshLibraryHistory({
    unstored: true,
    onStretch: () => extendLocks(job),
  });
  if (failed.length > 0) {
    throw new Error(`${failed.length} batch(es) of library history could not be refreshed`);
  }
  if (!complete) libraryHistoryRetryAt = Date.now() + LIBRARY_HISTORY_RETRY_MS;
  return complete;
}

/** Switches the cleanup of expired raw snapshots back on, unless something still needs them. */
async function resumeLibrarySnapshotCleanup(job: Job<MaintenanceJobData>): Promise<boolean> {
  if (!(await saveLibraryHistory(job))) return false;
  await dropExpiredLibrarySnapshots(() => extendLocks(job));
  await scheduleLibrarySnapshotRetention(true);
  return true;
}

/**
 * Drop sessions chunks that hold zero rows and are strictly older than the
 * compression window. Empty chunks still get seq-scanned by chain-grouping
 * history queries, so removing them cuts chunk fan-out. Conservative by
 * construction: the 7-day floor (matching the compression policy) never
 * touches the newest chunks still receiving writes.
 */
export async function dropEmptySessionsChunks(
  job: Job<MaintenanceJobData>
): Promise<{ dropped: number; errors: number }> {
  let dropped = 0;
  let errors = 0;

  const candidates = await db.execute(sql`
    SELECT chunk_schema, chunk_name, range_start, range_end
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'sessions'
      AND range_end < NOW() - INTERVAL '7 days'
    ORDER BY range_start
  `);

  const rows = candidates.rows as {
    chunk_schema: string;
    chunk_name: string;
    range_start: string;
    range_end: string;
  }[];

  const identRe = /^[a-zA-Z0-9_]+$/;

  for (const chunk of rows) {
    if (!identRe.test(chunk.chunk_schema) || !identRe.test(chunk.chunk_name)) {
      errors++;
      continue;
    }
    const chunkRel = `"${chunk.chunk_schema}"."${chunk.chunk_name}"`;

    try {
      // Lock, recheck, and drop in one transaction: an import racing this job
      // could otherwise insert into the chunk between the count and the drop.
      const outcome = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
        await tx.execute(sql.raw(`LOCK TABLE ${chunkRel} IN ACCESS EXCLUSIVE MODE`));
        const countResult = await tx.execute(sql.raw(`SELECT count(*)::int AS c FROM ${chunkRel}`));
        if (((countResult.rows[0] as { c: number })?.c ?? 0) > 0) return 'kept' as const;
        await tx.execute(sql`
          SELECT drop_chunks(
            'sessions',
            older_than => ${chunk.range_end}::timestamptz,
            newer_than => ${chunk.range_start}::timestamptz
          )
        `);
        return 'dropped' as const;
      });
      if (outcome === 'dropped') dropped++;
    } catch (err) {
      console.error('[Maintenance] Failed to drop empty sessions chunk:', err);
      errors++;
    }

    await extendLocks(job);
  }

  if (dropped > 0) invalidateTimescaleStatusCache();

  return { dropped, errors };
}

/**
 * Cleanup old TimescaleDB chunks in batches
 *
 * Drops old chunks from library_snapshots hypertable that are beyond the retention period.
 * Uses batched approach to avoid exhausting PostgreSQL's lock table.
 */
async function processCleanupOldChunksJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  // Initialize progress
  activeJobProgress = {
    type: 'cleanup_old_chunks',
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Analyzing chunks to clean up...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();

    // First pass: drop empty sessions chunks (independent of library retention).
    activeJobProgress.message = 'Dropping empty session chunks...';
    await publishProgress();
    const emptySessions = await dropEmptySessionsChunks(job);

    // Get count of chunks older than retention period
    const countResult = await db.execute(sql`
      SELECT COUNT(*) as count
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'library_snapshots'
        AND range_end < NOW() - make_interval(days => ${LIBRARY_SNAPSHOT_RETENTION_DAYS})
    `);

    const totalChunks = Number((countResult.rows[0] as { count: string })?.count ?? 0);

    if (totalChunks === 0) {
      const allFailed = emptySessions.errors > 0 && emptySessions.dropped === 0;
      const message = allFailed
        ? `Failed to drop empty session chunks (${emptySessions.errors} errors); no old library chunks to clean up`
        : emptySessions.dropped > 0
          ? `Dropped ${emptySessions.dropped} empty session chunk(s); no old library chunks to clean up${emptySessions.errors > 0 ? ` (${emptySessions.errors} errors)` : ''}`
          : 'No old chunks to clean up';
      activeJobProgress.status = allFailed ? 'error' : 'complete';
      activeJobProgress.updatedRecords = emptySessions.dropped;
      activeJobProgress.errorRecords = emptySessions.errors;
      activeJobProgress.message = message;
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
      activeJobProgress = null;

      return {
        success: !allFailed,
        type: 'cleanup_old_chunks',
        processed: emptySessions.dropped,
        updated: emptySessions.dropped,
        skipped: 0,
        errors: emptySessions.errors,
        durationMs: Date.now() - startTime,
        message,
      };
    }

    activeJobProgress.totalRecords = totalChunks;
    activeJobProgress.message = `Found ${totalChunks} chunks to clean up...`;
    await publishProgress();

    // Get the oldest chunk date
    const oldestResult = await db.execute(sql`
      SELECT MIN(range_start)::date as oldest
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'library_snapshots'
    `);
    const oldestDate = new Date((oldestResult.rows[0] as { oldest: string })?.oldest ?? new Date());

    // Days that only raw snapshots have must be in the aggregate before the chunks go
    activeJobProgress.message = 'Refreshing aggregate before cleanup...';
    await publishProgress();
    if (!(await saveLibraryHistory(job))) {
      return await completeWithNothingToDo('cleanup_old_chunks', LIBRARY_STATS_BUSY);
    }

    activeJobProgress.message = `Dropping ${totalChunks} old chunks...`;
    await publishProgress();

    let batchStart = oldestDate;
    const totalDropped = await dropExpiredLibrarySnapshots(async (droppedSoFar, batchEnd) => {
      if (activeJobProgress) {
        activeJobProgress.processedRecords = droppedSoFar;
        activeJobProgress.updatedRecords = droppedSoFar;
        activeJobProgress.message = `Dropped ${droppedSoFar} of ~${totalChunks} chunks (processing ${batchStart.toISOString().split('T')[0]} to ${batchEnd.toISOString().split('T')[0]})...`;
      }
      await job.updateProgress(Math.min(100, Math.round((droppedSoFar / totalChunks) * 100)));
      await publishProgress();
      // Fails fast if the lock is lost
      await extendLocks(job);
      batchStart = batchEnd;
    });

    const durationMs = Date.now() - startTime;
    const combinedDropped = totalDropped + emptySessions.dropped;
    const { errors } = emptySessions;
    activeJobProgress.status = errors > 0 && combinedDropped === 0 ? 'error' : 'complete';
    activeJobProgress.message = `Completed! Dropped ${combinedDropped} chunks in ${Math.round(durationMs / 1000)}s${errors > 0 ? ` (${errors} errors)` : ''}`;
    activeJobProgress.completedAt = new Date().toISOString();
    await publishProgress();

    activeJobProgress = null;

    return {
      success: errors === 0 || combinedDropped > 0,
      type: 'cleanup_old_chunks',
      processed: totalChunks + emptySessions.dropped,
      updated: combinedDropped,
      skipped: 0,
      errors,
      durationMs,
      message: `Dropped ${combinedDropped} old chunks${errors > 0 ? ` with ${errors} errors` : ''}`,
    };
  } catch (error) {
    if (activeJobProgress && !(error instanceof LibraryHistoryBusyError)) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = error instanceof Error ? error.message : 'Unknown error';
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  }
}

/**
 * Safely rebuild all aggregates using batched processing.
 *
 * Features:
 * - Processes one aggregate at a time
 * - Each aggregate is processed in 30-day batches
 * - A rest of up to 2 seconds between batches prevents lock exhaustion
 * - Progress tracking via WebSocket
 */
export async function processFullAggregateRebuildJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  // Initialize progress
  activeJobProgress = {
    type: 'full_aggregate_rebuild',
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Starting aggregate rebuild...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (activeJobProgress && pubSubService) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();

    await safeFullRefreshAllAggregates({
      batchDays: 30,
      sessionsOnly:
        job.data.options?.trigger === 'auto' || (await isStartupRebuildingLibraryStats()),
      onProgress: (progress: AggregateRefreshProgress) => {
        if (activeJobProgress) {
          activeJobProgress.totalRecords = progress.totalAggregates;
          activeJobProgress.processedRecords = progress.currentAggregateIndex;
          activeJobProgress.message = `Rebuilding ${progress.aggregate}: ${progress.percentComplete}%`;
          void publishProgress();
        }
        // Also update job progress for BullMQ UI
        void job.updateProgress(progress.percentComplete);
      },
    });

    const left = await acceptPlayHistoryGaps().catch(() => 0);
    if (job.data.options?.trigger === 'auto') {
      console.log(
        left === 0
          ? '[Maintenance] The statistics have all their days again'
          : `[Maintenance] TimescaleDB still lists ${left} range(s) of the statistics as missing after a refresh without a failure; they are left as they are`
      );
    }

    const durationMs = Date.now() - startTime;

    await clearStatisticsCaches();

    // Capture final counts before clearing progress
    const finalProcessed = activeJobProgress?.totalRecords ?? 4;

    // Update progress to complete
    if (activeJobProgress) {
      activeJobProgress.status = 'complete';
      activeJobProgress.message = 'Aggregate rebuild complete';
      activeJobProgress.completedAt = new Date().toISOString();
    }
    await publishProgress();

    activeJobProgress = null;

    return {
      success: true,
      type: 'full_aggregate_rebuild',
      processed: finalProcessed,
      updated: finalProcessed,
      skipped: 0,
      errors: 0,
      durationMs,
      message: 'Successfully rebuilt all aggregates',
    };
  } catch (error) {
    if (activeJobProgress && !(error instanceof LibraryHistoryBusyError)) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = error instanceof Error ? error.message : 'Unknown error';
      await publishProgress();
      activeJobProgress = null;
    }
    throw error;
  }
}

/**
 * Get current job progress (if any) - from in-memory cache
 */
export function getMaintenanceProgress(): MaintenanceJobProgress | null {
  return activeJobProgress;
}

/**
 * Get all active/pending maintenance jobs from BullMQ
 * Used to show jobs in Running Tasks even before worker sets activeJobProgress
 */
export async function getAllActiveMaintenanceJobs(): Promise<
  Array<{
    jobId: string;
    type: MaintenanceJobType;
    state: string;
    createdAt: number;
  }>
> {
  if (!maintenanceQueue) {
    return [];
  }

  const jobs = await maintenanceQueue.getJobs(['active', 'waiting', 'delayed']);

  return Promise.all(
    jobs.map(async (job) => {
      const state = await job.getState();
      return {
        jobId: job.id ?? 'unknown',
        type: job.data.type,
        state,
        createdAt: job.timestamp ?? Date.now(),
      };
    })
  );
}

const MAX_NORMALIZATION_TRIES = 3;
const NORMALIZATION_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * Tries on this database: those that came with a restored backup ran elsewhere or on other data.
 * One in the future is from a clock that was wrong, and would hold up the next for as long.
 */
async function snapshotNormalizationTries(): Promise<string[]> {
  const restoredAt = (await getSetting('lastRestore'))?.at ?? '';
  const now = new Date().toISOString();
  return (await getSetting('snapshotNormalizationTries')).filter(
    (at) => at > restoredAt && at <= now
  );
}

/** Counts a run that failed. The last one is stamped as done; false when there is another try. */
async function giveUpNormalizing(history: string): Promise<boolean> {
  const tries = [...(await snapshotNormalizationTries()), new Date().toISOString()];
  await setSetting('snapshotNormalizationTries', tries);
  if (tries.length < MAX_NORMALIZATION_TRIES) return false;
  console.error(
    `[Maintenance] ${history} could not be normalized on ${tries.length} days and keeps its old values`
  );
  await setSetting('snapshotsNormalizedAt', new Date().toISOString());
  return true;
}

/** False for a day after a try that failed, as each one reads the whole library. */
export async function snapshotNormalizationIsDue(): Promise<boolean> {
  const last = (await snapshotNormalizationTries()).at(-1);
  return !last || Date.now() - Date.parse(last) >= NORMALIZATION_RETRY_MS;
}

/**
 * One-time snapshot normalization: everything older than raw retention is
 * already version-aware reconstruction (the 2.0 aggregate rebuild), so
 * regenerating the surviving pre-stamp band the same way leaves the whole
 * curve in one semantics and lets the growth fit use full history. Whole
 * chunks drop without decompression; the day of the stamp survives, so at
 * most one day keeps old rows. snapshotsNormalizedAt is set only on success
 * so a failed run retries on the next trigger, a day later at the earliest, and
 * the third one is the last; re-runs are no-ops.
 */
export async function processNormalizeLibrarySnapshotsJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const skipped = (message: string): MaintenanceJobResult => ({
    success: true,
    type: 'normalize_library_snapshots',
    processed: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    durationMs: Date.now() - startTime,
    message,
  });

  const stamp = await getSetting('mediaVersionsBackfilledAt');
  if (!stamp) {
    return skipped('Version backfill has not completed; nothing to normalize yet');
  }
  if ((await getSetting('snapshotsNormalizedAt')) !== null) {
    return skipped('Snapshot history already normalized');
  }

  const timescale = await getTimescaleStatus();
  if (timescale.extensionInstalled) {
    if (!(await saveLibraryHistory(job))) return skipped(LIBRARY_STATS_BUSY);
    await withExpiredSnapshotsLock(async (assertHeld) => {
      await dropLibrarySnapshotChunks({ end: new Date(stamp) }, assertHeld);
      // What is left before the day of the stamp, in the chunk that holds it
      await db.transaction(async (tx) => {
        await uncapDecompressionForTx(tx);
        await tx.execute(
          sql`DELETE FROM library_snapshots WHERE snapshot_time < ${floorToUtcDay(new Date(stamp)).toISOString()}::timestamptz`
        );
      });
    });
  } else {
    await db.execute(
      sql`DELETE FROM library_snapshots WHERE snapshot_time < ${stamp}::timestamptz`
    );
  }
  console.log('[Maintenance] Dropped pre-changeover snapshot history, regenerating');

  const failedLibraries: string[] = [];
  const backfill = await processBackfillLibrarySnapshotsJob(job, (library) =>
    failedLibraries.push(library)
  );
  if (!backfill.success) return { ...backfill, type: 'normalize_library_snapshots' };
  if (failedLibraries.length > 0) {
    await giveUpNormalizing(`The snapshot history of ${failedLibraries.join(', ')}`);
    return { ...backfill, type: 'normalize_library_snapshots' };
  }

  await setSetting('snapshotsNormalizedAt', new Date().toISOString());
  console.log('[Maintenance] Snapshot history normalized to post-changeover semantics');

  return {
    ...backfill,
    type: 'normalize_library_snapshots',
    durationMs: Date.now() - startTime,
    message: `Normalized snapshot history: ${backfill.message}`,
  };
}

/**
 * Boot decides once whether there is anything to normalize. Old-semantics history lives in
 * snapshot or aggregate rows, or arrives later through items that still carry the 'legacy:1'
 * sentinel; a database with no items, snapshots or aggregate rows has neither and never will,
 * so it is stamped and the first library sync queues the plain backfill instead.
 */
export async function seedSnapshotsNormalizedAt(): Promise<void> {
  if ((await getSetting('snapshotsNormalizedAt')) !== null) return;
  const { extensionInstalled } = await getTimescaleStatus();
  const result = await db.execute(sql`
    SELECT EXISTS (SELECT 1 FROM library_items)
      OR EXISTS (SELECT 1 FROM library_snapshots)
      ${extensionInstalled ? sql`OR EXISTS (SELECT 1 FROM library_stats_daily)` : sql``}
      AS has_history
  `);
  if ((result.rows[0] as { has_history: boolean } | undefined)?.has_history !== false) return;
  await setSetting('snapshotsNormalizedAt', new Date().toISOString());
}

/**
 * One-time drop of library history before the 2015 date floor, which items
 * dated 1970 filled with one snapshot chunk per day. The marker is set only
 * when every drop and refresh succeeded and nothing before the floor remains,
 * so a failed run is queued again at the next boot or library sync; re-runs
 * only resume retention, once nothing needs the raw snapshots it drops.
 */
export async function processTrimPreFloorLibraryHistoryJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const type = 'trim_pre_floor_library_history';
  if ((await getSetting('libraryHistoryFlooredAt')) !== null) {
    const resumed = await resumeLibrarySnapshotCleanup(job);
    return completeWithNothingToDo(
      type,
      resumed ? 'Library history already trimmed to 2015' : LIBRARY_STATS_BUSY
    );
  }
  if (!(await saveLibraryHistory(job))) {
    return completeWithNothingToDo(type, LIBRARY_STATS_BUSY);
  }
  const startTime = Date.now();
  const pubSubService = getPubSubService();
  activeJobProgress = {
    type,
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Dropping library history before 2015...',
    startedAt: new Date().toISOString(),
  };
  await pubSubService?.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);

  const { dropped, errors, refreshFailures } = await trimPreFloorLibraryHistory(
    async (droppedSoFar) => {
      if (activeJobProgress) {
        activeJobProgress.processedRecords = droppedSoFar;
        activeJobProgress.updatedRecords = droppedSoFar;
        activeJobProgress.message = `Dropped ${droppedSoFar} old library history chunks...`;
        await pubSubService?.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
      }
      await extendLocks(job);
    }
  );

  const stepsSucceeded = errors === 0 && refreshFailures === 0;
  const remains = stepsSucceeded && (await hasPreFloorLibraryHistory());
  const success = stepsSucceeded && !remains;
  if (success) {
    await setSetting('libraryHistoryFlooredAt', new Date().toISOString());
    await invalidateLibraryCaches();
  }
  const retry = 'it runs again at the next start or library sync';
  const message = success
    ? `Trimmed library history to 2015, dropping ${dropped} old chunks`
    : remains
      ? `Dropped ${dropped} old library history chunks, but history before 2015 remains; ${retry}`
      : `Dropped ${dropped} old library history chunks with ${errors} drop error(s) and ${refreshFailures} failed refresh batch(es); ${retry}`;
  activeJobProgress.status = success ? 'complete' : 'error';
  activeJobProgress.errorRecords = errors + refreshFailures;
  activeJobProgress.message = message;
  activeJobProgress.completedAt = new Date().toISOString();
  await pubSubService?.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
  activeJobProgress = null;

  return {
    success,
    type,
    processed: dropped,
    updated: dropped,
    skipped: 0,
    errors: errors + refreshFailures,
    durationMs: Date.now() - startTime,
    message,
  };
}

/**
 * Queues the trim once per install; a database with nothing before the floor is
 * stamped instead. Retention is paused from the check on, so a trim waiting in
 * the queue is not overtaken by the policy's single large drop.
 *
 * Once stamped, the same job switches retention back on where a fill or rebuild that died left it
 * off. It goes through the queue because that is refused while any maintenance job is pending: a
 * history fill or rebuild loses days when the policy drops the raw snapshots it is working from.
 */
export async function enqueueLibraryHistoryTrimIfNeeded(): Promise<boolean> {
  if ((await getSetting('libraryHistoryFlooredAt')) === null) {
    if (await hasPreFloorLibraryHistory()) {
      await scheduleLibrarySnapshotRetention(false);
      // A trim may have finished between the two checks
      if (await hasPreFloorLibraryHistory()) {
        const jobId = await maybeEnqueueMaintenanceJob('trim_pre_floor_library_history', 'system');
        return jobId !== null;
      }
    }
    await setSetting('libraryHistoryFlooredAt', new Date().toISOString());
  }
  if (!(await getTimescaleStatus()).extensionInstalled) return false;
  if (Date.now() < libraryHistoryRetryAt || !(await isLibrarySnapshotRetentionPaused())) {
    return false;
  }
  return (await maybeEnqueueMaintenanceJob('trim_pre_floor_library_history', 'system')) !== null;
}

/**
 * Queues a refresh of the views of plays when one lacks days its policy no longer comes to, as a
 * rebuild before 3.5.0 or an import could leave them. 'later' while something that fills them is
 * under way or due, or the queue is busy.
 */
export async function enqueuePlayHistoryRefillIfNeeded(): Promise<'queued' | 'nothing' | 'later'> {
  if (!(await getTimescaleStatus()).extensionInstalled) return 'nothing';
  if (
    (await getSetting('aggregatesBehind')) !== null ||
    (await getBackfillMarker()) !== null ||
    (await getHeavyOpsStatus()) !== null
  ) {
    return 'later';
  }
  const gaps = await playHistoryGaps();
  if (gaps.length === 0) return 'nothing';
  const jobId = await maybeEnqueueMaintenanceJob('full_aggregate_rebuild', 'system', {
    trigger: 'auto',
  });
  if (!jobId) return 'later';
  const views = [...new Set(gaps.map(({ aggregate }) => aggregate))].join(', ');
  console.log(
    `[Maintenance] ${views} lack(s) days with plays, which no statistic shows; filling them from the stored plays`
  );
  return 'queued';
}

/**
 * Enqueue unless a maintenance job is already pending - the queue is
 * deliberately single-flight. Returns null when busy (or when the queue isn't
 * up), for automated callers that treat "already covered" as success.
 */
export async function maybeEnqueueMaintenanceJob(
  type: MaintenanceJobType,
  userId: string,
  options?: MaintenanceJobData['options'],
  jobOptions?: Pick<JobsOptions, 'attempts'>
): Promise<string | null> {
  if (!maintenanceQueue) {
    return null;
  }

  // One maintenance job of any type at a time, so every type shares the key.
  const { jobId, accepted } = await addSingleton(
    maintenanceQueue,
    `maintenance-${type}`,
    { type, userId, options },
    'maintenance',
    jobOptions
  );
  if (!accepted) return null;

  console.log(`[Maintenance] Enqueued job ${jobId} (${type})`);
  return jobId;
}

/** Queues the location sync when some server's entries changed since it last ran. False when nothing is behind or the queue is busy. */
export async function enqueueServerLocationSyncIfBehind(): Promise<boolean> {
  const [behind] = await db
    .select({ id: servers.id })
    .from(servers)
    .where(ne(servers.locationVersion, servers.locationSyncedVersion))
    .limit(1);
  if (!behind) return false;
  // One attempt: a walk that fails the same way would otherwise run three times per trigger.
  const jobId = await maybeEnqueueMaintenanceJob(
    'sync_server_locations',
    'system',
    { trigger: 'auto' },
    { attempts: 1 }
  );
  return jobId !== null;
}

const MAX_AUTO_IMPORTED_LINK_REPAIRS = 5;

let heldServersLogged = false;

/**
 * Queues the imported link repair when its version is behind, unless automatic runs for this
 * version started the capped number of times without one finishing. The first call in a process
 * logs the servers the last automatic run held back.
 */
export async function enqueueImportedLinkRepairIfBehind(): Promise<boolean> {
  const held = heldServersLogged ? [] : await heldRepairServers();
  heldServersLogged = true;
  for (const server of held) {
    console.warn(
      `[Maintenance] Imported link repair is holding ${server.serverName}: ${server.candidates} of ${server.linked} imported plays look linked to the wrong media. Run Repair Imported Plex Links to repair them.`
    );
  }
  const state = await getSetting('importedLinkRepair');
  const attempts = state.attemptsResetFor < IMPORTED_LINK_REPAIR_VERSION ? 0 : state.autoAttempts;
  if (state.version >= IMPORTED_LINK_REPAIR_VERSION || attempts >= MAX_AUTO_IMPORTED_LINK_REPAIRS) {
    return false;
  }
  // One attempt, so the cap counts automatic runs, not BullMQ retries
  const jobId = await maybeEnqueueMaintenanceJob(
    'repair_imported_links',
    'system',
    { trigger: 'auto' },
    { attempts: 1 }
  );
  return jobId !== null;
}

const MAX_AUTO_PROFILE_BACKFILL_RUNS = 5;

/**
 * Queues the tofa profile backfill for a server not yet done, unless it has failed the capped
 * number of runs or a heavy job holds the lock.
 */
export async function enqueueTofaProfileBackfillIfNeeded(serverId: string): Promise<void> {
  const { profileBackfillDoneServers, profileBackfillFailedRuns } = await getSettings([
    'profileBackfillDoneServers',
    'profileBackfillFailedRuns',
  ]);
  if (
    profileBackfillDoneServers.includes(serverId) ||
    (profileBackfillFailedRuns[serverId] ?? 0) >= MAX_AUTO_PROFILE_BACKFILL_RUNS ||
    (await getHeavyOpsStatus())
  ) {
    return;
  }
  // One attempt, so the cap counts syncs that queued it, not BullMQ retries
  await maybeEnqueueMaintenanceJob(
    'backfill_tofa_profiles',
    'system',
    { serverId },
    { attempts: 1 }
  );
}

function checkImportedLinkRepair(): Promise<void> {
  return enqueueImportedLinkRepairIfBehind().then(
    () => undefined,
    (err: unknown) => console.error('[Maintenance] Imported link repair check failed:', err)
  );
}

function checkServerLocationSync(): Promise<void> {
  return enqueueServerLocationSyncIfBehind().then(
    () => undefined,
    (err: unknown) => console.error('[Maintenance] Server location sync check failed:', err)
  );
}

/**
 * Enqueue a new maintenance job
 */
export async function enqueueMaintenanceJob(
  type: MaintenanceJobType,
  userId: string,
  options?: MaintenanceJobData['options']
): Promise<string> {
  if (!maintenanceQueue) {
    throw new Error('Maintenance queue not initialized');
  }

  const jobId = await maybeEnqueueMaintenanceJob(type, userId, options);
  if (!jobId) {
    throw new Error('A maintenance job is already in progress');
  }
  return jobId;
}

/**
 * Get maintenance job status
 */
export async function getMaintenanceJobStatus(jobId: string): Promise<{
  jobId: string;
  state: string;
  progress: number | object | null;
  result?: MaintenanceJobResult;
  failedReason?: string;
  createdAt?: number;
  finishedAt?: number;
} | null> {
  if (!maintenanceQueue) {
    return null;
  }

  const job = await maintenanceQueue.getJob(jobId);
  if (!job) {
    return null;
  }

  const state = await job.getState();
  const progress = job.progress;

  return {
    jobId: job.id ?? jobId,
    state,
    progress: typeof progress === 'number' || typeof progress === 'object' ? progress : null,
    result: job.returnvalue as MaintenanceJobResult | undefined,
    failedReason: job.failedReason,
    createdAt: job.timestamp,
    finishedAt: job.finishedOn,
  };
}

/**
 * Clear all stuck/active maintenance jobs.
 * Use this to recover from a crash where jobs are left in active state.
 */
export async function clearStuckMaintenanceJobs(): Promise<{ cleared: number }> {
  if (!maintenanceQueue) {
    return { cleared: 0 };
  }

  let cleared = 0;

  // Handle active jobs - must move to failed first (can't remove active jobs directly).
  // The second argument is the lock token, not a label - '0' is BullMQ's
  // lock-bypass token, and UnrecoverableError forces the move to failed even
  // though the job's own attempts haven't been exhausted yet.
  const activeJobs = await maintenanceQueue.getJobs(['active']);
  for (const job of activeJobs) {
    try {
      await job.moveToFailed(new UnrecoverableError('Manually cleared by admin'), '0');
      cleared++;
    } catch {
      // Try remove as fallback
      try {
        await job.remove();
        cleared++;
      } catch {
        // Job might have already been handled
      }
    }
  }

  // Handle waiting/delayed jobs - can remove directly
  const pendingJobs = await maintenanceQueue.getJobs(['waiting', 'delayed']);
  for (const job of pendingJobs) {
    try {
      await job.remove();
      cleared++;
    } catch {
      // Job might have already been removed
    }
  }

  // Also clear in-memory progress
  activeJobProgress = null;

  return { cleared };
}

/**
 * Obliterate the maintenance queue - removes ALL jobs (nuclear option)
 *
 * This completely wipes the queue, including completed and failed jobs.
 * Use when the queue is in an unrecoverable state.
 */
export async function obliterateMaintenanceQueue(): Promise<{ success: boolean }> {
  if (!maintenanceQueue) {
    return { success: false };
  }

  try {
    // Obliterate removes all jobs and clears the queue completely
    await maintenanceQueue.obliterate({ force: true });
    activeJobProgress = null;
    console.log('[Maintenance] Queue obliterated');
    return { success: true };
  } catch (error) {
    console.error('[Maintenance] Failed to obliterate queue:', error);
    return { success: false };
  }
}

/**
 * Get queue statistics
 */
export async function getMaintenanceQueueStats(): Promise<{
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
} | null> {
  if (!maintenanceQueue) {
    return null;
  }

  const [waiting, active, completed, failed, delayed] = await Promise.all([
    maintenanceQueue.getWaitingCount(),
    maintenanceQueue.getActiveCount(),
    maintenanceQueue.getCompletedCount(),
    maintenanceQueue.getFailedCount(),
    maintenanceQueue.getDelayedCount(),
  ]);

  return { waiting, active, completed, failed, delayed };
}

/**
 * Get recent job history
 */
export async function getMaintenanceJobHistory(limit: number = 10): Promise<
  Array<{
    jobId: string;
    type: MaintenanceJobType;
    state: string;
    createdAt: number;
    finishedAt?: number;
    result?: MaintenanceJobResult;
    trigger: 'manual' | 'auto';
  }>
> {
  if (!maintenanceQueue) {
    return [];
  }

  const jobs = await maintenanceQueue.getJobs(['completed', 'failed'], 0, limit);

  return jobs.map((job) => ({
    jobId: job.id ?? 'unknown',
    type: job.data.type,
    state: job.finishedOn ? (job.failedReason ? 'failed' : 'completed') : 'unknown',
    createdAt: job.timestamp ?? 0,
    finishedAt: job.finishedOn,
    result: job.returnvalue as MaintenanceJobResult | undefined,
    trigger:
      job.data.userId === 'system' || job.data.options?.trigger === 'auto' ? 'auto' : 'manual',
  }));
}

/**
 * Check if a specific maintenance job type is currently running or queued
 */
export async function isMaintenanceJobRunning(
  jobType: MaintenanceJobType
): Promise<{ isRunning: boolean; state: 'active' | 'waiting' | 'delayed' | null }> {
  if (!maintenanceQueue) {
    return { isRunning: false, state: null };
  }

  const jobs = await maintenanceQueue.getJobs(['active', 'waiting', 'delayed']);
  const matchingJob = jobs.find((job) => job.data.type === jobType);

  if (!matchingJob) {
    return { isRunning: false, state: null };
  }

  const state = await matchingJob.getState();
  return {
    isRunning: true,
    state: state as 'active' | 'waiting' | 'delayed',
  };
}

/**
 * Repair corrupted TimescaleDB compressed chunks
 *
 * Detects chunks with pg_attribute catalog corruption (caused by improper shutdowns,
 * disk issues, or TimescaleDB upgrades) and repairs them by decompressing and
 * letting the compression policy re-compress them naturally.
 */
export async function processRepairCorruptedChunksJob(
  job: Job<MaintenanceJobData>
): Promise<MaintenanceJobResult> {
  const startTime = Date.now();
  const pubSubService = getPubSubService();

  activeJobProgress = {
    type: 'repair_corrupted_chunks',
    status: 'running',
    totalRecords: 0,
    processedRecords: 0,
    updatedRecords: 0,
    skippedRecords: 0,
    errorRecords: 0,
    message: 'Scanning for corrupted chunks...',
    startedAt: new Date().toISOString(),
  };

  const publishProgress = async () => {
    if (pubSubService && activeJobProgress) {
      await pubSubService.publish(WS_EVENTS.MAINTENANCE_PROGRESS, activeJobProgress);
    }
  };

  try {
    await publishProgress();
    await extendJobLock(job);

    // Check all hypertables for corrupted compressed chunks
    const hypertables = ['sessions', 'library_snapshots'];
    let totalRepaired = 0;
    let totalDropped = 0;
    let totalErrors = 0;
    let totalScanned = 0;

    for (const table of hypertables) {
      if (activeJobProgress) {
        activeJobProgress.message = `Checking ${table} for corrupted chunks...`;
      }
      await publishProgress();

      // Get all compressed chunks for this hypertable
      let compressedChunks: Array<{
        chunk_name: string;
        chunk_schema: string;
        range_start: string;
        range_end: string;
      }>;
      try {
        const chunksResult = await db.execute(
          sql.raw(`
          SELECT chunk_name, chunk_schema, range_start, range_end
          FROM timescaledb_information.chunks
          WHERE hypertable_name = '${table}'
            AND is_compressed = true
          ORDER BY range_start
        `)
        );
        compressedChunks = chunksResult.rows as typeof compressedChunks;
      } catch {
        // Table might not be a hypertable
        continue;
      }

      if (activeJobProgress) {
        activeJobProgress.totalRecords += compressedChunks.length;
      }

      for (const chunk of compressedChunks) {
        totalScanned++;
        const chunkFqn = `${chunk.chunk_schema}.${chunk.chunk_name}`;

        await extendJobLock(job);

        // Test if the chunk is readable
        try {
          await db.execute(sql.raw(`SELECT 1 FROM ${chunkFqn} LIMIT 1`));
          // Chunk is healthy
          if (activeJobProgress) {
            activeJobProgress.processedRecords = totalScanned;
            activeJobProgress.skippedRecords++;
          }
        } catch (testError) {
          const errorMsg = testError instanceof Error ? testError.message : String(testError);

          if (!errorMsg.includes('pg_attribute catalog is missing')) {
            // Different error — skip this chunk
            if (activeJobProgress) {
              activeJobProgress.processedRecords = totalScanned;
              activeJobProgress.skippedRecords++;
            }
            continue;
          }

          // Found a corrupted chunk — attempt repair
          console.log(`[Maintenance] Found corrupted chunk: ${chunkFqn} in ${table}`);
          if (activeJobProgress) {
            activeJobProgress.message = `Repairing corrupted chunk: ${chunk.chunk_name}...`;
          }
          await publishProgress();

          try {
            // Attempt to decompress the corrupted chunk
            await db.execute(sql.raw(`SELECT decompress_chunk('${chunkFqn}')`));
            invalidateTimescaleStatusCache();
            totalRepaired++;
            console.log(`[Maintenance] Successfully decompressed corrupted chunk: ${chunkFqn}`);

            if (activeJobProgress) {
              activeJobProgress.updatedRecords = totalRepaired;
              activeJobProgress.processedRecords = totalScanned;
            }
          } catch (decompressError) {
            // Decompression failed — the chunk data is unrecoverable
            // Drop it so the table becomes usable again
            const decompressMsg =
              decompressError instanceof Error ? decompressError.message : String(decompressError);
            console.warn(
              `[Maintenance] Cannot decompress ${chunkFqn}, dropping chunk: ${decompressMsg}`
            );

            try {
              const drop = (executor: Pick<typeof db, 'execute'>) =>
                executor.execute(
                  sql.raw(`SELECT drop_chunks('${table}',
                older_than => (SELECT range_end FROM timescaledb_information.chunks WHERE chunk_name = '${chunk.chunk_name}' LIMIT 1),
                newer_than => (SELECT range_start FROM timescaledb_information.chunks WHERE chunk_name = '${chunk.chunk_name}' LIMIT 1)
              )`)
                );
              if (table === 'library_snapshots') {
                // Both or neither: the hourly refresh policy empties a day whose rows are gone
                await withExpiredSnapshotsLock((assertHeld) =>
                  withoutHoldingUpReaders(async (tx) => {
                    await assertHeld();
                    await drop(tx);
                    await writeBackStoredDays(
                      new Date(chunk.range_start),
                      new Date(chunk.range_end),
                      tx
                    );
                  })
                );
              } else {
                await drop(db);
              }
              totalDropped++;
              console.log(
                `[Maintenance] Dropped unrecoverable chunk: ${chunkFqn} (data in this time range was lost)`
              );

              if (activeJobProgress) {
                activeJobProgress.updatedRecords = totalRepaired + totalDropped;
                activeJobProgress.processedRecords = totalScanned;
              }
            } catch (dropError) {
              totalErrors++;
              console.error(`[Maintenance] Failed to drop corrupted chunk ${chunkFqn}:`, dropError);
              if (activeJobProgress) {
                activeJobProgress.errorRecords = totalErrors;
                activeJobProgress.processedRecords = totalScanned;
              }
            }
          }
          await publishProgress();
        }
      }
    }

    const durationMs = Date.now() - startTime;
    const message =
      totalRepaired === 0 && totalDropped === 0 && totalErrors === 0
        ? `Scanned ${totalScanned} compressed chunks — no corruption found`
        : `Repaired ${totalRepaired} chunk(s), dropped ${totalDropped} unrecoverable chunk(s)${totalErrors > 0 ? `, ${totalErrors} error(s)` : ''} in ${Math.round(durationMs / 1000)}s`;

    if (activeJobProgress) {
      activeJobProgress.status = 'complete';
      activeJobProgress.message = message;
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
    }
    activeJobProgress = null;

    return {
      success: totalErrors === 0,
      type: 'repair_corrupted_chunks',
      processed: totalScanned,
      updated: totalRepaired + totalDropped,
      skipped: totalScanned - totalRepaired - totalDropped - totalErrors,
      errors: totalErrors,
      durationMs,
      message,
    };
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (activeJobProgress) {
      activeJobProgress.status = 'error';
      activeJobProgress.message = `Failed: ${errorMessage}`;
      activeJobProgress.completedAt = new Date().toISOString();
      await publishProgress();
    }
    activeJobProgress = null;

    return {
      success: false,
      type: 'repair_corrupted_chunks',
      processed: 0,
      updated: 0,
      skipped: 0,
      errors: 1,
      durationMs,
      message: errorMessage,
    };
  }
}

/**
 * Gracefully shutdown
 */
export async function shutdownMaintenanceQueue(): Promise<void> {
  console.log('Shutting down maintenance queue...');

  if (cleanupCheck) clearInterval(cleanupCheck);
  cleanupCheck = null;
  if (playHistoryCheck) clearTimeout(playHistoryCheck);
  playHistoryCheck = null;

  if (maintenanceWorker) {
    await maintenanceWorker.close();
    maintenanceWorker = null;
  }

  if (maintenanceQueue) {
    await maintenanceQueue.close();
    maintenanceQueue = null;
  }

  console.log('Maintenance queue shutdown complete');
}
