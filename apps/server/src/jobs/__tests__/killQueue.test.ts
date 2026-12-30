import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';

const {
  mockAppendRunSteps,
  mockReverifyKillCondition,
  mockStoreActionResults,
  mockReleaseRun,
  mockServerMode,
} = vi.hoisted(() => ({
  mockAppendRunSteps: vi.fn().mockResolvedValue(undefined),
  mockReverifyKillCondition: vi.fn(),
  mockServerMode: vi.fn(() => 'ready'),
  mockReleaseRun: vi.fn().mockResolvedValue(undefined),
  mockStoreActionResults: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/automations/reverify.js', () => ({
  reverifyKillCondition: mockReverifyKillCondition,
}));

vi.mock('../../services/automations/v2Integration.js', () => ({
  storeActionResults: mockStoreActionResults,
}));

vi.mock('../../services/automations/runRecorder.js', () => ({
  actionStep: (result: { action: { type: string } }) => ({ ...result, action: result.action.type }),
  appendRunSteps: mockAppendRunSteps,
  releaseRun: mockReleaseRun,
}));

vi.mock('../../serverState.js', () => ({
  isMaintenance: vi.fn().mockReturnValue(false),
  getServerMode: mockServerMode,
}));

const mockQueueAdd = vi.fn();
const mockGetActive = vi.fn();
const mockGetJobs = vi.fn();
const mockQueueClose = vi.fn();
const mockWorkerClose = vi.fn();

vi.mock('bullmq', () => ({
  DelayedError: class DelayedError extends Error {},
  Queue: vi.fn().mockImplementation(function MockQueue() {
    return {
      add: mockQueueAdd,
      getActive: mockGetActive,
      getJobs: mockGetJobs,
      close: mockQueueClose,
      on: vi.fn(),
    };
  }),
  Worker: vi.fn().mockImplementation(function MockWorker() {
    return {
      on: vi.fn(),
      close: mockWorkerClose,
      once: vi.fn(),
    };
  }),
}));

import {
  initKillQueue,
  enqueueKill,
  enqueueMessage,
  processKillJob,
  processMessageJob,
  startKillWorker,
  shutdownKillQueue,
  type KillJobData,
  type MessageJobData,
} from '../killQueue.js';
import {
  setActionExecutorDeps,
  resetActionExecutorDeps,
  type ActionExecutorDeps,
} from '../../services/automations/executors/index.js';
import { DelayedError, type Job } from 'bullmq';

function makeJob(data: KillJobData, attemptsMade = 0, attempts = 3): Job<KillJobData> {
  const job = {
    data,
    attemptsMade,
    opts: { attempts },
    progress: 0,
  } as unknown as Job<KillJobData>;
  job.updateProgress = vi.fn(async (progress) => {
    job.progress = progress;
  });
  return job;
}

/** A single-target (target: 'triggering') kill payload: trigger and target
 *  are the same session. */
function makeData(overrides: Partial<KillJobData> = {}): KillJobData {
  const sessionId = randomUUID();
  return {
    targetSessionId: sessionId,
    triggeringSessionId: sessionId,
    serverId: randomUUID(),
    ruleId: randomUUID(),
    violationId: randomUUID(),
    ...overrides,
  };
}

