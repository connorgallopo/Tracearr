/**
 * Server-side restore orchestrator.
 *
 * Coordinates the full restore lifecycle when triggered via the API:
 * check the backup → maintenance mode → load it beside the live database →
 * swap the two → purge Redis → cleanup Tailscale → run migrations → set up
 * TimescaleDB → recovery.
 *
 * After completing the DB work, it lets the existing recovery loop
 * handle full re-initialization (initializeServices + initializePostListen)
 * rather than duplicating that logic here. The restore is done, and the old
 * database goes, once that start has finished. A start that fails on the
 * restored data goes back to the old data at once when it would fail the same
 * way again, and after MAX_STARTS otherwise.
 */

import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { BackupMetadata, LastRestore, RestorePhase } from '@tracearr/shared';

import {
  getRestoreProgress,
  isRestoring,
  setRestoring,
  setRestoreProgress,
  setServerMode,
} from '../serverState.js';

import {
  checkDumpCompatibility,
  extractDump,
  purgeRedisKeys,
  removeLeftoverFolders,
  removeTempDir,
  cleanupTailscaleState,
} from './backup.js';
import {
  anythingToSettle,
  catchUpAggregates,
  databaseRestarted,
  finishRestore,
  loadBeside,
  markRestore,
  recordRestore,
  settleRestore,
  swapBack,
  swapIn,
  type Settled,
} from './restoreDatabase.js';

import { sql } from 'drizzle-orm';
import { closeDatabase, db, recreatePool } from '../db/client.js';
import { setBackgroundWorkers } from '../db/connection.js';
import { runMigrationsGuarded } from '../db/migrationRunner.js';
import { FinalFailure, mayPass, PassingFailure, refusedByRedis } from '../lib/passingFailure.js';
import { startJobsUnlessDumping } from './databaseDump.js';
import { getSetting, setSetting, resetSettingsCache } from './settings.js';
import { invalidateAutomationsCache, publishServersChanged } from '../jobs/poller/database.js';
import { publishDestinationsChanged } from './notifications/destinationStore.js';
import { loadJwtRevokeSettings } from '../plugins/auth.js';
import { initTimescaleDB, LibraryHistoryBusyError } from '../db/timescale.js';
import { closeAuth } from '../lib/auth.js';

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_PATH = resolve(__dirname, '../../src/db/migrations');

const PROGRESS_SHOWN_MS = 30_000;
const FINISH_RETRY_MS = 60_000;
const MAX_REASON_LENGTH = 500;
/** Starts tried on restored data when each fails for a reason that may pass. */
const MAX_STARTS = 5;
const RETRY_STEP_MS = 10_000;
const CATCH_UP_RETRY_MS = 60_000;
const SLOW_CATCH_UP_RETRY_MS = 60 * 60_000;
/** After these, one a minute, the jobs run without it. It knows where to start and also works then. */
const QUICK_CATCH_UPS = 5;
const CATCH_UP_END_MS = 10_000;
/** Plays that start between a dump and the count in its metadata. */
const MORE_PLAYS_LISTED = { atLeast: 10, share: 0.002 };

let lastPhase: Exclude<RestorePhase, 'failed'> = 'validating';

/** The restore whose data is live and whose old data is still there, as this process knows it. */
let pending: { id: string; starts: number; kept: boolean; recorded?: boolean } | null = null;
/** Its data is migrated and set up already, by this process, for the start under way. */
let broughtUp = false;
let finishTimer: ReturnType<typeof setTimeout> | null = null;

// getAuth() captures db at construction - recreatePool() won't heal it, closeAuth() rebuilds it.
export async function reinitDatabaseConsumers(): Promise<void> {
  await recreatePool();
  await closeAuth();
  invalidateAutomationsCache();
  resetSettingsCache();
  await publishDestinationsChanged();
  await publishServersChanged();
}

