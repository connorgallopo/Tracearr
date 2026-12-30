/**
 * What a start runs, what happens when one fails, and the loop that tries again. index.ts supplies
 * the two halves of a start; it runs side effects when it is loaded, so this lives beside it.
 */

import type { FastifyBaseLogger } from 'fastify';
import { Redis } from 'ioredis';
import { canStartOnDatabase, checkDatabaseConnection } from '../db/client.js';
import { canUpdateTimescale, pendingTimescaleUpdate } from '../db/extensionUpdate.js';
import { pickRecoveryIntervalMs, type InitFailureKind } from './bootRecovery.js';
import {
  isMaintenance,
  isRedisHealthy,
  isRestoring,
  isServicesInitialized,
  setDbHealthy,
  setInitStep,
  setLastMigrationError,
  setRedisHealthy,
  setRestoreProgress,
  setServerMode,
} from '../serverState.js';
import { whileNoJobRuns } from '../services/databaseDump.js';
import {
  confirmRestore,
  handleFailedStart,
  isRestorePending,
} from '../services/restoreOrchestrator.js';
import { getSetting } from '../services/settings.js';

const RECOVERY_INTERVAL_MS = 10_000;
// A migration failure is usually deterministic (bad SQL, missing privilege) rather
// than a transient outage, so retry it more slowly than the plain connectivity probe.
const MIGRATION_RETRY_INTERVAL_MS = 60_000;

const PROBE_WAIT_MS = 10_000;

const retryIntervalMs = (kind: InitFailureKind) =>
  pickRecoveryIntervalMs(kind, RECOVERY_INTERVAL_MS, MIGRATION_RETRY_INTERVAL_MS);

export interface StartSteps {
  /** Everything up to 'ready'. Settles a restore that was cut off before it touches the data. */
  initializeServices: () => Promise<void>;
  /** WebSocket, pub/sub subscriber, poller, SSE. */
  initializePostListen: () => Promise<void>;
}

let recoveryInterval: ReturnType<typeof setInterval> | null = null;

export async function probeRedis(): Promise<boolean> {
  const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null, // Don't retry for the probe
  });
  client.on('error', () => undefined); // Suppress, failure is handled via catch
  const answer = client.connect().then(() => client.ping());
  let timer: NodeJS.Timeout | undefined;
  // connectTimeout ends once the connection is open, whether Redis answers on it or not
  const tooLate = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, PROBE_WAIT_MS, null);
  });
  try {
    return (await Promise.race([answer, tooLate])) === 'PONG';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    client.disconnect();
  }
}

/**
 * Run a whole start. One that fails leaves the server in maintenance (API 503s, /health and the
 * SPA maintenance page stay reachable) and is tried again on an interval instead of exiting:
 * exiting would restart the container into the exact same failure, forever.
 */
export async function runStart(log: FastifyBaseLogger, steps: StartSteps): Promise<void> {
  try {
    await steps.initializeServices();
    await steps.initializePostListen();
  } catch (err) {
    log.error({ err }, 'Failed to initialize services - staying in MAINTENANCE mode, will retry');
    setLastMigrationError('migration or startup initialization failed - see server logs');
    setInitStep(null);
    setServerMode('maintenance');
    const retryInMs = await handleFailedStart(log, err);
    startRecoveryLoop(log, steps, retryInMs ?? retryIntervalMs('migration'));
    return;
  }
  // Finishing a restore goes on beside a server that is ready
  const finishing = confirmRestore(log);
  setRestoreProgress(null);
  log.info('Server transitioned to READY mode');
  await finishing;
}

export function stopRecoveryLoop(): void {
  if (recoveryInterval) {
    clearInterval(recoveryInterval);
    recoveryInterval = null;
  }
}

