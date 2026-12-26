/**
 * Dumps the live database into a file that holds everything.
 *
 * pg_dump reads from one snapshot, but TRUNCATE ignores snapshots, and TimescaleDB truncates a chunk
 * once it has compressed it. A chunk compressed between pg_dump's snapshot and its lock on that
 * chunk is read as empty, and pg_dump exits 0 without its plays.
 */

import { randomUUID } from 'node:crypto';
import { ADVISORY_LOCKS } from '../db/advisoryLocks.js';
import { liveDatabaseName, setBackgroundWorkers, withDatabase } from '../db/connection.js';
import {
  acquireHeavyOpsLock,
  releaseHeavyOpsLock,
  startHeavyOpsLockHeartbeat,
} from '../jobs/heavyOpsLock.js';
import { getSetting, setSetting } from './settings.js';

const ATTEMPTS = 3;

/** Keeps away what compresses, decompresses or drops chunks: TimescaleDB's jobs and our own. */
async function withChunkJobsPaused<T>(run: () => Promise<T>): Promise<T> {
  const jobId = `backup-${randomUUID()}`;
  const runToken = randomUUID();
  let release = (): Promise<unknown> => Promise.resolve();
  try {
    const holder = await acquireHeavyOpsLock('maintenance', jobId, 'Creating a backup', runToken);
    if (holder) {
      // An import can hold it for hours. The check after the dump covers what it does.
      console.log(`[Backup] Backing up beside a running job: ${holder.description}`);
    } else {
      const stopHeartbeat = startHeavyOpsLockHeartbeat(jobId, runToken);
      release = () => {
        stopHeartbeat();
        return releaseHeavyOpsLock(jobId);
      };
    }
  } catch (err) {
    console.warn('[Backup] Could not take the maintenance lock, backing up without it:', err);
  }

  try {
    return await withWorkersStopped(run);
  } finally {
    await release().catch((err: unknown) => {
      console.warn('[Backup] Could not release the maintenance lock:', err);
    });
  }
}

/**
 * This process can die at any moment, and TimescaleDB does not start its jobs by itself. So a note in
 * the database says that they are off for a dump, and a shared lock, which goes with its connection,
 * that the dump still runs. A note without a lock is for resumeStoppedJobs.
 */
async function withWorkersStopped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await withDatabase(liveDatabaseName(), 'tracearr-backup', async (client) => {
      await client.query('SET idle_session_timeout = 0');
      await client.query('SELECT pg_advisory_lock_shared($1)', [ADVISORY_LOCKS.databaseDump]);
      try {
        // Without the note they stay on. A dump that they change is made again
        await setSetting('jobsStoppedForDump', true);
        await setBackgroundWorkers('stop');
      } catch (err) {
        console.warn('[Backup] Backing up beside the jobs of TimescaleDB:', err);
      }
      return run();
    });
  } finally {
    await resumeStoppedJobs().catch((err: unknown) => {
      console.warn('[Backup] Could not start the jobs of TimescaleDB, will retry:', err);
    });
  }
}

/** Runs it unless a dump runs, in any process, and keeps a new one from starting meanwhile. */
async function unlessDumping(run: () => Promise<void>): Promise<void> {
  await withDatabase(liveDatabaseName(), 'tracearr-backup', async (client) => {
    const { rows } = await client.query<{ free: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS free',
      [ADVISORY_LOCKS.databaseDump]
    );
    if (rows[0]?.free) await run();
  });
}

/** Turn TimescaleDB's jobs on. A dump that runs turns them on when it ends. */
export async function startJobsUnlessDumping(): Promise<void> {
  await unlessDumping(async () => {
    await setBackgroundWorkers('start');
  });
}

/**
 * Turn TimescaleDB's jobs on again when a dump turned them off and none runs any more, in any process.
 * Jobs that an owner stopped have no note and stay off until the next start. After a restore they wait
 * until its aggregates are filled.
 */
export async function resumeStoppedJobs(): Promise<void> {
  if (!(await getSetting('jobsStoppedForDump'))) return;
  await unlessDumping(async () => {
    if (await getSetting('aggregatesBehind')) return;
    if (await setBackgroundWorkers('start')) await setSetting('jobsStoppedForDump', false);
  });
}

/** The file each table is stored in, by table. */
type TableFiles = Map<number, number>;

function readTableFiles(): Promise<TableFiles> {
  return withDatabase(liveDatabaseName(), 'tracearr-backup', async (client) => {
    const { rows } = await client.query<{ oid: number; file: number }>(
      `SELECT c.oid, c.relfilenode AS file FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`
    );
    return new Map(rows.map(({ oid, file }) => [oid, file]));
  });
}

/**
 * Whether any table was truncated, rewritten or dropped in between. The first two give it a new
 * file, and a new table starts out with one numbered like itself.
 */
function changedInBetween(before: TableFiles, after: TableFiles): boolean {
  return (
    [...before].some(([oid, file]) => after.get(oid) !== file) ||
    [...after].some(([oid, file]) => !before.has(oid) && file !== oid)
  );
}

/**
 * Run `dump` until nothing happened to the tables meanwhile. It fails by itself when a table it was
 * about to read is gone. `signal` ends it, and the jobs are on again by then.
 */
export async function dumpWhole(dump: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  await withChunkJobsPaused(async () => {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      signal?.throwIfAborted();
      const before = await readTableFiles();
      const failure = await dump().then(
        () => null,
        (err: unknown) => ({ err })
      );
      signal?.throwIfAborted();
      if (!changedInBetween(before, await readTableFiles())) {
        if (failure) throw failure.err;
        return;
      }
      console.warn(`[Backup] Tables changed during the backup (try ${attempt} of ${ATTEMPTS})`);
    }
    throw new Error(
      'The database changed while it was being backed up, so the backup could lack plays and was ' +
        'not kept. This happens while old data is being compressed or cleaned up. Try again in a ' +
        'few minutes.'
    );
  });
}