describe('killQueue', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockQueueAdd.mockReset();
    mockGetJobs.mockResolvedValue([]);
    await shutdownKillQueue();
    initKillQueue('redis://localhost:6379');
    resetActionExecutorDeps();
  });

  describe('messages', () => {
    const data: MessageJobData = {
      sessionId: 's1',
      sessionStartedAt: '2026-12-29T12:00:00.000Z',
      streamEnded: false,
      message: 'Please stop!',
      ruleId: 'rule-1',
      violationId: 'run-1',
    };
    const send = vi.fn();
    const run = (job: Partial<Job<MessageJobData>> = {}) =>
      processMessageJob({
        data,
        timestamp: Date.now(),
        stalledCounter: 0,
        ...job,
      } as Job<MessageJobData>);

    beforeEach(() => {
      send.mockReset();
      setActionExecutorDeps({ sendClientMessage: send } as unknown as ActionExecutorDeps);
    });

    it('wait behind every stop and are tried once', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-1' });

      await expect(enqueueMessage(data)).resolves.toBe('job-1');

      expect(mockQueueAdd).toHaveBeenCalledWith('message', data, { attempts: 1, priority: 1 });
    });

    it.each([
      { queued: 'just now', age: 0, recheck: 200 },
      { queued: 'a while ago', age: 5000, recheck: 1000 },
    ])(
      'go out before the same rule stops the stream, which looks again after $recheck ms when queued $queued',
      async ({ age, recheck }) => {
        vi.useFakeTimers();
        try {
          const kill = makeData({ ruleId: 'rule-1' });
          const job = makeJob(kill);
          job.moveToDelayed = vi.fn();
          mockGetJobs.mockResolvedValue([
            {
              name: 'message',
              data: { ...data, sessionId: kill.targetSessionId },
              timestamp: Date.now() - age,
            },
          ]);

          await expect(processKillJob(job, 'token')).rejects.toThrow(DelayedError);
          expect(job.moveToDelayed).toHaveBeenCalledWith(Date.now() + recheck, 'token');
          expect(mockReverifyKillCondition).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('for other streams and other rules do not hold a stop', async () => {
      const kill = makeData({ ruleId: 'rule-1' });
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });
      mockGetJobs.mockResolvedValue([
        { name: 'message', data },
        { name: 'message', data: { ...data, sessionId: kill.targetSessionId, ruleId: 'rule-2' } },
      ]);

      await processKillJob(makeJob(kill), 'token');

      expect(mockReverifyKillCondition).toHaveBeenCalledTimes(1);
    });

    it('record that they were sent', async () => {
      send.mockResolvedValue(undefined);

      await run();

      expect(send).toHaveBeenCalledWith('s1', 'Please stop!', '2026-12-29T12:00:00.000Z', false);
      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', [
        { action: 'message_client', success: true },
      ]);
      expect(mockStoreActionResults).toHaveBeenCalledWith('run-1', 'rule-1', [
        { action: { type: 'message_client', message: 'Please stop!' }, success: true },
      ]);
    });

    it('record why a server would not show one', async () => {
      send.mockRejectedValue(new Error('tofa can only show a message when it stops a stream'));

      await run();

      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', [
        {
          action: 'message_client',
          success: false,
          message: 'tofa can only show a message when it stops a stream',
        },
      ]);
    });

    const skippedStep = (skipReason: string) => [
      { action: 'message_client', success: true, skipped: true, skipReason },
    ];

    it('record a skip for a historical server', async () => {
      send.mockResolvedValue({ skipReason: 'server_historical' });

      await run();

      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', skippedStep('server_historical'));
    });

    it('are skipped once they are older than a minute', async () => {
      await run({ timestamp: Date.now() - 61_000 });

      expect(send).not.toHaveBeenCalled();
      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', skippedStep('message_too_late'));
    });

    it('are still sent when queued moments before this worker started', async () => {
      startKillWorker();

      await run({ timestamp: Date.now() - 5000 });

      expect(send).toHaveBeenCalledTimes(1);
      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', [
        { action: 'message_client', success: true },
      ]);
    });

    it('are not sent again when their first run never finished', async () => {
      await run({ stalledCounter: 1 });

      expect(send).not.toHaveBeenCalled();
      expect(mockAppendRunSteps).toHaveBeenCalledWith('run-1', skippedStep('message_interrupted'));
    });
  });

  describe('enqueueKill', () => {
    it('carries delay_seconds through as milliseconds', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-1' });

      const data = makeData();

      await enqueueKill(data, 30);

      expect(mockQueueAdd).toHaveBeenCalledTimes(1);
      const [, jobData, opts] = mockQueueAdd.mock.calls[0]!;
      expect(jobData).toEqual(data);
      expect(opts.delay).toBe(30000);
    });

    it('uses zero delay when delaySeconds is 0', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-2' });

      await enqueueKill(makeData({ violationId: null }), 0);

      const [, , opts] = mockQueueAdd.mock.calls[0]!;
      expect(opts.delay).toBe(0);
    });

    it('returns undefined and does not enqueue when the queue is not initialized', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-x' });
      await shutdownKillQueue();

      const result = await enqueueKill(makeData(), 5);

      expect(result).toBeUndefined();
      expect(mockQueueAdd).not.toHaveBeenCalled();
    });

    it('builds jobId from violationId and targetSessionId for dedup', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-3' });

      const targetSessionId = randomUUID();
      const violationId = randomUUID();

      await enqueueKill(
        makeData({ targetSessionId, triggeringSessionId: targetSessionId, violationId }),
        10
      );

      const [, , opts] = mockQueueAdd.mock.calls[0]!;
      expect(opts.jobId).toBe(`kill:${violationId}:${targetSessionId}`);
    });

    it('builds a colon-safe, time-bucketed fallback jobId when violationId is null', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-3b' });

      const targetSessionId = randomUUID();
      const ruleId = randomUUID();

      await enqueueKill(
        makeData({
          targetSessionId,
          triggeringSessionId: targetSessionId,
          ruleId,
          violationId: null,
        }),
        10
      );

      const [, , opts] = mockQueueAdd.mock.calls[0]!;
      // BullMQ rejects a custom jobId with ':' unless it splits into exactly
      // three segments, so the fallback keeps exactly two colons.
      expect(opts.jobId.split(':')).toHaveLength(3);
      expect(opts.jobId).toMatch(new RegExp(`^kill:${targetSessionId}:rule_${ruleId}_\\d+$`));
    });

    it('gives distinct fallback jobIds to distinct rules matching the same session', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-3c' });

      const targetSessionId = randomUUID();
      const ruleIdA = randomUUID();
      const ruleIdB = randomUUID();

      await enqueueKill(
        makeData({
          targetSessionId,
          triggeringSessionId: targetSessionId,
          ruleId: ruleIdA,
          violationId: null,
        }),
        10
      );
      await enqueueKill(
        makeData({
          targetSessionId,
          triggeringSessionId: targetSessionId,
          ruleId: ruleIdB,
          violationId: null,
        }),
        10
      );

      const jobIdA = mockQueueAdd.mock.calls[0]![2].jobId;
      const jobIdB = mockQueueAdd.mock.calls[1]![2].jobId;
      expect(jobIdA).not.toBe(jobIdB);
      expect(jobIdA).toContain(`rule_${ruleIdA}_`);
      expect(jobIdB).toContain(`rule_${ruleIdB}_`);
    });

    it('gives distinct jobIds to each target when a multi-target match kills several sessions', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-3d' });

      const violationId = randomUUID();
      const ruleId = randomUUID();
      const triggeringSessionId = randomUUID();
      const targetA = randomUUID();
      const targetB = randomUUID();

      await enqueueKill(
        makeData({ targetSessionId: targetA, triggeringSessionId, ruleId, violationId }),
        0
      );
      await enqueueKill(
        makeData({ targetSessionId: targetB, triggeringSessionId, ruleId, violationId }),
        0
      );

      expect(mockQueueAdd).toHaveBeenCalledTimes(2);
      const jobIdA = mockQueueAdd.mock.calls[0]![2].jobId;
      const jobIdB = mockQueueAdd.mock.calls[1]![2].jobId;
      expect(jobIdA).not.toBe(jobIdB);
      expect(jobIdA).toBe(`kill:${violationId}:${targetA}`);
      expect(jobIdB).toBe(`kill:${violationId}:${targetB}`);
    });

    it('carries the trigger, target, and identity snapshot through to the job payload', async () => {
      mockQueueAdd.mockResolvedValue({ id: 'job-3e' });

      const data = makeData({
        triggeringSessionId: randomUUID(),
        identityServerUserIds: ['su-1', 'su-2'],
      });

      await enqueueKill(data, 0);

      const [, jobData] = mockQueueAdd.mock.calls[0]!;
      expect(jobData).toEqual(data);
    });

    it('returns the existing job id when BullMQ dedupes a repeat jobId server-side', async () => {
      // BullMQ 5.x add() does not throw on a duplicate jobId; it returns the
      // existing job. A deduped enqueue still means a job is queued, so
      // enqueueKill returns its id rather than undefined.
      mockQueueAdd.mockResolvedValue({ id: 'existing-job' });

      const result = await enqueueKill(makeData(), 5);

      expect(result).toBe('existing-job');
    });

    it('rethrows unexpected queue errors', async () => {
      mockQueueAdd.mockRejectedValue(new Error('redis connection lost'));

      await expect(enqueueKill(makeData(), 5)).rejects.toThrow('redis connection lost');
    });
  });

  describe('processKillJob', () => {
    it('stores a killed outcome as a successful, non-skipped action result', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });

      const data = makeData({ message: 'bye' });

      await processKillJob(makeJob(data));

      expect(mockReverifyKillCondition).toHaveBeenCalledWith({
        triggeringSessionId: data.triggeringSessionId,
        targetSessionId: data.targetSessionId,
        serverId: data.serverId,
        ruleId: data.ruleId,
        violationId: data.violationId,
        message: 'bye',
        isRetry: false,
        waited: false,
        triggerStopPending: expect.any(Function),
        siblingStopUnderWay: expect.any(Function),
        onStopping: expect.any(Function),
      });
      expect(mockStoreActionResults).toHaveBeenCalledWith(data.violationId, data.ruleId, [
        expect.objectContaining({ success: true, skipped: false }),
      ]);
    });

    it('sees another stop of the same match only once that one is past its own check', async () => {
      initKillQueue('redis://localhost:6379');
      const data = makeData();
      const sibling = (progress: unknown, overrides: Partial<KillJobData> = {}) => ({
        data: makeData({ violationId: data.violationId, ...overrides }),
        progress,
      });
      const underWay = async (active: unknown[]) => {
        mockGetActive.mockResolvedValue(active);
        mockReverifyKillCondition.mockClear();
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });
        await processKillJob(makeJob(data));
        const [params] = mockReverifyKillCondition.mock.calls[0] as [
          { siblingStopUnderWay: () => Promise<boolean> },
        ];
        return params.siblingStopUnderWay();
      };

      expect(await underWay([sibling('stopping')])).toBe(true);
      expect(await underWay([sibling(0)])).toBe(false);
      expect(await underWay([sibling('stopping', { violationId: randomUUID() })])).toBe(false);
      expect(await underWay([sibling('stopping', { targetSessionId: data.targetSessionId })])).toBe(
        false
      );
    });

    it('is no longer stopping when it runs again after a stop that failed', async () => {
      const job = makeJob(makeData(), 1);
      job.progress = 'stopping';
      mockReverifyKillCondition.mockImplementation(async () => {
        expect(job.progress).toBe(0);
        return { outcome: 'killed' };
      });

      await processKillJob(job);

      expect(mockReverifyKillCondition).toHaveBeenCalledTimes(1);
    });

    describe('waiting for a stream to be seen again after a start', () => {
      const MIN = 60_000;
      const start = Date.UTC(2026, 11, 26, 12, 0, 0);
      const at = (minutes: number) => vi.setSystemTime(start + minutes * MIN);
      const seenSince = async () => {
        mockReverifyKillCondition.mockClear();
        await processKillJob(makeJob(makeData()));
        const [params] = mockReverifyKillCondition.mock.calls[0] as [{ seenSince?: Date }];
        return params.seenSince;
      };
      const restartWorker = async () => {
        await shutdownKillQueue();
        initKillQueue('redis://localhost:6379');
        startKillWorker();
      };

      beforeEach(() => {
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });
        mockServerMode.mockReturnValue('ready');
        vi.useFakeTimers({ now: start, toFake: ['Date'] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('counts from the worker, not from the process, and ends after a while', async () => {
        at(30);
        await restartWorker();
        at(31);
        expect(await seenSince()).toEqual(new Date(start + 30 * MIN));
        at(40);
        expect(await seenSince()).toBeUndefined();
      });

      it('starts over when the worker is started again in the same process', async () => {
        await restartWorker();
        expect(await seenSince()).toEqual(new Date(start));
        at(10);
        expect(await seenSince()).toBeUndefined();

        at(60);
        await restartWorker();
        expect(await seenSince()).toEqual(new Date(start + 60 * MIN));
      });

      it('lasts through a start that is slower than the wait', async () => {
        mockServerMode.mockReturnValue('starting');
        await restartWorker();
        at(15);
        expect(await seenSince()).toEqual(new Date(start));
        mockServerMode.mockReturnValue('ready');
        expect(await seenSince()).toEqual(new Date(start));
        at(18);
        expect(await seenSince()).toBeUndefined();
      });
    });

    it('marks isRetry true when the job has a prior failed attempt', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });

      await processKillJob(makeJob(makeData({ violationId: null }), 1));

      expect(mockReverifyKillCondition).toHaveBeenCalledWith(
        expect.objectContaining({ isRetry: true })
      );
    });

    it('stores each skipped outcome with the exact skipReason literal', async () => {
      for (const outcome of [
        'skipped_already_stopped',
        'skipped_rule_gone',
        'skipped_condition_cleared',
      ] as const) {
        mockStoreActionResults.mockClear();
        mockReverifyKillCondition.mockResolvedValue({ outcome });

        const data = makeData();

        await processKillJob(makeJob(data));

        expect(mockStoreActionResults).toHaveBeenCalledWith(data.violationId, data.ruleId, [
          expect.objectContaining({ success: true, skipped: true, skipReason: outcome }),
        ]);
      }
    });

    it('releases the run only when the match no longer holds', async () => {
      const data = makeData();
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'skipped_condition_cleared' });
      await processKillJob(makeJob(data));
      expect(mockReleaseRun).toHaveBeenCalledExactlyOnceWith(data.violationId);

      mockReleaseRun.mockClear();
      for (const result of [
        { outcome: 'killed' },
        { outcome: 'refused', error: 'no' },
        { outcome: 'failed', error: 'boom' },
        { outcome: 'skipped_already_stopped' },
        { outcome: 'skipped_rule_gone' },
        { outcome: 'skipped_condition_cleared', skipReason: 'server_historical' },
      ]) {
        mockReverifyKillCondition.mockResolvedValue(result);
        await processKillJob(makeJob(makeData(), 2, 3));
      }
      expect(mockReleaseRun).not.toHaveBeenCalled();
    });

    it('stores a failed outcome as unsuccessful on the final attempt', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'failed', error: 'boom' });

      const data = makeData();

      await processKillJob(makeJob(data, 2, 3));

      expect(mockStoreActionResults).toHaveBeenCalledWith(data.violationId, data.ruleId, [
        expect.objectContaining({ success: false }),
      ]);
    });

    it('R4: throws without storing a result when a non-final attempt fails, so BullMQ retries', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'failed', error: 'boom' });

      await expect(processKillJob(makeJob(makeData(), 0, 3))).rejects.toThrow();

      expect(mockStoreActionResults).not.toHaveBeenCalled();
    });

    it('R4: stores exactly one failed row and does not throw on the final attempt', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'failed', error: 'boom' });

      const data = makeData();

      await expect(processKillJob(makeJob(data, 2, 3))).resolves.toBeUndefined();

      expect(mockStoreActionResults).toHaveBeenCalledTimes(1);
      expect(mockStoreActionResults).toHaveBeenCalledWith(data.violationId, data.ruleId, [
        expect.objectContaining({ success: false }),
      ]);
    });

    it('stores a refused kill once on its first attempt, without a retry', async () => {
      mockReverifyKillCondition.mockResolvedValue({
        outcome: 'refused',
        error: 'this tofa API key cannot stop streams',
      });
      const data = makeData();

      await expect(processKillJob(makeJob(data, 0, 3))).resolves.toBeUndefined();

      expect(mockReverifyKillCondition).toHaveBeenCalledTimes(1);
      expect(mockStoreActionResults).toHaveBeenCalledTimes(1);
      expect(mockStoreActionResults).toHaveBeenCalledWith(data.violationId, data.ruleId, [
        {
          action: { type: 'kill_stream' },
          success: false,
          message: 'this tofa API key cannot stop streams',
        },
      ]);
    });

    it('passes a null violationId through to storeActionResults unchanged', async () => {
      mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });

      const data = makeData({ violationId: null });

      await processKillJob(makeJob(data));

      expect(mockStoreActionResults).toHaveBeenCalledWith(null, data.ruleId, expect.any(Array));
    });

    describe('cooldown arming', () => {
      function depsWith(setCooldown: ActionExecutorDeps['setCooldown']) {
        setActionExecutorDeps({
          enqueueAutomationNotification: vi.fn().mockResolvedValue(0),
          adjustUserTrust: vi.fn(),
          setUserTrust: vi.fn(),
          resetUserTrust: vi.fn(),
          terminateSession: vi.fn().mockResolvedValue(undefined),
          enqueueClientMessage: vi.fn(),
          sendClientMessage: vi.fn(),
          checkCooldown: vi.fn().mockResolvedValue(false),
          setCooldown,
        });
      }

      it('arms the rule cooldown when the kill executed', async () => {
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });
        const setCooldown = vi.fn().mockResolvedValue(undefined);
        depsWith(setCooldown);

        const ruleId = randomUUID();
        const triggeringServerUserId = randomUUID();

        await processKillJob(
          makeJob(makeData({ ruleId, cooldownMinutes: 10, triggeringServerUserId }))
        );

        expect(setCooldown).toHaveBeenCalledWith(
          ruleId,
          `${ruleId}:${triggeringServerUserId}:kill_stream`,
          10
        );
      });

      it('does not arm the cooldown when the kill was aborted (skipped outcome)', async () => {
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'skipped_condition_cleared' });
        const setCooldown = vi.fn().mockResolvedValue(undefined);
        depsWith(setCooldown);

        await processKillJob(
          makeJob(makeData({ cooldownMinutes: 10, triggeringServerUserId: randomUUID() }))
        );

        expect(setCooldown).not.toHaveBeenCalled();
      });

      it('does not arm the cooldown when the kill failed on the final attempt', async () => {
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'failed', error: 'boom' });
        const setCooldown = vi.fn().mockResolvedValue(undefined);
        depsWith(setCooldown);

        await processKillJob(
          makeJob(makeData({ cooldownMinutes: 10, triggeringServerUserId: randomUUID() }), 2, 3)
        );

        expect(setCooldown).not.toHaveBeenCalled();
      });

      it('does not arm the cooldown when the action had no cooldown_minutes configured', async () => {
        mockReverifyKillCondition.mockResolvedValue({ outcome: 'killed' });
        const setCooldown = vi.fn().mockResolvedValue(undefined);
        depsWith(setCooldown);

        await processKillJob(makeJob(makeData()));

        expect(setCooldown).not.toHaveBeenCalled();
      });
    });
  });
});