/**
 * Restore progress reaches unauthenticated callers through /health, so the
 * stored error carries no stderr, path, or connection detail. The real text
 * still goes to the log above.
 */
export function classifyRestoreError(_raw: unknown): string {
  return 'restore failed - see server logs';
}

function setPhase(
  phase: RestorePhase,
  message: string,
  error?: string,
  dataUnchanged?: boolean
): void {
  if (phase !== 'failed') lastPhase = phase;
  console.log(`[Restore] [${phase}] ${message}${error ? ` — ${error}` : ''}`);
  setRestoreProgress({
    phase,
    message,
    startedAt: new Date().toISOString(),
    ...(error ? { error: classifyRestoreError(error) } : {}),
    ...(phase === 'failed' ? { failedAtPhase: lastPhase } : {}),
    ...(dataUnchanged ? { dataUnchanged } : {}),
  });
}

/** Like setPhase, but a restore picked up by a new process shows as an ordinary start. */
function showPhase(...phase: Parameters<typeof setPhase>): void {
  if (getRestoreProgress()) setPhase(...phase);
}

/** Stop showing the phase set last, unless a newer one has replaced it by then. */
function clearProgressLater(): void {
  const shown = getRestoreProgress();
  setTimeout(() => {
    if (getRestoreProgress() === shown) setRestoreProgress(null);
  }, PROGRESS_SHOWN_MS).unref();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** initTimescaleDB takes a lost connection for a missing extension, and only warns when rebuilding views fails. */
async function assertTimescaleSetUp(
  status: Awaited<ReturnType<typeof initTimescaleDB>>['status']
): Promise<void> {
  if (status.sessionsIsHypertable && status.continuousAggregates.length > 0) return;
  const { rows } = await db.execute<{ setUp: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_name = 'sessions')
          AND EXISTS (SELECT 1 FROM timescaledb_information.continuous_aggregates WHERE hypertable_name = 'sessions')
          AS "setUp"`
  );
  const message = 'TimescaleDB could not be set up on the restored data';
  throw rows[0]?.setUp ? new PassingFailure(message) : new FinalFailure(message);
}

/** Get a database that was just swapped in ready to start on. Every step can run twice. */
async function bringUpRestoredDatabase(log: FastifyBaseLogger): Promise<void> {
  // First, since the pool was closed for the swap and no start gets far without one
  await reinitDatabaseConsumers();

  // Its policies are overdue by the age of the backup, and their locks outlast a migration's wait
  await setBackgroundWorkers('stop');

  // Purge Redis (stale sessions, caches, locks, rate limits, BullMQ jobs)
  try {
    const keyCount = await purgeRedisKeys();
    log.info({ keyCount }, 'Redis keys purged');
  } catch (err) {
    // What Redis still holds belongs to the old data, so wait for one that is only away
    if (!refusedByRedis(err)) throw err;
    log.warn({ err }, 'Failed to purge Redis, continuing');
  }

  // Clean up Tailscale ephemeral state files
  cleanupTailscaleState();
  log.info('Tailscale state files cleaned up');

  showPhase('running_migrations', 'Running database migrations...');
  await runMigrationsGuarded(MIGRATIONS_PATH);
  log.info('Migrations complete on restored database');

  // Voids the tokens of older mobile apps only. Browser sessions and paired phones are rows in the
  // backup, which keepAccessClosed went through before the swap
  await setSetting('jwtRevokedBefore', new Date().toISOString());
  await loadJwtRevokeSettings();

  showPhase('rebuilding_aggregates', 'Rebuilding TimescaleDB hypertables and aggregates...');
  const { actions, status } = await initTimescaleDB();
  for (const action of actions) log.info(`TimescaleDB: ${action}`);
  await assertTimescaleSetUp(status);
}

/** Drizzle's own message is the whole failed statement; what PostgreSQL said is its cause. */
function reasonOf(err: unknown): string {
  const source = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return (source instanceof Error ? source.message : String(source)).slice(0, MAX_REASON_LENGTH);
}

/** The restore this process ran last. Until it is written, the database has an earlier one. */
let ownRecord: LastRestore | null = null;
/** Why it failed, while the database is not there to take that. A full disk stops it. */
let unrecorded: string | null = null;

async function recordFailure(reason: string): Promise<void> {
  unrecorded = reason;
  const lastRestore = ownRecord ?? (await getSetting('lastRestore'));
  if (lastRestore) {
    await setSetting('lastRestore', { ...lastRestore, outcome: 'failed', reason });
  }
  unrecorded = null;
}

/** Restored data that could not be swapped back yet, in case the database took no note of it. */
let givenUp: { id: string; reason: string } | null = null;

const UNCHANGED = 'Restore failed. Your data was not changed.';

/**
 * Go back to the data from before a restore, and say whether that worked. If not, nothing has been
 * deleted.
 */
async function undoRestore(log: FastifyBaseLogger, id: string, reason: string): Promise<boolean> {
  const alreadyRestoring = isRestoring();
  // Keeps the recovery loop from starting on a database that is about to go
  setRestoring(true);
  try {
    // A start that finds this goes back too, should the swap below not get through
    await markRestore(id, { verdict: 'undo', reason }).catch((err: unknown) => {
      log.warn({ err }, 'Could not note that the restored data is given up');
    });
    await swapBack(id, reason);
    givenUp = null;
    await backOnOldData(reason);
    return true;
  } catch (err) {
    log.error({ err }, 'Could not go back to the data from before the restore, will try again');
    showPhase('failed', 'Restore failed. Tracearr will try to recover.', reason);
    givenUp = { id, reason };
    return false;
  } finally {
    if (!alreadyRestoring) setRestoring(false);
  }
}

async function backOnOldData(reason: string): Promise<void> {
  pending = null;
  await reinitDatabaseConsumers();
  await recordFailure(reason);
  showPhase('failed', UNCHANGED, reason, true);
}

async function settleLeftovers(log: FastifyBaseLogger): Promise<Settled> {
  const settled = await settleRestore();
  if (settled.state === 'undone') {
    log.warn({ reason: settled.reason }, 'Went back to the data from before the restore');
    await backOnOldData(settled.reason);
  }
  return settled;
}

/**
 * Settle a restore before a start touches the data. Runs on every start, and one without a restore
 * to settle goes on whatever happens here, short of a database that does not answer. Throws when a
 * start on restored data fails here, which handleFailedStart then deals with.
 */
export async function resumeRestore(log: FastifyBaseLogger): Promise<void> {
  // Not awaited: the folder may be on a network share that never answers
  removeLeftoverFolders().catch((err: unknown) => {
    log.warn({ err }, 'Could not remove what an earlier backup or restore unpacked');
  });
  let left: Awaited<ReturnType<typeof anythingToSettle>>;
  try {
    left = await anythingToSettle();
  } catch (err) {
    if (mayPass(err)) throw err;
    log.warn({ err }, 'Could not look for an unfinished restore, starting without');
    return;
  }

  const known = pending;
  pending = null;
  if (left === 'nothing') {
    givenUp = null;
    return;
  }
  let settled: Settled;
  try {
    settled = await settleLeftovers(log);
  } catch (err) {
    if (left === 'restore') throw err;
    log.warn({ err }, 'Could not clear away what an earlier restore left, starting anyway');
    return;
  }
  if (settled.state === 'none' || settled.state === 'undone') return;
  const { id } = settled;
  if (settled.state === 'kept') {
    pending = { id, starts: 0, kept: true };
    return;
  }

  const { starts } = settled;
  const reason =
    settled.reason ??
    (unnoted?.id === id
      ? unnoted.reason
      : settled.databaseRestarted
        ? DATABASE_STOPPED
        : undefined);
  unnoted = null;
  if (broughtUp && known?.id === id) {
    pending = { id, starts, kept: known.kept };
    return;
  }
  const why = givenUp?.id === id ? givenUp.reason : null;
  if (why !== null || starts >= MAX_STARTS) {
    if (await undoRestore(log, id, why ?? gaveUp(starts, reason))) return;
    throw new Error('Restored data that Tracearr could not start on is still live');
  }
  try {
    await markRestore(id, { starts: starts + 1, reason: undefined });
  } catch (err) {
    // A start that cannot be counted could go on for ever, on a full disk for one
    if (mayPass(err) || !(await undoRestore(log, id, reasonOf(err)))) throw err;
    return;
  }
  pending = { id, starts: starts + 1, kept: false };
  log.info(`Starting on the restored data, try ${starts + 1} of ${MAX_STARTS}`);
  await bringUpRestoredDatabase(log);
  broughtUp = true;
}

const DATABASE_STOPPED = 'The database stopped or restarted before that start had finished.';

/** Why a start failed, when the database was not there to note it. */
let unnoted: { id: string; reason: string } | null = null;

const gaveUp = (starts: number, reason = 'Tracearr stopped before it had started.') =>
  `Tracearr could not start on the restored data in ${starts} tries. The last one: ${reason}`;

/** Restored data is live, and nothing on it says yet how the restore ended. */
export const isRestorePending = () => pending !== null && !pending.recorded;

/**
 * Decide what a start that failed means for restored data it ran on. Returns how long to wait for
 * the next start, or null when no restore had a part in it.
 */
export async function handleFailedStart(
  log: FastifyBaseLogger,
  err: unknown
): Promise<number | null> {
  if (!pending || pending.kept) return null;
  const { id, starts } = pending;
  broughtUp = false;

  const passing = mayPass(err);
  // One that cannot be asked is not back yet
  const stopped = passing && (await databaseRestarted(id).catch(() => true));
  const reason = stopped ? DATABASE_STOPPED : reasonOf(err);
  unnoted = { id, reason };
  if (passing && starts < MAX_STARTS) {
    log.warn(
      { reason },
      `Start ${starts} of ${MAX_STARTS} on the restored data failed, trying again`
    );
    showPhase('restarting', 'Could not start on the restored data yet. Trying again.');
    await markRestore(id, { reason }).catch((markErr: unknown) => {
      log.warn({ err: markErr }, 'Could not note why the start failed');
    });
    return starts * RETRY_STEP_MS;
  }
  log.error({ err }, 'Could not start on the restored data, going back to the data from before');
  await undoRestore(log, id, passing ? gaveUp(starts, reason) : reason);
  return RETRY_STEP_MS;
}

/** Runs once a start has finished. Only then is the data from before a restore given up. */
export async function confirmRestore(log: FastifyBaseLogger): Promise<void> {
  if (finishTimer) clearTimeout(finishTimer);
  finishTimer = null;
  if (isRestoring()) return;
  if (!pending) {
    if (unrecorded !== null) {
      await recordFailure(unrecorded).catch((err: unknown) => {
        log.warn({ err }, 'Could not record why the last restore failed');
      });
    }
    startCatchUp(log);
    return;
  }

  // Plays land in the restored database from here on, so nothing may swap it back
  const { id } = pending;
  pending.kept = true;
  showPhase('complete', 'Restore completed successfully.');
  await finish(log, id);
}

async function finish(log: FastifyBaseLogger, id: string): Promise<void> {
  if (isRestoring() || pending?.id !== id) return;
  try {
    // Not on a later try, when what they write to may be gone
    if (!pending.recorded) {
      await markRestore(id, { verdict: 'keep' });
      await recordRestore(id);
      if (pending?.id === id) pending.recorded = true;
      startCatchUp(log);
    }
    const { keptDatabase } = await finishRestore(id);
    pending = null;
    broughtUp = false;
    if (keptDatabase) {
      log.warn({ keptDatabase }, 'Kept the database from before the restore');
    }
  } catch (err) {
    log.error({ err }, 'Could not finish the restore, trying again in a minute');
    finishTimer = setTimeout(() => void finish(log, id), FINISH_RETRY_MS);
    finishTimer.unref();
  }
}

/** Filling the aggregates of a restored backup, beside a server that is ready. */
let catchUp: { stop: AbortController; done: Promise<void> } | null = null;
let catchUpTimer: ReturnType<typeof setTimeout> | null = null;
let failedCatchUps = 0;

/**
 * TimescaleDB's jobs are off after a restore, also one that was cut off. Nothing else turns them on,
 * and what a restored backup lacks comes first.
 */
function startCatchUp(log: FastifyBaseLogger): void {
  if (catchUp && !catchUp.stop.signal.aborted) return;
  if (catchUpTimer) clearTimeout(catchUpTimer);
  catchUpTimer = null;
  const stopped = catchUp?.done;
  const stop = new AbortController();
  const done = (async () => {
    await stopped;
    await runCatchUp(log, stop.signal);
    if (catchUp?.stop === stop) catchUp = null;
  })().catch((err: unknown) => {
    log.error({ err }, 'The catch-up after a restore ended early');
  });
  catchUp = { stop, done };
}

async function runCatchUp(log: FastifyBaseLogger, signal: AbortSignal): Promise<void> {
  try {
    await catchUpAggregates(signal);
    failedCatchUps = 0;
  } catch (err) {
    if (signal.aborted) return;
    failedCatchUps++;
    const slow = failedCatchUps >= QUICK_CATCH_UPS;
    const again = `trying again in ${slow ? 'an hour' : 'a minute'}`;
    if (err instanceof LibraryHistoryBusyError) log.warn(`${err.message} (${again})`);
    else log.error({ err }, `Could not bring the aggregates up to date after a restore, ${again}`);
    catchUpTimer = setTimeout(
      () => startCatchUp(log),
      slow ? SLOW_CATCH_UP_RETRY_MS : CATCH_UP_RETRY_MS
    );
    catchUpTimer.unref();
    if (!slow) return;
  }
  if (!signal.aborted) await startJobsUnlessDumping();
}

/** End it without waiting, since the query it is in can wait for a lock. */
function stopCatchUp(): void {
  if (catchUpTimer) clearTimeout(catchUpTimer);
  catchUpTimer = null;
  catchUp?.stop.abort();
}

/**
 * Orchestrate a full restore from a validated backup zip.
 *
 * This function is fire-and-forget — the caller returns immediately
 * and polls /health for progress.
 */
export async function orchestrateRestore(
  backupZipPath: string,
  app: FastifyInstance,
  metadata: BackupMetadata,
  loadAt: string
): Promise<void> {
  if (isRestoring()) {
    throw new Error('A restore is already in progress');
  }

  setRestoring(true);
  if (finishTimer) clearTimeout(finishTimer);
  finishTimer = null;
  pending = null;
  broughtUp = false;
  unrecorded = null;
  let shutDown = false;
  let swapping = false;

  try {
    setPhase('validating', 'Checking the backup...');
    // Written first, so a restore that is cut off reads as failed, and the start that picks it
    // up after a swap can still tell which backup it was
    ownRecord = {
      at: new Date().toISOString(),
      backupCreatedAt: metadata.createdAt,
      backupVersion: metadata.app.version,
      outcome: 'failed',
      reason: 'The restore was cut off before it finished.',
      keptDatabase: null,
    };
    await setSetting('lastRestore', ownRecord);

    const { dumpPath, tempDir } = await extractDump(backupZipPath);
    try {
      await checkDumpCompatibility(dumpPath);

      setPhase('shutting_down', 'Shutting down services...');
      shutDown = true;
      setServerMode('maintenance');
      stopCatchUp();
      // The mode change listener will stop poller, SSE, queues, Redis subscribers, etc.
      // Give services time to fully shut down
      await sleep(2000);

      setPhase('restoring_database', 'Restoring database from backup...');
      // Not awaited: it waits for running queries, and one can take hours. The swap ends them.
      closeDatabase().catch((err: unknown) => {
        app.log.warn({ err }, 'Closing the database pool failed');
      });
      const loaded = await loadBeside(dumpPath, loadAt, metadata.database.timescaleVersion);
      app.log.info('Backup loaded beside the live database');
      swapping = true;
      const incomplete = lackingPlays(loaded.plays, metadata);
      if (incomplete) {
        app.log.warn(
          incomplete,
          'The backup holds fewer plays than it lists, keeping the old data'
        );
      }
      const id = await swapIn({ ...loaded, ...(incomplete ? { incomplete } : {}) });
      pending = { id, starts: 1, kept: false };
      app.log.info('Restored database is live');
      // Its connections ended with the swap. It must not go on over the pool to the restored data
      await Promise.race([catchUp?.done, sleep(CATCH_UP_END_MS)]);
    } finally {
      await removeTempDir(tempDir);
    }

    await bringUpRestoredDatabase(app.log);
    broughtUp = true;

    // The recovery loop (already running from the maintenance mode transition)
    // will detect DB+Redis healthy, call initializeServices + initializePostListen,
    // and transition the server back to 'ready' mode.
    setPhase('restarting', 'Restarting services...');
  } catch (err) {
    app.log.error({ err, phase: lastPhase }, `Restore failed during phase: ${lastPhase}`);
    await handleFailedRestore(app.log, err, { shutDown, swapping });
  } finally {
    setRestoring(false);
    // Recovery loop will attempt normal recovery
  }
}

/** Backups made while TimescaleDB compressed can lack plays, and nothing else says so. */
function lackingPlays(plays: number, metadata: BackupMetadata): LastRestore['incomplete'] {
  const listed = metadata.counts?.sessions ?? 0;
  const { atLeast, share } = MORE_PLAYS_LISTED;
  return listed - plays > Math.max(atLeast, listed * share) ? { plays, listed } : undefined;
}

async function handleFailedRestore(
  log: FastifyBaseLogger,
  err: unknown,
  { shutDown, swapping }: { shutDown: boolean; swapping: boolean }
): Promise<void> {
  if (pending) {
    await handleFailedStart(log, err);
    return;
  }

  const reason = reasonOf(err);
  if (!shutDown) {
    // The pool is still serving requests and nothing has been touched
    await recordFailure(reason).catch((recordErr: unknown) => {
      log.error({ err: recordErr }, 'Could not record the failed restore');
    });
    setPhase('failed', UNCHANGED, reason, true);
    clearProgressLater();
    return;
  }

  // Up to the swap the live data is only read. The swap itself can go through and lose its answer.
  let unchanged = !swapping;
  try {
    const settled = await settleRestore();
    if (settled.state === 'swapped') {
      // The restored data is live and no start on it has been tried, so this counts as the first
      pending = { id: settled.id, starts: settled.starts, kept: false };
      await reinitDatabaseConsumers().catch((reinitErr: unknown) => {
        log.warn({ err: reinitErr }, 'Could not reconnect to the restored data yet');
      });
      await handleFailedStart(log, err);
      return;
    }
    unchanged = true;
    await reinitDatabaseConsumers();
    await recordFailure(reason);
  } catch (cleanupErr) {
    log.error({ err: cleanupErr }, 'Cleaning up after the failed restore failed too');
    if (unchanged) unrecorded = reason;
    // Best-effort pool recovery so recovery loop can at least connect
    await reinitDatabaseConsumers().catch((reinitErr: unknown) => {
      log.error({ err: reinitErr }, 'Reinit after failed restore also failed');
    });
  }
  if (unchanged) setPhase('failed', UNCHANGED, reason, true);
  else setPhase('failed', 'Restore failed. Tracearr will try to recover.', reason);
}
