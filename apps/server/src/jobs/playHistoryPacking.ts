/**
 * Work on packed plays that goes on in the background, a chunk at a time: the plays of combined
 * accounts move to the account they went into, and chunks that an earlier release packed are packed
 * by server (db/sessionPacking.ts).
 *
 * The database says what is left, so a restart goes on where it stopped. It works in short
 * stretches, each holding the lock on jobs and the one on dumps, with time in between for whoever
 * waits for those, and it rests after each chunk for longer than the chunk took.
 */

import type { RunningTask } from '@tracearr/shared';
import { liveDatabaseName, withDatabase } from '../db/connection.js';
import {
  analyzePackedSessionChunks,
  knowsPackedChunks,
  packSessionChunk,
  packedSessionChunks,
  shrinkPackedSessionChunks,
  unpackSessionChunk,
} from '../db/sessionPacking.js';
import { getTimescaleStatus } from '../db/timescale.js';
import { isMaintenance } from '../serverState.js';
import {
  finishFold,
  foldNextChunk,
  nextFold,
  whenAccountFolds,
} from '../services/accountFolding.js';
import { whileNoJobRuns } from '../services/databaseDump.js';
import { freeBytesOnServer } from '../services/restoreDatabase.js';
import { isImportWaiting } from './heavyOpsLock.js';
import { isLibrarySyncRunning } from './librarySyncQueue.js';

/** Once the server is up and past the rush of its start */
const FIRST_LOOK_MS = 2 * 60 * 1000;
/** TimescaleDB packs new ones, and a restored backup can bring some that were packed the old way */
const LOOK_AGAIN_MS = 60 * 60 * 1000;
const STRETCH_MS = 20_000;
/** Longer than a waiting job takes to try the lock again */
const GAP_MS = 10_000;
const FULL_DISK_WAIT_MS = 24 * 60 * 60 * 1000;
const MIN_REST_MS = 250;
/** Of what the largest chunk takes unpacked: itself, its packed copy and the log of both */
const SPACE_FACTOR = 3;
const SPARE_BYTES = 512 * 1024 * 1024;
/** Chunks that fail for a reason of their own, before it is left for the next start */
const MAX_FAILED_CHUNKS = 3;

/** Somebody else has the chunk: a page that reads for long, or the compression policy */
const IN_USE = new Set(['55P03', '40P01', '40001', '42710']);
/** Nothing to do with the chunk: no connection, a database on its way down, a full disk */
const NOT_THE_CHUNK = /^(E[A-Z]+|08...|57P..|53100)$/;

let timer: NodeJS.Timeout | null = null;
let working = false;
let stopped = false;
let repacking = false;
let task: RunningTask | null = null;
const failedChunks = new Set<string>();
/** Unpacked, and not packed again because somebody read it at that moment */
let unpacked: string | null = null;

let tellsSpace = true;

