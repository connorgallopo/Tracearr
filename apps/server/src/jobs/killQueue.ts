/**
 * Kill Queue - BullMQ-based delayed stream termination with re-verification
 *
 * kill_stream actions enqueue here instead of terminating inline. delay_seconds
 * (0 if unset) becomes the sustain window: the worker waits that long, then
 * calls reverifyKillCondition to check the match still holds against current
 * state before actually terminating. This closes the gap where a rule match
 * and the kill itself used to happen in the same instant with no chance for
 * the underlying condition to have already cleared.
 *
 * message_client actions ride the same queue: the media server can take seconds to answer, and
 * the poll that matched the rule must not wait for it.
 */

import { DelayedError, Queue, Worker, type Job, type ConnectionOptions } from 'bullmq';
import { TIME_MS, type Action } from '@tracearr/shared';
import {
  getActionExecutorDeps,
  cooldownTargetId,
  type ActionResult,
} from '../services/automations/executors/index.js';
import { getBullPrefix, queueConnectionOptions } from './queueConnection.js';
import { WORKER_DEFAULTS, registerQueue, registerWorker, yieldJob } from './jobSafety.js';
import { getServerMode, isMaintenance } from '../serverState.js';
import {
  reverifyKillCondition,
  type ReverifyKillConditionResult,
} from '../services/automations/reverify.js';
import { actionStep, appendRunSteps, releaseRun } from '../services/automations/runRecorder.js';
import { storeActionResults } from '../services/automations/v2Integration.js';

const QUEUE_NAME = 'kill-stream';

/**
 * How long a job waits for its streams to be seen again once Tracearr is ready. The worker starts
 * before the first poll; a server still unread by the end of this is not answering a stop either.
 */
const FIRST_LOOK_MS = 2 * TIME_MS.MINUTE;
/** How soon a stop looks again while its rule's message is still on the way. */
const MESSAGE_RECHECK_MS = 200;
/** The same for a message on its way longer than SLOW_MESSAGE_MS, whose server is slow to answer. */
const SLOW_MESSAGE_RECHECK_MS = TIME_MS.SECOND;
const SLOW_MESSAGE_MS = 2 * TIME_MS.SECOND;
/** A message is about what is on the screen now; past this the device can be playing something else. */
const MESSAGE_MAX_AGE_MS = TIME_MS.MINUTE;
/** Job states in which a stop has yet to finish. */
const UNFINISHED_STATES: readonly string[] = ['active', 'waiting', 'delayed', 'prioritized'];
/** The progress of a job that is past its check, from before it asks the server until it is done. */
const STOPPING = 'stopping';

export interface KillJobData {
  /** Session actually terminated by this job. Each resolved target of a
   *  multi-target match gets its own job keyed by this id. */
  targetSessionId: string;
  /** Session whose match produced this kill. reverify rebuilds the evaluation
   *  context from THIS session (not the target) so the re-check reproduces the
   *  match live evaluation made, even when the target is a sibling
   *  session/server. Equals targetSessionId for target: 'triggering'. */
  triggeringSessionId: string;
  serverId: string;
  ruleId: string;
  /** Violation the kill_stream match created; null when the match created no violation. */
  violationId: string | null;
  message?: string;
  /**
   * Identity's server_user ids as captured at match time (enforceAcrossServers
   * rules only). Informational/audit only - reverifyKillCondition re-derives
   * current membership rather than trusting this snapshot, since it can go
   * stale during the delay window before the job fires.
   */
  identityServerUserIds?: string[];
  /** Rule's cooldown_minutes at match time; arms only when the outcome is 'killed'. */
  cooldownMinutes?: number;
  /** Triggering session's owner - cooldown keys off the account that matched
   *  the rule, not necessarily the target session's owner (enforceAcrossServers
   *  can target sibling-account sessions). */
  triggeringServerUserId?: string;
  /** Both sessions' starts as ISO strings, so reverify reads each from its own chunks. */
  targetStartedAt?: string;
  triggeringStartedAt?: string;
}

export interface MessageJobData {
  /** The stream to show the message on; a match with several targets has a job for each. */
  sessionId: string;
  sessionStartedAt: string;
  /** The stream was over when the automation ran, so its being stopped is no reason to skip. */
  streamEnded: boolean;
  message: string;
  ruleId: string;
  violationId: string | null;
}

