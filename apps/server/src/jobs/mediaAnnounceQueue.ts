/**
 * Media Announce Queue - the timer of each held batch of episodes
 *
 * One delayed job per batch, deduplicated on the batch: arming it again while it waits moves
 * it to the new delay, and arming it while it sends queues one more send for what arrived
 * meanwhile. Not on the library-sync queue, whose one-at-a-time worker would hold a send
 * behind a running sync.
 */

import { createHash } from 'node:crypto';
import { Queue, Worker, type Job, type ConnectionOptions } from 'bullmq';
import { getBullPrefix, queueConnectionOptions } from './queueConnection.js';
import { WORKER_DEFAULTS, registerQueue, registerWorker } from './jobSafety.js';
import { isMaintenance } from '../serverState.js';
import { readEvaluationServer } from '../services/automations/events/contextAssembly.js';
import { mediaAddedRules } from '../services/automations/events/producers.js';
import { dispatchMediaChanges, type CollectedChange } from '../services/library/mediaAnnounce.js';
import {
  MEDIA_HOLD_CEILING_MS,
  MEDIA_HOLD_TTL_SECONDS,
  claimHold,
  claimedRowCount,
  loadSyncedMediaRows,
  releaseHold,
  type HoldKey,
} from '../services/library/mediaHold.js';

const QUEUE_NAME = 'media-announce';

let connectionOptions: ConnectionOptions | null = null;
let mediaAnnounceQueue: Queue<HoldKey> | null = null;
let mediaAnnounceWorker: Worker<HoldKey> | null = null;

export function initMediaAnnounceQueue(redisUrl: string): void {
  if (mediaAnnounceQueue) {
    console.log('[MediaAnnounce] Queue already initialized');
    return;
  }

  connectionOptions = queueConnectionOptions(redisUrl);

  mediaAnnounceQueue = new Queue<HoldKey>(QUEUE_NAME, {
    connection: connectionOptions,
    prefix: getBullPrefix(),
    defaultJobOptions: {
      // Rides out about five minutes of database or Redis trouble before a claim is stranded
      attempts: 6,
      backoff: {
        type: 'exponential',
        delay: 10_000, // 10s, 20s, 40s, 80s, 160s
      },
      removeOnComplete: {
        count: 500,
        age: 24 * 60 * 60, // 24h
      },
      removeOnFail: {
        count: 500,
        age: 7 * 24 * 60 * 60, // 7 days
      },
    },
  });
  mediaAnnounceQueue.on('error', (err) => {
    if (!isMaintenance()) console.error('[MediaAnnounce] Queue error:', err);
  });
  registerQueue(mediaAnnounceQueue);

  console.log('[MediaAnnounce] Queue initialized');
}

export function startMediaAnnounceWorker(): void {
  if (!connectionOptions) {
    throw new Error('Media announce queue not initialized. Call initMediaAnnounceQueue first.');
  }

  if (mediaAnnounceWorker) {
    console.log('[MediaAnnounce] Worker already running');
    return;
  }

  mediaAnnounceWorker = new Worker<HoldKey>(
    QUEUE_NAME,
    async (job: Job<HoldKey>) => {
      try {
        await sendHeldBatch(job.data);
      } catch (error) {
        console.error(`[MediaAnnounce] Job ${job.id} failed:`, error);
        throw error;
      }
    },
    {
      connection: connectionOptions,
      prefix: getBullPrefix(),
      concurrency: 5,
      ...WORKER_DEFAULTS,
    }
  );
  registerWorker(mediaAnnounceWorker);

  mediaAnnounceWorker.on('error', (error) => {
    if (!isMaintenance()) console.error('[MediaAnnounce] Worker error:', error);
  });

  mediaAnnounceWorker.on('failed', (job) => {
    if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
    void claimedRowCount(job.data)
      .then((rows) => {
        console.error(
          `[MediaAnnounce] Job ${job.id} gave up after ${job.attemptsMade} attempts; ${rows} claimed rows stay held for the next send of this show, or until they expire ${MEDIA_HOLD_TTL_SECONDS / 3600} hours after the last claim`
        );
      })
      .catch((err: unknown) => {
        console.error(
          `[MediaAnnounce] Job ${job.id} gave up; its claimed rows could not be counted:`,
          err
        );
      });
  });

  console.log('[MediaAnnounce] Worker started');
}

export async function shutdownMediaAnnounceQueue(): Promise<void> {
  console.log('[MediaAnnounce] Shutting down...');

  if (mediaAnnounceWorker) {
    await mediaAnnounceWorker.close();
    mediaAnnounceWorker = null;
  }

  if (mediaAnnounceQueue) {
    await mediaAnnounceQueue.close();
    mediaAnnounceQueue = null;
  }

  connectionOptions = null;

  console.log('[MediaAnnounce] Shutdown complete');
}

/** The rule's wait, cut to what is left of the batch's ceiling. */
export function holdDelayMs(waitMs: number, openedAt: number, now: number): number {
  return Math.max(0, Math.min(waitMs, openedAt + MEDIA_HOLD_CEILING_MS - now));
}

/**
 * Arms the batch's timer; the caller writes the rows first. Throws when the queue is not
 * running, so the caller sends at once rather than leave the rows with no timer.
 */
export async function armMediaAnnounce(key: HoldKey, delayMs: number): Promise<void> {
  if (!mediaAnnounceQueue) throw new Error('Media announce queue not initialized');
  // A rating key is free text from the media server; the digest keeps the id one length and
  // character set.
  const id = createHash('sha256')
    .update(JSON.stringify([key.serverId, key.showKey, key.automationId]))
    .digest('hex');
  await mediaAnnounceQueue.add('send', key, {
    delay: delayMs,
    deduplication: { id, reschedule: true, keepLastIfActive: true },
  });
}

/**
 * Sends a held batch to its own rule, a claim at a time until none is left. A failed read
 * throws with the claim still held, so the retry claims the same rows. A failed dispatch does
 * not: the producer logs it, as it does at the end of a sync, and the claim is released. Rows
 * held while a claim was out go out after it as a claim of their own: an arm during a retry's
 * backoff moves that retry, and queues no send.
 */
export async function sendHeldBatch(key: HoldKey): Promise<void> {
  for (let held = await claimHold(key); held.length > 0; held = await claimHold(key)) {
    const rows = await loadSyncedMediaRows(held.map((entry) => entry.libraryItemId));
    const server = await readEvaluationServer(key.serverId);
    const rules = server ? await mediaAddedRules(key.serverId) : [];
    if (!server || !rules.some((rule) => rule.automationId === key.automationId)) {
      await releaseHold(key);
      return;
    }

    // In arrival order, which the collapse keeps; a row removed during the wait drops out.
    const byId = new Map(rows.map((row) => [row.id, row]));
    const collected = held.flatMap(
      ({ libraryItemId, libraryId, libraryName }): CollectedChange[] => {
        const row = byId.get(libraryItemId);
        return row ? [{ change: { kind: 'added', row }, libraryId, libraryName }] : [];
      }
    );
    await dispatchMediaChanges({
      server,
      collected,
      only: [key.automationId],
      seasonsRequired: true,
    });
    await releaseHold(key);
  }
}