const freeBytes = () => withDatabase(liveDatabaseName(), 'tracearr-packing', freeBytesOnServer);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (err: unknown): string | undefined =>
  (err as { cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;

export function startPlayHistoryPacking(): void {
  stopped = false;
  whenAccountFolds(() => {
    if (!stopped && !working) look(0);
  });
  look(FIRST_LOOK_MS);
}

export function stopPlayHistoryPacking(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}

/** For the list of running tasks, while there is something to do */
export function playHistoryPackingTask(): RunningTask | null {
  return task;
}

function look(delayMs: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void work(), delayMs);
  timer.unref();
}

async function work(): Promise<void> {
  working = true;
  let next = LOOK_AGAIN_MS;
  try {
    next = await workStretch();
  } catch (err) {
    console.warn('[PlayHistory] Could not go on with the stored plays, will retry:', err);
  } finally {
    working = false;
    if (next === LOOK_AGAIN_MS) task = null;
    if (!stopped) look(next);
  }
}

async function othersWait(): Promise<boolean> {
  return stopped || isMaintenance() || (await isImportWaiting()) || (await isLibrarySyncRunning());
}

/** One stretch of work, and when to look again. */
export async function workStretch(): Promise<number> {
  if (isMaintenance() || !(await getTimescaleStatus()).sessionsIsHypertable) return LOOK_AGAIN_MS;
  const fold = await nextFold();
  if (fold) {
    show('Combining accounts', 'Moving old plays to the account that stays...', null);
    let left = true;
    await inStretch(async () => (left = await foldNextChunk(fold)), 1);
    if (!left) await finishFold(fold);
    return GAP_MS;
  }
  if (!(await knowsPackedChunks())) return LOOK_AGAIN_MS;
  const next = await packStretch();
  try {
    await analyzePackedSessionChunks();
    await shrinkPackedSessionChunks();
  } catch (err) {
    if (!IN_USE.has(codeOf(err) ?? '')) throw err;
  }
  return next;
}

async function packStretch(): Promise<number> {
  const chunks = await packedSessionChunks();
  const toRepack = chunks.toRepack.filter((chunk) => !failedChunks.has(chunk));
  if (unpacked) toRepack.unshift(unpacked);
  if (toRepack.length === 0 || failedChunks.size >= MAX_FAILED_CHUNKS) {
    if (repacking && failedChunks.size === 0) {
      console.log('[PlayHistory] The play history is packed again');
    }
    repacking = false;
    return LOOK_AGAIN_MS;
  }

  const needed = SPACE_FACTOR * chunks.largestBytes + SPARE_BYTES;
  const free = tellsSpace ? await freeBytes() : null;
  // Asked only once where the server does not say, as the answer is logged
  tellsSpace = free !== null;
  if (free !== null && free < needed) {
    console.warn(
      `[PlayHistory] Stored plays could take less space, but packing them again needs about ${Math.ceil(needed / 1024 ** 2)} MB free on the disk of the database; looking again tomorrow`
    );
    task = null;
    return FULL_DISK_WAIT_MS;
  }

  if (!repacking) {
    repacking = true;
    console.log(
      `[PlayHistory] Packing ${toRepack.length} part(s) of the play history again in the background, which makes it smaller`
    );
  }
  const report = () =>
    show(
      'Pack Play History',
      'Making the stored play history smaller...',
      Math.round((100 * (chunks.total - toRepack.length)) / Math.max(1, chunks.total))
    );
  report();
  await inStretch(async () => {
    const chunk = toRepack.shift();
    if (!chunk) return false;
    await repack(chunk);
    report();
    return toRepack.length > 0;
  }, 3);
  return GAP_MS;
}

async function repack(chunk: string): Promise<void> {
  try {
    if (chunk !== unpacked) await unpackSessionChunk(chunk);
    unpacked = chunk;
    await packSessionChunk(chunk);
    unpacked = null;
  } catch (err) {
    const code = codeOf(err);
    if (code && IN_USE.has(code)) return;
    if (!code || NOT_THE_CHUNK.test(code)) throw err;
    failedChunks.add(chunk);
    unpacked = null;
    console.warn(`[PlayHistory] ${chunk} stays as it was packed:`, err);
  }
}

/** Repeats a step until it has nothing left, the time is up or somebody waits. */
async function inStretch(step: () => Promise<boolean>, restFactor: number): Promise<void> {
  await whileNoJobRuns('Packing the play history', async () => {
    const until = Date.now() + STRETCH_MS;
    while (Date.now() < until && !(await othersWait())) {
      const startedAt = Date.now();
      if (!(await step())) return;
      await sleep(Math.max(MIN_REST_MS, restFactor * (Date.now() - startedAt)));
    }
  });
}

function show(name: string, message: string, progress: number | null): void {
  task = {
    id: 'play-history',
    type: 'maintenance',
    name,
    status: 'running',
    progress,
    message,
    startedAt: task?.name === name ? task.startedAt : new Date().toISOString(),
  };
}