type StreamJobData = KillJobData | MessageJobData;

const MESSAGE_JOB = 'message';
const isMessageJob = (job: Job<StreamJobData>): job is Job<MessageJobData> =>
  job.name === MESSAGE_JOB;

let connectionOptions: ConnectionOptions | null = null;
let killQueue: Queue<StreamJobData> | null = null;
let killWorker: Worker<StreamJobData> | null = null;
/** An outage restarts the worker in the same process, so this is the worker's start, not the module's. */
let workerStartedAt: Date | null = null;
/** When a job first found the server ready after that start, which is when polling is under way. */
let readySince: number | null = null;

/**
 * Initialize the kill queue with a Redis connection.
 */
export function initKillQueue(redisUrl: string): void {
  if (killQueue) {
    console.log('[KillQueue] Queue already initialized');
    return;
  }

  connectionOptions = queueConnectionOptions(redisUrl);
  const bullPrefix = getBullPrefix();

  killQueue = new Queue<StreamJobData>(QUEUE_NAME, {
    connection: connectionOptions,
    prefix: bullPrefix,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 2000, // 2s, 4s, 8s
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
  killQueue.on('error', (err) => {
    if (!isMaintenance()) console.error('[KillQueue] Queue error:', err);
  });
  registerQueue(killQueue);

  console.log('[KillQueue] Queue initialized');
}

/**
 * Start the kill worker to process queued jobs.
 */
export function startKillWorker(): void {
  if (!connectionOptions) {
    throw new Error('Kill queue not initialized. Call initKillQueue first.');
  }

  if (killWorker) {
    console.log('[KillQueue] Worker already running');
    return;
  }

  workerStartedAt = new Date();
  readySince = null;
  const bullPrefix = getBullPrefix();

  killWorker = new Worker<StreamJobData>(
    QUEUE_NAME,
    async (job: Job<StreamJobData>, token?: string) => {
      const startTime = Date.now();
      try {
        if (isMessageJob(job)) await processMessageJob(job);
        else await processKillJob(job as Job<KillJobData>, token);
        console.log(`[KillQueue] Job ${job.id} processed in ${Date.now() - startTime}ms`);
      } catch (error) {
        if (error instanceof DelayedError) throw error;
        console.error(`[KillQueue] Job ${job.id} failed after ${Date.now() - startTime}ms:`, error);
        throw error; // Re-throw to trigger BullMQ retry
      }
    },
    {
      connection: connectionOptions,
      prefix: bullPrefix,
      concurrency: 5,
      ...WORKER_DEFAULTS,
    }
  );
  registerWorker(killWorker);

  killWorker.on('error', (error) => {
    if (!isMaintenance()) console.error('[KillQueue] Worker error:', error);
  });

  console.log('[KillQueue] Worker started');
}

/** Streams last seen before this cannot be judged yet; undefined once there is no need to wait. */
function waitForStreamsSeenSince(): Date | undefined {
  if (!workerStartedAt) return undefined;
  if (getServerMode() !== 'ready') return workerStartedAt;
  readySince ??= Date.now();
  return Date.now() - readySince < FIRST_LOOK_MS ? workerStartedAt : undefined;
}

/** Whether the job of the same match that stops the triggering session is still queued or running. */
async function triggerStopPending(data: KillJobData): Promise<boolean> {
  if (!killQueue || !data.violationId) return false;
  const state = await killQueue.getJobState(
    buildJobId(data.violationId, data.triggeringSessionId, data.ruleId, Date.now())
  );
  return UNFINISHED_STATES.includes(state);
}

/**
 * How long to leave the same rule's message to be shown on the stream this job stops, or null when
 * there is none on its way.
 */
async function waitForMessageMs(data: KillJobData): Promise<number | null> {
  if (!killQueue) return null;
  const message = (await killQueue.getJobs(['active', 'waiting', 'prioritized'])).find(
    (job) =>
      isMessageJob(job) &&
      job.data.ruleId === data.ruleId &&
      job.data.sessionId === data.targetSessionId
  );
  if (!message) return null;
  return Date.now() - message.timestamp < SLOW_MESSAGE_MS
    ? MESSAGE_RECHECK_MS
    : SLOW_MESSAGE_RECHECK_MS;
}

/** Whether another job of the same match is stopping its stream right now. */
async function siblingStopUnderWay(data: KillJobData): Promise<boolean> {
  if (!killQueue || !data.violationId) return false;
  return (await killQueue.getActive()).some(
    (job) =>
      !isMessageJob(job) &&
      job.progress === STOPPING &&
      job.data.violationId === data.violationId &&
      (job.data as KillJobData).targetSessionId !== data.targetSessionId
  );
}

/** Map a reverify outcome to the ActionResult shape storeActionResults persists. */
function outcomeToActionResult(result: ReverifyKillConditionResult): ActionResult {
  const action: Action = { type: 'kill_stream' };

  if (result.outcome === 'killed') {
    return { action, success: true, skipped: false, message: 'killed' };
  }
  if (result.outcome === 'failed' || result.outcome === 'refused') {
    return { action, success: false, message: result.error ?? result.outcome };
  }
  return { action, success: true, skipped: true, skipReason: result.skipReason ?? result.outcome };
}

/**
 * Process a single kill job: re-verify against current state, terminate if
 * still warranted, and persist the outcome against the originating violation.
 */
export async function processKillJob(job: Job<KillJobData>, token?: string): Promise<void> {
  const {
    triggeringSessionId,
    targetSessionId,
    serverId,
    ruleId,
    violationId,
    message,
    cooldownMinutes,
    triggeringServerUserId,
    targetStartedAt,
    triggeringStartedAt,
  } = job.data;

  // attemptsMade counts completed failed attempts (0 on a job's first run), so
  // > 0 means a prior run of this exact job already got past reverify - only
  // relevant for the idempotency check inside reverifyKillCondition.
  const isRetry = job.attemptsMade > 0;
  // Left by an attempt whose stop failed. Two jobs that wait for each other would never finish.
  if (job.progress === STOPPING) await job.updateProgress(0);
  // A stopped stream has nowhere to show it. A message is tried once, so this ends.
  const messageWaitMs = await waitForMessageMs(job.data);
  if (messageWaitMs !== null) await yieldJob(job, token, messageWaitMs);

  const result = await reverifyKillCondition({
    triggeringSessionId,
    targetSessionId,
    serverId,
    ruleId,
    violationId,
    message,
    isRetry,
    targetStartedAt,
    triggeringStartedAt,
    seenSince: waitForStreamsSeenSince(),
    waited: isRetry || (job.opts.delay ?? 0) > 0 || job.attemptsStarted > 1,
    triggerStopPending: () => triggerStopPending(job.data),
    siblingStopUnderWay: () => siblingStopUnderWay(job.data),
    onStopping: () => job.updateProgress(STOPPING),
  });

  if (result.outcome === 'not_yet') await yieldJob(job, token, result.retryInMs);

  // A transient termination failure must consume the configured retries instead
  // of completing the job. On any attempt but the last, re-throw WITHOUT storing
  // so BullMQ retries and no failed row is written yet; on the final attempt,
  // fall through and store exactly one 'failed' row so a permanently failing
  // kill ends with a single record rather than one per attempt.
  if (result.outcome === 'failed') {
    const maxAttempts = job.opts.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade >= maxAttempts - 1;
    if (!isFinalAttempt) {
      throw new Error(result.error ?? 'Kill termination failed');
    }
  }

  // Arm before storeActionResults so a cooldown write failure doesn't leave a
  // 'killed' row on record without the cooldown actually active.
  if (
    result.outcome === 'killed' &&
    cooldownMinutes &&
    cooldownMinutes > 0 &&
    triggeringServerUserId
  ) {
    await getActionExecutorDeps().setCooldown(
      ruleId,
      cooldownTargetId(ruleId, triggeringServerUserId, 'kill_stream'),
      cooldownMinutes
    );
  }

  // Before the result is stored, so a retry of a failed release stores one result. A skip that names
  // a reason of its own is not the match having passed.
  if (result.outcome === 'skipped_condition_cleared' && !result.skipReason && violationId) {
    await releaseRun(violationId);
  }
  if (result.runNote && violationId) {
    await appendRunSteps(violationId, [
      { action: 'kill_stream', success: false, message: result.runNote },
    ]);
  }

  await storeActionResults(violationId, ruleId, [outcomeToActionResult(result)]);
}

/** Why a message is not to be sent any more, whatever its stream does now. */
function messageExpired({ timestamp, stalledCounter }: Job<MessageJobData>): string | null {
  // The run that never finished may have shown it already.
  if (stalledCounter > 0) return 'message_interrupted';
  return Date.now() - timestamp > MESSAGE_MAX_AGE_MS ? 'message_too_late' : null;
}

/** Shows one message and records what came of it on the run, next to the step that says queued. */
export async function processMessageJob(job: Job<MessageJobData>): Promise<void> {
  const { sessionId, sessionStartedAt, streamEnded, message, ruleId, violationId } = job.data;
  const action: Action = { type: 'message_client', message };

  let result: ActionResult;
  try {
    const expired = messageExpired(job);
    const outcome = expired
      ? { skipReason: expired }
      : await getActionExecutorDeps().sendClientMessage(
          sessionId,
          message,
          sessionStartedAt,
          streamEnded
        );
    result = outcome?.skipReason
      ? { action, success: true, skipped: true, skipReason: outcome.skipReason }
      : { action, success: true };
  } catch (error) {
    result = { action, success: false, message: error instanceof Error ? error.message : 'failed' };
  }

  if (violationId) await appendRunSteps(violationId, [actionStep(result)]);
  await storeActionResults(violationId, ruleId, [result]);
}

// Wall-clock bucket (ms) for the null-violation fallback jobId. Two enqueues in
// the same bucket dedupe (the intended collapse of a match re-enqueued across
// poll ticks within the sustain window); a later independent match on the same
// rule+session lands in a new bucket and gets a distinct id, so it is not
// swallowed by dedup against a still-retained completed job (removeOnComplete
// keeps completed jobs up to 24h).
const JOBID_BUCKET_MS = 10 * 60 * 1000;

function buildJobId(
  violationId: string | null,
  targetSessionId: string,
  ruleId: string,
  nowMs: number
): string {
  // BullMQ rejects a custom jobId containing ':' unless it splits into exactly
  // three segments, so every branch keeps exactly two colons and packs any
  // extra keys with underscores. Ids (UUIDs) never contain ':'.
  if (violationId) return `kill:${violationId}:${targetSessionId}`;
  const bucket = Math.floor(nowMs / JOBID_BUCKET_MS);
  return `kill:${targetSessionId}:rule_${ruleId}_${bucket}`;
}

/**
 * Enqueue a kill for delayed, re-verified termination.
 * Returns the job id when a job was created or already exists (BullMQ dedupes a
 * repeat jobId server-side and returns the existing job), or undefined when the
 * queue is not initialized and the kill was dropped.
 */
export async function enqueueKill(
  data: KillJobData,
  delaySeconds: number
): Promise<string | undefined> {
  if (!killQueue) {
    console.error('[KillQueue] Queue not initialized, dropping kill job');
    return undefined;
  }

  const jobId = buildJobId(data.violationId, data.targetSessionId, data.ruleId, Date.now());

  const job = await killQueue.add('kill', data, {
    jobId,
    delay: Math.max(0, delaySeconds) * 1000,
  });

  return job.id;
}

/**
 * Enqueue a message for one stream. Tried once: a late repeat would show it twice. Jobs without a
 * priority run first, so queued messages never go ahead of a waiting stop.
 */
export async function enqueueMessage(data: MessageJobData): Promise<string | undefined> {
  if (!killQueue) {
    console.error('[KillQueue] Queue not initialized, dropping message job');
    return undefined;
  }
  const job = await killQueue.add(MESSAGE_JOB, data, { attempts: 1, priority: 1 });
  return job.id;
}

/**
 * Gracefully shut down the kill queue and worker.
 */
export async function shutdownKillQueue(): Promise<void> {
  console.log('[KillQueue] Shutting down...');

  if (killWorker) {
    await killWorker.close();
    killWorker = null;
  }

  if (killQueue) {
    await killQueue.close();
    killQueue = null;
  }

  connectionOptions = null;
  workerStartedAt = null;

  console.log('[KillQueue] Shutdown complete');
}