/** Probes DB/Redis and transitions out of maintenance mode. */
export function startRecoveryLoop(
  log: FastifyBaseLogger,
  steps: StartSteps,
  intervalMs: number = retryIntervalMs('connectivity')
): void {
  stopRecoveryLoop();
  let tickInFlight = false;
  recoveryInterval = setInterval(() => {
    void (async () => {
      // A probe against a hung-but-connected Postgres can outlive the
      // interval; without this guard two ticks could both reach
      // initializeServices and double-start every queue worker
      if (tickInFlight) return;
      tickInFlight = true;
      try {
        await runRecoveryTick(log, steps);
      } finally {
        tickInFlight = false;
      }
    })();
  }, intervalMs);
}

async function runRecoveryTick(log: FastifyBaseLogger, steps: StartSteps): Promise<void> {
  if (isRestoring()) {
    log.info('Recovery check skipped, restore in progress');
    return;
  }

  log.info('Recovery check: probing database and Redis...');

  const dbOk = await canStartOnDatabase();
  setDbHealthy(dbOk);
  const redisOk = await probeRedis();
  setRedisHealthy(redisOk);

  if (dbOk && redisOk) {
    stopRecoveryLoop();
    log.info('Database and Redis are now available, initializing services...');
    await runStart(log, steps);
  } else {
    log.info(`Recovery check: services still unavailable (db:${dbOk}, redis:${redisOk})`);
  }
}

/** The main Redis client reconnected after it was lost while the server ran. */
export async function handleRedisReady(log: FastifyBaseLogger): Promise<void> {
  setRedisHealthy(true);
  if (!isServicesInitialized() || !isMaintenance()) return;

  // Redis is back, so verify DB is also reachable before going ready
  const dbOk = await checkDatabaseConnection();
  // Maintenance may have begun for another reason during that check, a restore for one
  if (!isServicesInitialized()) return;
  if (dbOk) {
    log.info('Redis reconnected and database is reachable, returning to READY mode');
    setServerMode('ready');
  } else {
    log.warn('Redis reconnected but database is still unreachable, staying in MAINTENANCE mode');
  }
}

const isServing = () => isServicesInitialized() && !isMaintenance();

/** Start again when TimescaleDB can be updated, which only a start does. */
async function restartForTimescale(log: FastifyBaseLogger): Promise<void> {
  const pending = await pendingTimescaleUpdate();
  if (pending === 'changed' && isServing()) {
    log.warn('The database server has a newer TimescaleDB now, starting again to update to it');
    setServerMode('maintenance');
  }
  if (pending !== 'retry') return;

  // The jobs of TimescaleDB stay off until a restore is caught up, and an update starts them
  if (isRestorePending() || (await getSetting('aggregatesBehind'))) return;
  await whileNoJobRuns('Updating TimescaleDB', async () => {
    if (!(await canUpdateTimescale(log)) || !isServing()) return;
    log.warn('TimescaleDB can be updated now, starting again to do it');
    setServerMode('maintenance');
  });
}

/** pg-pool doesn't notify on connection loss, so the running server polls with this. */
export async function runDatabaseHealthCheck(
  log: FastifyBaseLogger,
  refresh: { found: () => Promise<void>; lost: () => void }
): Promise<void> {
  if (!isServicesInitialized()) return;

  const dbOk = await checkDatabaseConnection();
  // Maintenance may have begun during that check, and the recovery loop is the way out of it
  if (!isServicesInitialized()) return;
  setDbHealthy(dbOk);

  if (dbOk && !isMaintenance()) {
    await restartForTimescale(log).catch((err: unknown) => {
      log.warn({ err }, 'Could not look whether TimescaleDB needs an update');
    });
    if (!isServicesInitialized() || isMaintenance()) return;
  }

  if (dbOk) await refresh.found();
  else refresh.lost();

  if (!dbOk && !isMaintenance()) {
    log.warn('Database connection lost, entering MAINTENANCE mode');
    setServerMode('maintenance');
  } else if (dbOk && isMaintenance() && isRedisHealthy()) {
    log.info('Database reconnected and Redis is ready, returning to READY mode');
    setServerMode('ready');
  }
}
