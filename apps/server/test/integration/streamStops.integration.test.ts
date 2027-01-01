/**
 * A stream Tracearr stops, against a real database: what the row keeps, who hears about it, and
 * whether a stop that waited, or failed once, still goes through after the viewer changed what
 * they were doing. The stops an automation queues are taken from the real rule pipeline and run
 * by the kill worker's own function, without the wait.
 *
 * Run with: pnpm --filter @tracearr/server test:integration streamStops
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  createTestAutomation,
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
  type SessionData,
} from '@tracearr/test-utils/factories';
import {
  REDIS_KEYS,
  SERVER_TYPES,
  type Action,
  type AutomationConditions,
  type AutomationKind,
  type KillStreamAction,
  type ServerType,
  type TriggerNode,
} from '@tracearr/shared';
import { DelayedError, type Job } from 'bullmq';
import type * as LeaderLeaseModule from '../../src/services/leaderLease.js';
import type * as MediaServerModule from '../../src/services/mediaServer/index.js';
import type * as PollerDatabaseModule from '../../src/jobs/poller/database.js';
import type * as RunRecorderModule from '../../src/services/automations/runRecorder.js';
import { db } from '../../src/db/client.js';
import {
  automationRuns,
  ruleActionResults,
  serverUsers,
  sessions,
  terminationLogs,
} from '../../src/db/schema.js';
import {
  initKillQueue,
  processKillJob,
  shutdownKillQueue,
  startKillWorker,
  type KillJobData,
} from '../../src/jobs/killQueue.js';
import {
  getActiveAutomations,
  invalidateAutomationsCache,
} from '../../src/jobs/poller/database.js';
import { stopSessionAtomic } from '../../src/jobs/poller/sessionLifecycle.js';
import { createCacheService, createPubSubService } from '../../src/services/cache.js';
import {
  loadEvaluationContext,
  setContextAssemblyDeps,
  toRuleSession,
} from '../../src/services/automations/events/contextAssembly.js';
import {
  dispatch,
  resetDispatcherForTests,
  subscribe,
} from '../../src/services/automations/events/dispatcher.js';
import {
  registerRuleSubscribers,
  resetRuleSubscribersForTests,
} from '../../src/services/automations/events/subscribers.js';
import {
  pendingWakeCount,
  registerPauseWakeSubscriptions,
  rehydratePauseWakes,
  resetPauseWakesForTests,
} from '../../src/services/automations/wakes/pauseWakes.js';
import {
  lookAtStream,
  resetPlayWakesForTests,
} from '../../src/services/automations/wakes/playWakes.js';
import { setActionExecutorDeps } from '../../src/services/automations/executors/index.js';
import { createActionExecutorDeps } from '../../src/services/automations/v2Integration.js';
import { terminateSession } from '../../src/services/termination.js';

const { stopOnServer, onReleasedRead } = vi.hoisted(() => ({
  stopOnServer: vi.fn(),
  onReleasedRead: vi.fn<() => Promise<void>>(),
}));

vi.mock('../../src/services/mediaServer/index.js', async (importOriginal) => {
  const fake = await import('../../src/test/mediaServerFakes.js');
  const fakes = {
    plex: fake.fakePlexClient,
    jellyfin: fake.fakeJellyfinClient,
    emby: fake.fakeEmbyClient,
    tofa: fake.fakeTofaClient,
    silo: fake.fakeSiloClient,
  };
  return {
    ...(await importOriginal<typeof MediaServerModule>()),
    createMediaServerClient: ({ type }: { type: ServerType }) =>
      fakes[type]({ terminateSession: stopOnServer }),
  };
});

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderLeaseModule>()),
  isLeader: () => true,
}));

// A new automation looks at every paused stream in the background, which would race the wakes
// these tests start themselves. The listener also outlives the test that registered it.
vi.mock('../../src/jobs/poller/database.js', async (importOriginal) => ({
  ...(await importOriginal<typeof PollerDatabaseModule>()),
  onActiveAutomationsRefill: () => undefined,
}));

vi.mock('../../src/services/automations/runRecorder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RunRecorderModule>();
  return {
    ...actual,
    releasedNodes: async (...args: Parameters<typeof actual.releasedNodes>) => {
      const nodes = await actual.releasedNodes(...args);
      await onReleasedRead();
      return nodes;
    },
  };
});

const MIN = 60_000;
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
const cache = createCacheService(redis);

let now: number;
let published: { channel: string; event: string }[];
let queued: KillJobData[];
let announced: number;
let onQueued: ((job: KillJobData) => Promise<void>) | null;
let wakesHandled: number;
const ago = (minutes: number) => new Date(now - minutes * MIN);

interface Viewer {
  serverId: string;
  serverUserId: string;
}

async function viewer(type: ServerType = 'plex'): Promise<Viewer> {
  const server = await createTestServer({ type });
  const user = await createTestUser();
  const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
  return { serverId: server.id, serverUserId: serverUser.id };
}

const readRow = async (id: string) => {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
  if (!row) throw new Error(`no session ${id}`);
  return row;
};

const patch = (id: string, set: Partial<typeof sessions.$inferInsert>) =>
  db.update(sessions).set(set).where(eq(sessions.id, id));

async function stream(
  who: Viewer,
  data: Omit<SessionData, 'serverId' | 'serverUserId'>,
  set: Partial<typeof sessions.$inferInsert> = {}
) {
  const { id } = await createTestSession({ ...who, ...data });
  await patch(id, { plexSessionId: `plex-${id}`, ...set });
  return readRow(id);
}

const pausedStream = (who: Viewer, startedAgo: number, pausedAgo: number) =>
  stream(who, { state: 'paused', startedAt: ago(startedAgo), lastPausedAt: ago(pausedAgo) });

const stoppedEvents = () => published.filter(({ event }) => event === 'session:stopped');

/** The media server's own stop event closing the row while the request is still open. */
const serverEventWins = () =>
  stopOnServer.mockImplementation(async (serverSessionId: string) => {
    const [row] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.plexSessionId, serverSessionId));
    if (row) await stopSessionAtomic({ session: row, stoppedAt: new Date() });
    return true;
  });

beforeEach(async () => {
  now = Date.now();
  published = [];
  queued = [];
  onQueued = null;
  announced = 0;
  await redis.flushdb();
  stopOnServer.mockResolvedValue(true);

  const publisher = {
    publish: async (channel: string, message: string) => {
      published.push({ channel, event: (JSON.parse(message) as { event: string }).event });
      return 1;
    },
  };
  createPubSubService(publisher as unknown as Redis, { on: () => undefined } as unknown as Redis);

  resetDispatcherForTests();
  resetRuleSubscribersForTests();
  resetPauseWakesForTests();
  resetPlayWakesForTests();
  registerRuleSubscribers();
  // Subscribers run in order, so by the time this one does the rules have queued what they will.
  wakesHandled = 0;
  subscribe('session.held_for', 'test', async () => {
    wakesHandled += 1;
  });
  setContextAssemblyDeps({
    getAllActiveSessions: () => cache.getAllActiveSessions(),
    gracePeriodSessionIds: () => new Set(),
  });
  setActionExecutorDeps({
    ...createActionExecutorDeps(redis),
    enqueueAutomationNotification: async () => {
      announced += 1;
      return 1;
    },
    terminateSession: async (target, serverId, ruleId, violationId, _delay, message, ...rest) => {
      const [, , trigger] = rest;
      const job: KillJobData = {
        targetSessionId: target,
        triggeringSessionId: trigger ?? target,
        serverId,
        ruleId,
        violationId,
        message,
      };
      queued.push(job);
      await onQueued?.(job);
      return randomUUID();
    },
  });
  invalidateAutomationsCache();
});

afterAll(async () => {
  resetPauseWakesForTests();
  resetPlayWakesForTests();
  await redis.quit();
});

describe('a stream stopped from Tracearr', () => {
  it.each(SERVER_TYPES)(
    'leaves a pause out of the time watched, and still clears the cache, holds the replay off and logs the stop on %s',
    async (type) => {
      const who = await viewer(type);
      const row = await pausedStream(who, 180, 170);
      const removed = vi.spyOn(cache, 'removeActiveSession');

      const result = await terminateSession({ sessionId: row.id, trigger: 'manual' });

      expect(result.outcome).toBe('terminated');
      const stopped = await readRow(row.id);
      expect(Math.round((stopped.durationMs ?? 0) / MIN)).toBe(10);
      expect(Math.round(stopped.pausedDurationMs / MIN)).toBe(170);
      expect(stopped).toMatchObject({ state: 'stopped', forceStopped: true, lastPausedAt: null });
      expect(stoppedEvents().map(({ channel }) => channel)).toEqual([
        REDIS_KEYS.PUBSUB_EVENTS,
        REDIS_KEYS.PUBLIC_EVENTS_CHANNEL,
      ]);
      expect(removed).toHaveBeenCalledWith(row.id);
      const heldOff =
        (await cache.hasTerminationCooldown(row.serverId, row.sessionKey, row.ratingKey ?? '')) ||
        (await cache.getTerminationCooldownsComposite(row.serverId)).size === 1;
      expect(heldOff).toBe(true);
      const logs = await db.select().from(terminationLogs);
      expect(logs).toMatchObject([{ sessionId: row.id, success: true }]);
    }
  );

  it('counts only the time watched in a resumed play', async () => {
    const who = await viewer();
    const first = await stream(who, {
      state: 'stopped',
      startedAt: ago(200),
      stoppedAt: ago(190),
      durationMs: 10 * MIN,
    });
    const second = await stream(who, {
      state: 'paused',
      startedAt: ago(70),
      lastPausedAt: ago(60),
      referenceId: first.id,
    });

    await terminateSession({ sessionId: second.id, trigger: 'manual' });

    const [chain] = await db
      .select({ ms: sql<number>`sum(${sessions.durationMs})::int` })
      .from(sessions)
      .where(eq(sql`coalesce(${sessions.referenceId}, ${sessions.id})`, first.id));
    expect(Math.round((chain?.ms ?? 0) / MIN)).toBe(20);
  });

  it('marks a stop within the first two minutes as a short session', async () => {
    const row = await stream(await viewer(), { startedAt: ago(1) });

    await terminateSession({ sessionId: row.id, trigger: 'manual' });

    expect((await readRow(row.id)).shortSession).toBe(true);
  });

  it('marks a play past the watched mark as watched', async () => {
    const row = await stream(await viewer(), {
      startedAt: ago(42),
      progressMs: 42 * MIN,
      totalDurationMs: 45 * MIN,
    });

    await terminateSession({ sessionId: row.id, trigger: 'manual' });

    expect((await readRow(row.id)).watched).toBe(true);
  });

  it("keeps the times of a row the server's own stop event closed first, and announces the stop once", async () => {
    const who = await viewer();
    const ended = await automation('session.stopped', [
      { type: 'trust', mode: 'adjust', amount: -5 },
    ]);
    const row = await pausedStream(who, 180, 170);
    let closedByEvent: Awaited<ReturnType<typeof readRow>> | undefined;
    stopOnServer.mockImplementation(async () => {
      await stopSessionAtomic({ session: row, stoppedAt: new Date() });
      closedByEvent = await readRow(row.id);
      return true;
    });

    await terminateSession({ sessionId: row.id, trigger: 'manual' });

    expect(closedByEvent?.forceStopped).toBe(false);
    expect(await readRow(row.id)).toEqual({ ...closedByEvent, forceStopped: true });
    expect(stoppedEvents()).toEqual([]);
    expect(await runsOf(ended.id)).toHaveLength(1);
    const [account] = await db
      .select({ trust: serverUsers.trustScore })
      .from(serverUsers)
      .where(eq(serverUsers.id, who.serverUserId));
    expect(account?.trust).toBe(95);
  });
});

async function automation(
  trigger:
    | 'session.stopped'
    | 'session.paused'
    | 'session.transcode_changed'
    | 'session.watched'
    | { heldFor: 'current' | 'total' }
    | { playedFor: { pauseResets: boolean } },
  actions: Action[],
  extra: { kind?: AutomationKind; conditions?: AutomationConditions } = {}
) {
  const base = { id: randomUUID(), enabled: true };
  let node: TriggerNode;
  if (typeof trigger === 'string') node = { ...base, type: trigger };
  else if ('heldFor' in trigger) {
    node = {
      ...base,
      type: 'session.held_for',
      params: { minutes: 30, measure: trigger.heldFor },
    };
  } else {
    node = {
      ...base,
      type: 'session.played_for',
      params: { minutes: 60, pauseResets: trigger.playedFor.pauseResets },
    };
  }
  const { id } = await createTestAutomation({
    kind: extra.kind ?? 'notification',
    ...(extra.conditions && { conditions: extra.conditions }),
    triggers: [node],
    actions: { actions },
  });
  invalidateAutomationsCache();
  return { id, node };
}

const runsOf = (automationId: string) =>
  db
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.automationId, automationId))
    .orderBy(asc(automationRuns.createdAt));

/** The event a stream in this state raises for the automation, through the real pipeline. */
async function fire(rule: { id: string; node: TriggerNode }, sessionId: string): Promise<void> {
  const row = await readRow(sessionId);
  const context = await loadEvaluationContext(
    row.serverId,
    row.serverUserId,
    await getActiveAutomations()
  );
  if (!context) throw new Error('no evaluation context');
  const base = {
    at: new Date(),
    server: context.server,
    serverUser: context.serverUser,
    session: toRuleSession(row),
  };
  const pauseData = { lastPausedAt: row.lastPausedAt, pausedDurationMs: row.pausedDurationMs };
  const decisions = { videoDecision: row.videoDecision, audioDecision: row.audioDecision };
  switch (rule.node.type) {
    case 'session.held_for':
      await dispatch(
        { ...base, type: 'session.held_for', pauseData, heldMinutes: 31 },
        context.inputs
      );
      break;
    case 'session.paused':
      await dispatch({ ...base, type: 'session.paused', pauseData }, context.inputs);
      break;
    case 'session.played_for':
      await dispatch(
        {
          ...base,
          type: 'session.played_for',
          ruleId: rule.id,
          triggerNodeId: rule.node.id,
          playedMinutes: 61,
          countStartedAt: row.startedAt,
        },
        context.inputs
      );
      break;
    case 'session.transcode_changed':
      await dispatch(
        {
          ...base,
          type: 'session.transcode_changed',
          previous: { videoDecision: 'directplay', audioDecision: 'directplay' },
          next: decisions,
        },
        context.inputs
      );
      break;
    case 'session.watched':
      await dispatch({ ...base, type: 'session.watched' }, context.inputs);
      break;
    default:
      throw new Error(`no event for ${rule.node.type}`);
  }
}

const runJob = (data: KillJobData, attemptsMade = 0, extra: object = {}) =>
  processKillJob({
    data,
    attemptsMade,
    opts: { attempts: 3 },
    updateProgress: () => Promise.resolve(),
    ...extra,
  } as unknown as Job<KillJobData>);

/** Runs what is queued, one job after another, and says how each ended. */
async function runQueued(): Promise<(string | null)[]> {
  const jobs = queued.splice(0);
  await db.delete(ruleActionResults);
  for (const job of jobs) await runJob(job);
  const results = await db
    .select()
    .from(ruleActionResults)
    .orderBy(asc(ruleActionResults.executedAt));
  return results.map((result) => (result.skipped ? result.skipReason : 'killed'));
}

/** Lets the wake of a pause past its threshold run, and waits until the rules have dealt with it. */
async function lookAtPauses(): Promise<void> {
  const before = wakesHandled;
  await rehydratePauseWakes();
  await vi.waitFor(() => expect(wakesHandled).toBeGreaterThan(before), { timeout: 15_000 });
}

const kill: KillStreamAction = { type: 'kill_stream', delay_seconds: 60 };
const when = (field: 'is_transcoding' | 'concurrent_streams' | 'trust_score', value: unknown) =>
  ({
    groups: [
      { conditions: [{ field, operator: field === 'is_transcoding' ? 'eq' : 'gte', value }] },
    ],
  }) as AutomationConditions;

const TRANSCODING = {
  isTranscode: true,
  videoDecision: 'transcode',
  audioDecision: 'copy',
} as const;
const DIRECT_PLAY = {
  isTranscode: false,
  videoDecision: 'directplay',
  audioDecision: 'directplay',
} as const;
const RESUMED = { state: 'playing', lastPausedAt: null, pausedDurationMs: 31 * MIN } as const;

describe('a stop that waited', () => {
  it.each([
    { name: 'a pause held long enough', trigger: { heldFor: 'current' } },
    { name: 'a long enough total pause', trigger: { heldFor: 'total' } },
    { name: 'a pause', trigger: 'session.paused' },
  ] as const)(
    'leaves a viewer who resumed alone after $name, and stops one who did not',
    async ({ trigger }) => {
      const who = await viewer();
      const rule = await automation(trigger, [kill]);
      const resumed = await pausedStream(who, 90, 31);
      const stillPaused = await pausedStream(who, 90, 31);
      await fire(rule, resumed.id);
      await fire(rule, stillPaused.id);
      await patch(resumed.id, RESUMED);

      expect(await runQueued()).toEqual(['skipped_condition_cleared', 'killed']);

      expect((await readRow(resumed.id)).stoppedAt).toBeNull();
      expect((await readRow(stillPaused.id)).forceStopped).toBe(true);
    }
  );

  it('leaves a viewer alone whose new pause is still short', async () => {
    const rule = await automation({ heldFor: 'current' }, [kill]);
    const row = await pausedStream(await viewer(), 90, 31);
    await fire(rule, row.id);
    await patch(row.id, { lastPausedAt: new Date(), pausedDurationMs: 31 * MIN });

    expect(await runQueued()).toEqual(['skipped_condition_cleared']);
  });

  it('leaves a viewer on a break alone when a break starts the played time over', async () => {
    const who = await viewer();
    const rule = await automation({ playedFor: { pauseResets: true } }, [kill]);
    const onBreak = await stream(who, { startedAt: ago(61) });
    const briefPause = await stream(who, { startedAt: ago(61) });
    await fire(rule, onBreak.id);
    await fire(rule, briefPause.id);
    await patch(onBreak.id, { state: 'paused', lastPausedAt: ago(2) });
    await patch(briefPause.id, { state: 'paused', lastPausedAt: new Date() });

    // A pause under a minute is not a break, so the played time stands.
    expect(await runQueued()).toEqual(['skipped_condition_cleared', 'killed']);
  });

  it('stops a viewer on a break when breaks do not start the played time over', async () => {
    const rule = await automation({ playedFor: { pauseResets: false } }, [kill]);
    const row = await stream(await viewer(), { startedAt: ago(61) });
    await fire(rule, row.id);
    await patch(row.id, { state: 'paused', lastPausedAt: ago(2) });

    expect(await runQueued()).toEqual(['killed']);
  });

  it('leaves a stream back on direct play alone, and stops one still transcoding', async () => {
    const who = await viewer();
    const rule = await automation('session.transcode_changed', [kill]);
    const back = await stream(who, { startedAt: ago(20) }, TRANSCODING);
    const audioOnly = await stream(who, { startedAt: ago(20) }, TRANSCODING);
    await fire(rule, back.id);
    await fire(rule, audioOnly.id);
    await patch(back.id, DIRECT_PLAY);
    await patch(audioOnly.id, { videoDecision: 'copy', audioDecision: 'transcode' });

    expect(await runQueued()).toEqual(['skipped_condition_cleared', 'killed']);
  });

  it('leaves every stream of the match alone once the transcode ended', async () => {
    const who = await viewer();
    const rule = await automation('session.transcode_changed', [{ ...kill, target: 'all_user' }]);
    const other = await stream(who, { startedAt: ago(30) });
    const back = await stream(who, { startedAt: ago(20) }, TRANSCODING);
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [toRuleSession(other), toRuleSession(back)] as never,
      gracePeriodSessionIds: () => new Set(),
    });
    await fire(rule, back.id);
    await patch(back.id, DIRECT_PLAY);

    expect(await runQueued()).toEqual(['skipped_condition_cleared', 'skipped_condition_cleared']);
  });

  it('is dropped when the IF it sits in no longer holds', async () => {
    const who = await viewer();
    const rule = await automation('session.paused', [
      { type: 'if', conditions: when('is_transcoding', true), then: [kill], else: [] },
    ]);
    const back = await stream(who, { state: 'paused', lastPausedAt: ago(1) }, TRANSCODING);
    const still = await stream(who, { state: 'paused', lastPausedAt: ago(1) }, TRANSCODING);
    await fire(rule, back.id);
    await fire(rule, still.id);
    await patch(back.id, DIRECT_PLAY);

    expect(await runQueued()).toEqual(['skipped_condition_cleared', 'killed']);
  });

  it('is dropped when the other branch now applies and stops a different stream', async () => {
    const who = await viewer();
    const rule = await automation('session.paused', [
      {
        type: 'if',
        conditions: when('is_transcoding', true),
        then: [kill],
        else: [{ ...kill, target: 'oldest' }],
      },
    ]);
    const row = await stream(who, { state: 'paused', lastPausedAt: ago(1) }, TRANSCODING);
    await fire(rule, row.id);
    await patch(row.id, DIRECT_PLAY);

    expect(await runQueued()).toEqual(['skipped_condition_cleared']);
  });

  it("still goes through when the automation's own trust change is what ended the IF", async () => {
    const rule = await automation('session.paused', [
      {
        type: 'if',
        conditions: when('trust_score', 100),
        then: [{ type: 'trust', mode: 'adjust', amount: -10 }, kill],
        else: [],
      },
    ]);
    const row = await pausedStream(await viewer(), 90, 1);
    await fire(rule, row.id);

    expect(await runQueued()).toEqual(['killed']);
  });

  it('goes through without a wait even before the run lists the actions it took', async () => {
    const rule = await automation('session.paused', [
      {
        type: 'if',
        conditions: when('trust_score', 100),
        then: [
          { type: 'trust', mode: 'adjust', amount: -10 },
          { type: 'kill_stream' },
          { type: 'trust', mode: 'adjust', amount: -10 },
        ],
        else: [],
      },
    ]);
    const row = await pausedStream(await viewer(), 90, 1);
    onQueued = (job) => runJob(job);

    await fire(rule, row.id);

    expect((await readRow(row.id)).forceStopped).toBe(true);
  });

  it('is judged by the triggers the automation has when its run is gone', async () => {
    const who = await viewer();
    const rule = await automation({ heldFor: 'current' }, [kill]);
    const resumed = await pausedStream(who, 90, 31);
    const stillPaused = await pausedStream(who, 90, 31);
    await fire(rule, resumed.id);
    await fire(rule, stillPaused.id);
    await patch(resumed.id, RESUMED);
    for (const job of queued) job.violationId = null;

    expect(await runQueued()).toEqual(['skipped_condition_cleared', 'killed']);
  });

  it('is dropped on the retry of a failed stop once the viewer resumed', async () => {
    const rule = await automation({ heldFor: 'current' }, [{ type: 'kill_stream' }]);
    const row = await pausedStream(await viewer(), 90, 31);
    await fire(rule, row.id);
    const [job] = queued;
    if (!job) throw new Error('no stop queued');

    stopOnServer.mockRejectedValue(new Error('HTTP 500'));
    await expect(runJob(job)).rejects.toThrow('HTTP 500');
    stopOnServer.mockResolvedValue(true);
    await patch(row.id, RESUMED);
    await runJob(job, 1);

    expect((await readRow(row.id)).stoppedAt).toBeNull();
  });

  it('waits for the stream to be seen again when the wait ran out while Tracearr was down', async () => {
    const rule = await automation({ heldFor: 'current' }, [kill]);
    const row = await pausedStream(await viewer(), 90, 31);
    await fire(rule, row.id);
    await patch(row.id, { lastSeenAt: ago(5) });
    const [data] = queued;
    if (!data) throw new Error('no stop queued');
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const job = { data, attemptsMade: 0, opts: { attempts: 3 }, moveToDelayed };
    initKillQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    startKillWorker();
    try {
      await expect(processKillJob(job as unknown as Job<KillJobData>, 'token')).rejects.toThrow(
        DelayedError
      );
      expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
      expect((await readRow(row.id)).stoppedAt).toBeNull();

      await patch(row.id, { ...RESUMED, lastSeenAt: new Date() });
      expect(await runQueued()).toEqual(['skipped_condition_cleared']);
    } finally {
      await shutdownKillQueue();
    }
  });

  it("stops every stream of the viewer when the server's stop events land first", async () => {
    const who = await viewer();
    const rule = await automation(
      'session.watched',
      [{ type: 'kill_stream', target: 'all_user' }],
      {
        kind: 'policy',
        conditions: when('concurrent_streams', 3),
      }
    );
    const rows = [
      await stream(who, { startedAt: ago(90) }),
      await stream(who, { startedAt: ago(80) }),
      await stream(who, { startedAt: ago(70) }),
    ];
    const context = await loadEvaluationContext(
      who.serverId,
      who.serverUserId,
      await getActiveAutomations()
    );
    if (!context) throw new Error('no evaluation context');
    const live = rows.map((row) => toRuleSession(row));
    setContextAssemblyDeps({
      getAllActiveSessions: async () => live as never,
      gracePeriodSessionIds: () => new Set(),
    });
    vi.spyOn(cache, 'getAllActiveSessions').mockImplementation(async () => {
      const open = await db
        .select()
        .from(sessions)
        .where(sql`${sessions.stoppedAt} is null`);
      return open.map((row) => toRuleSession(row)) as never;
    });
    serverEventWins();

    await fire(rule, rows[0]!.id);

    expect(await runQueued()).toEqual(['killed', 'killed', 'killed']);
  });

  it('stops every stream inside an IF about the stream that was paused', async () => {
    const who = await viewer();
    const rule = await automation({ heldFor: 'current' }, [
      {
        type: 'if',
        conditions: {
          groups: [
            { conditions: [{ field: 'current_pause_minutes', operator: 'gte', value: 30 }] },
          ],
        },
        then: [{ type: 'kill_stream', target: 'all_user' }],
        else: [],
      },
    ]);
    const paused = await pausedStream(who, 90, 31);
    const playing = await stream(who, { startedAt: ago(20) });
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [toRuleSession(paused), toRuleSession(playing)] as never,
      gracePeriodSessionIds: () => new Set(),
    });
    serverEventWins();

    await fire(rule, paused.id);

    expect(await runQueued()).toEqual(['killed', 'killed']);
  });
});

/** Ways a stream does the same thing twice in one play, with something else in between. */
const REPEATS = [
  {
    name: 'a pause held long enough',
    trigger: { heldFor: 'current' },
    first: { state: 'paused', lastPausedAt: -100 },
    between: RESUMED,
    again: { state: 'paused', lastPausedAt: -31 },
  },
  {
    name: 'a long enough total pause',
    trigger: { heldFor: 'total' },
    first: { state: 'paused', lastPausedAt: -100 },
    between: RESUMED,
    again: { state: 'paused', lastPausedAt: -1 },
  },
  {
    name: 'a change to a transcode',
    trigger: 'session.transcode_changed',
    first: TRANSCODING,
    between: DIRECT_PLAY,
    again: TRANSCODING,
  },
] as const;
type Repeat = (typeof REPEATS)[number];

const send: Action = { type: 'send', to: [randomUUID()] };

describe('an automation whose trigger comes round again in the same play', () => {
  const set = (id: string, change: Repeat['first'] | Repeat['between'] | Repeat['again']) =>
    patch(id, {
      ...change,
      ...('lastPausedAt' in change && {
        lastPausedAt: change.lastPausedAt === null ? null : ago(-change.lastPausedAt),
      }),
    });

  async function begin(repeat: Repeat, actions: Action[], kind: AutomationKind = 'notification') {
    const rule = await automation(repeat.trigger, actions, { kind });
    const { id } = await stream(await viewer(), { startedAt: ago(180) });
    await set(id, repeat.first);
    await fire(rule, id);
    return { rule, id };
  }

  async function comeRound(repeat: Repeat, rule: { id: string; node: TriggerNode }, id: string) {
    await set(id, repeat.between);
    // The first firing was in the first pause, before the one that comes now.
    await db
      .update(automationRuns)
      .set({ startedAt: ago(100) })
      .where(eq(automationRuns.automationId, rule.id));
    await set(id, repeat.again);
    await fire(rule, id);
    // The same crossing once more, as when a wake is set again after a restart.
    await fire(rule, id);
  }

  it.each(REPEATS.filter((repeat) => repeat.trigger !== 'session.transcode_changed'))(
    'fires once more and stops the stream when its stop was skipped, after $name',
    async (repeat) => {
      const { rule, id } = await begin(repeat, [send, kill]);
      await set(id, repeat.between);
      expect(await runQueued()).toEqual(['skipped_condition_cleared']);

      await comeRound(repeat, rule, id);

      expect(announced).toBe(2);
      expect(await runQueued()).toEqual(['killed']);
      const runs = await runsOf(rule.id);
      expect(runs.map((run) => run.outcome)).toEqual(['completed', 'completed']);
      // The step is what the run's page shows; a released run keeps the edge it fired on there.
      const shownEdges = runs.map((run) => {
        const [step] = (run.steps ?? []) as { trigger?: { edgeKey: string } }[];
        return step?.trigger?.edgeKey;
      });
      expect(shownEdges[0]).toEqual(expect.any(String));
      expect(shownEdges[1]).toBe(shownEdges[0]);
    }
  );

  it.each(REPEATS)('announces once when it only sends a message, after $name', async (repeat) => {
    const { rule, id } = await begin(repeat, [send]);

    await comeRound(repeat, rule, id);

    expect(announced).toBe(1);
    expect(await runsOf(rule.id)).toHaveLength(1);
  });

  it.each(REPEATS)('stays quiet when its stop failed for good, after $name', async (repeat) => {
    const { rule, id } = await begin(repeat, [send, kill]);
    stopOnServer.mockRejectedValue(new Error('HTTP 500'));
    await runJob(queued.splice(0)[0]!, 2);

    await comeRound(repeat, rule, id);

    expect(announced).toBe(1);
    expect(await runsOf(rule.id)).toHaveLength(1);
    expect(queued).toEqual([]);
  });

  it('stays blocked by the open violation when the automation is a policy', async () => {
    const [repeat] = REPEATS;
    const { rule, id } = await begin(repeat, [kill], 'policy');
    await set(id, repeat.between);
    expect(await runQueued()).toEqual(['skipped_condition_cleared']);

    await comeRound(repeat, rule, id);

    expect(queued).toEqual([]);
    expect(await runsOf(rule.id)).toHaveLength(1);
  });

  it('wakes on a new pause past the total only when a stop was skipped', async () => {
    const total = REPEATS[1];
    registerPauseWakeSubscriptions();
    const pause = async (id: string) => {
      await set(id, total.between);
      await set(id, total.again);
      const row = await readRow(id);
      const context = await loadEvaluationContext(
        row.serverId,
        row.serverUserId,
        await getActiveAutomations()
      );
      if (!context) throw new Error('no evaluation context');
      await dispatch(
        {
          type: 'session.paused',
          at: new Date(),
          server: context.server,
          serverUser: context.serverUser,
          session: toRuleSession(row),
          pauseData: { lastPausedAt: row.lastPausedAt, pausedDurationMs: row.pausedDurationMs },
        },
        context.inputs
      );
    };
    const sent = await begin(total, [send]);
    await pause(sent.id);
    expect(pendingWakeCount()).toBe(0);

    const skipped = await begin(total, [kill]);
    await set(skipped.id, total.between);
    expect(await runQueued()).toEqual(['skipped_condition_cleared']);
    await pause(skipped.id);
    expect(pendingWakeCount()).toBe(1);
  });
});

describe('a played-for automation over a run of episodes', () => {
  const stopTranscodes: Action = {
    type: 'if',
    conditions: when('is_transcoding', true),
    then: [kill],
    else: [],
  };
  const episode = (who: Viewer, startedAgo: number) =>
    stream(who, { mediaType: 'episode', deviceId: 'tv', startedAt: ago(startedAgo) }, TRANSCODING);
  const finish = (id: string) =>
    patch(id, { state: 'stopped', stoppedAt: new Date(), durationMs: 61 * MIN });

  async function firstEpisode() {
    const who = await viewer();
    const rule = await automation({ playedFor: { pauseResets: false } }, [stopTranscodes]);
    const first = await episode(who, 61);
    await lookAtStream(first.id);
    return { who, rule, first };
  }

  it('fires again on the next episode when its stop was skipped, once the reason holds again', async () => {
    const { who, rule, first } = await firstEpisode();
    await patch(first.id, DIRECT_PLAY);
    expect(await runQueued()).toEqual(['skipped_condition_cleared']);
    await patch(first.id, TRANSCODING);
    await lookAtStream(first.id);
    expect(queued).toEqual([]);

    await finish(first.id);
    const second = await episode(who, 0);
    await lookAtStream(second.id);

    expect(await runQueued()).toEqual(['killed']);
    expect(await runsOf(rule.id)).toHaveLength(2);
  });

  it('queues no further stop while the reason does not hold', async () => {
    const { who, rule, first } = await firstEpisode();
    await patch(first.id, DIRECT_PLAY);
    await runQueued();

    let previous = first.id;
    for (const startedAgo of [3, 2, 1]) {
      await finish(previous);
      const next = await episode(who, startedAgo);
      await patch(next.id, DIRECT_PLAY);
      await lookAtStream(next.id);
      previous = next.id;
    }

    expect(queued).toEqual([]);
    expect(await runsOf(rule.id)).toHaveLength(2);
  });

  it('does not fire again in the run when its stop was not skipped', async () => {
    const { who, rule, first } = await firstEpisode();
    stopOnServer.mockRejectedValue(new Error('HTTP 500'));
    await runJob(queued.splice(0)[0]!, 2);

    await finish(first.id);
    const second = await episode(who, 0);
    await lookAtStream(second.id);

    expect(queued).toEqual([]);
    expect(await runsOf(rule.id)).toHaveLength(1);
  });
});

describe('a held-for automation that is looked at again and again during one pause', () => {
  it('queues one stop per pause, however often its other condition comes and goes', async () => {
    const who = await viewer();
    const rule = await automation({ heldFor: 'current' }, [kill], {
      conditions: when('is_transcoding', true),
    });
    const row = await stream(
      who,
      { state: 'paused', startedAt: ago(180), lastPausedAt: ago(100) },
      TRANSCODING
    );

    await lookAtPauses();
    await patch(row.id, DIRECT_PLAY);
    expect(await runQueued()).toEqual(['skipped_condition_cleared']);
    await patch(row.id, TRANSCODING);
    await lookAtPauses();
    await lookAtPauses();
    expect(queued).toEqual([]);
    expect(await runsOf(rule.id)).toHaveLength(1);

    // The next pause: the first firing now lies before it.
    await db
      .update(automationRuns)
      .set({ startedAt: ago(50) })
      .where(eq(automationRuns.automationId, rule.id));
    await patch(row.id, { lastPausedAt: ago(35) });
    await lookAtPauses();
    expect(await runQueued()).toEqual(['killed']);
  });

  it('announces once when its stop is skipped while the next look is under way', async () => {
    const rule = await automation({ heldFor: 'current' }, [
      send,
      { type: 'if', conditions: when('is_transcoding', true), then: [kill], else: [] },
    ]);
    const row = await stream(
      await viewer(),
      { state: 'paused', startedAt: ago(180), lastPausedAt: ago(35) },
      TRANSCODING
    );
    await lookAtPauses();
    await patch(row.id, DIRECT_PLAY);

    let skipped: (string | null)[] = [];
    onReleasedRead.mockImplementationOnce(async () => {
      skipped = await runQueued();
    });
    await lookAtPauses();

    expect(skipped).toEqual(['skipped_condition_cleared']);
    expect(announced).toBe(1);
    expect(await runsOf(rule.id)).toHaveLength(1);
  });
});

describe('an automation with two triggers for one pause', () => {
  const heldFor = (minutes: number): TriggerNode => ({
    id: randomUUID(),
    enabled: true,
    type: 'session.held_for',
    params: { minutes, measure: 'current' },
  });
  const paused: TriggerNode = { id: randomUUID(), enabled: true, type: 'session.paused' };

  it.each([
    { name: 'a shorter pause threshold', first: heldFor(15), pausedFor: 16 },
    { name: 'the pause itself', first: paused, pausedFor: 0 },
  ])(
    'still fires the longer threshold after the stop for $name was skipped',
    async ({ first, pausedFor }) => {
      const { id } = await createTestAutomation({
        kind: 'notification',
        triggers: [first, heldFor(60)],
        actions: {
          actions: [
            send,
            { type: 'if', conditions: when('is_transcoding', true), then: [kill], else: [] },
          ],
        },
      });
      invalidateAutomationsCache();
      const row = await stream(
        await viewer(),
        { state: 'paused', startedAt: ago(180), lastPausedAt: ago(pausedFor) },
        TRANSCODING
      );
      await fire({ id, node: first }, row.id);
      await patch(row.id, DIRECT_PLAY);
      expect(await runQueued()).toEqual(['skipped_condition_cleared']);

      // The same pause, an hour in: the pause and the first firing move back together.
      await patch(row.id, { ...TRANSCODING, lastPausedAt: ago(61) });
      await db
        .update(automationRuns)
        .set({ startedAt: ago(60 - pausedFor) })
        .where(eq(automationRuns.automationId, id));
      await lookAtPauses();
      await lookAtPauses();

      expect(announced).toBe(2);
      expect(await runQueued()).toEqual(['killed']);
    }
  );
});

describe('a stream that flaps between transcoding and direct play', () => {
  it('announces each direction once, however many of its stops were skipped', async () => {
    const rule = await automation('session.transcode_changed', [
      send,
      { type: 'trust', mode: 'adjust', amount: -5 },
      { type: 'if', conditions: when('is_transcoding', true), then: [kill], else: [] },
    ]);
    const row = await stream(await viewer(), { startedAt: ago(20) });

    for (let flap = 0; flap < 5; flap++) {
      await patch(row.id, TRANSCODING);
      await fire(rule, row.id);
      await patch(row.id, DIRECT_PLAY);
      await fire(rule, row.id);
      expect(await runQueued()).toEqual(flap === 0 ? ['skipped_condition_cleared'] : []);
    }

    expect(announced).toBe(2);
    const [account] = await db
      .select({ trust: serverUsers.trustScore })
      .from(serverUsers)
      .where(eq(serverUsers.id, row.serverUserId));
    expect(account?.trust).toBe(90);
  });
});

describe('stops that run at the same time', () => {
  it("stops every stream when the trigger's row is closed while its own stop is still under way", async () => {
    initKillQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    startKillWorker();
    try {
      setActionExecutorDeps(createActionExecutorDeps(redis));
      const who = await viewer();
      const rule = await automation('session.watched', [
        { type: 'kill_stream', target: 'all_user' },
      ]);
      // More streams than the worker takes at once, so the last start in the middle of the first.
      const rows = [];
      for (const startedAgo of [90, 80, 70, 60, 50, 40, 30]) {
        rows.push(await stream(who, { startedAt: ago(startedAgo) }));
      }
      const [trigger] = rows;
      if (!trigger) throw new Error('no trigger');
      setContextAssemblyDeps({
        getAllActiveSessions: async () => rows.map((row) => toRuleSession(row)) as never,
        gracePeriodSessionIds: () => new Set(),
      });
      stopOnServer.mockImplementation(async (serverSessionId: string) => {
        const row = rows.find((candidate) => candidate.plexSessionId === serverSessionId);
        if (row) await stopSessionAtomic({ session: row, stoppedAt: new Date() });
        if (row?.id === trigger.id) await new Promise((resolve) => setTimeout(resolve, 1500));
        return true;
      });

      await fire(rule, trigger.id);

      await vi.waitFor(
        async () => {
          const results = await db.select().from(ruleActionResults);
          const done = results.filter((result) => result.skipReason !== 'queued');
          expect(done).toHaveLength(7);
        },
        { timeout: 15_000, interval: 200 }
      );
      const open = await db
        .select()
        .from(sessions)
        .where(sql`${sessions.stoppedAt} is null`);
      expect(open).toEqual([]);
    } finally {
      await shutdownKillQueue();
    }
  }, 25_000);

  it('shows the message of the same automation first, without the automation waiting for it', async () => {
    initKillQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    startKillWorker();
    try {
      const order: string[] = [];
      setActionExecutorDeps({
        ...createActionExecutorDeps(redis),
        sendClientMessage: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          order.push('message');
        },
      });
      const who = await viewer();
      const rule = await automation('session.watched', [
        { type: 'message_client', message: 'Time is up' },
        { type: 'kill_stream' },
      ]);
      const row = await stream(who, { startedAt: ago(90) });
      stopOnServer.mockImplementation(async () => {
        order.push('stop');
        return true;
      });

      await fire(rule, row.id);
      expect(order).toEqual([]);

      await vi.waitFor(() => expect(order).toEqual(['message', 'stop']), { timeout: 15_000 });
      await vi.waitFor(async () => {
        const [run] = await runsOf(rule.id);
        expect(run?.steps).toEqual(
          expect.arrayContaining([
            { action: 'message_client', success: true, skipped: true, skipReason: 'queued' },
            { action: 'message_client', success: true },
          ])
        );
      });
    } finally {
      await shutdownKillQueue();
    }
  }, 25_000);

  it('lists how a message went after the step that queued it, however soon it was shown', async () => {
    initKillQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    startKillWorker();
    try {
      const rule = await automation('session.watched', [
        { type: 'message_client', message: 'Time is up' },
        send,
      ]);
      const messageSteps = async () =>
        ((await runsOf(rule.id))[0]?.steps ?? []).filter(
          (step) => (step as { action?: string }).action === 'message_client'
        );
      setActionExecutorDeps({
        ...createActionExecutorDeps(redis),
        sendClientMessage: async () => undefined,
        // The next action of the run is still busy when the message has been shown and recorded.
        enqueueAutomationNotification: async () => {
          await vi.waitFor(async () => expect(await messageSteps()).toHaveLength(1), {
            timeout: 10_000,
          });
          return 1;
        },
      });
      const row = await stream(await viewer(), { startedAt: ago(90) });

      await fire(rule, row.id);

      expect(await messageSteps()).toEqual([
        { action: 'message_client', success: true, skipped: true, skipReason: 'queued' },
        { action: 'message_client', success: true },
      ]);
      const [run] = await runsOf(rule.id);
      expect(run?.steps?.[0]).toHaveProperty('trigger');
    } finally {
      await shutdownKillQueue();
    }
  }, 25_000);
});

describe('a waited stop inside an IF whose run lists no actions', () => {
  const waited = { opts: { attempts: 3, delay: 60_000 } };
  const forget = (id: string, minutesAgo: number) =>
    db
      .update(automationRuns)
      .set({
        steps: sql`jsonb_build_array(${automationRuns.steps}->0)`,
        finishedAt: ago(minutesAgo),
      })
      .where(eq(automationRuns.automationId, id));
  const only = () => {
    const [job] = queued.splice(0);
    if (!job) throw new Error('no stop queued');
    return job;
  };
  const stopOnTranscode: Action = {
    type: 'if',
    conditions: when('is_transcoding', true),
    then: [kill],
    else: [],
  };

  const eitherBranch = {
    ...stopOnTranscode,
    else: [{ ...kill, target: 'oldest' }],
  } as Action;

  it('is checked against the automation instead of going through', async () => {
    const who = await viewer();
    const rule = await automation('session.paused', [stopOnTranscode]);
    const back = await stream(who, { state: 'paused', lastPausedAt: ago(1) }, TRANSCODING);
    const still = await stream(who, { state: 'paused', lastPausedAt: ago(1) }, TRANSCODING);
    await fire(rule, back.id);
    const first = only();
    await fire(rule, still.id);
    const second = only();
    await forget(rule.id, 2);
    await patch(back.id, DIRECT_PLAY);

    await runJob(first, 0, waited);
    await runJob(second, 0, waited);

    expect((await readRow(back.id)).stoppedAt).toBeNull();
    expect((await readRow(still.id)).forceStopped).toBe(true);
  });

  it('is not carried out, and says so on the run, when it could have come from either branch', async () => {
    const rule = await automation('session.paused', [eitherBranch]);
    const row = await stream(
      await viewer(),
      { state: 'paused', lastPausedAt: ago(1) },
      TRANSCODING
    );
    await fire(rule, row.id);
    const job = only();
    await forget(rule.id, 2);
    await patch(row.id, DIRECT_PLAY);

    await runJob(job, 0, waited);

    expect((await readRow(row.id)).stoppedAt).toBeNull();
    const [run] = await runsOf(rule.id);
    expect(run?.steps?.at(-1)).toMatchObject({
      action: 'kill_stream',
      success: false,
      message: expect.stringContaining('could not be checked'),
    });
    expect(run?.data.triggerId).toBe(rule.node.id);
  });

  it('waits a moment for a run still working through its actions, when it could have come from either branch', async () => {
    const rule = await automation('session.paused', [eitherBranch]);
    const row = await stream(
      await viewer(),
      { state: 'paused', lastPausedAt: ago(1) },
      TRANSCODING
    );
    await fire(rule, row.id);
    await forget(rule.id, 0);

    await expect(
      runJob(only(), 0, { ...waited, moveToDelayed: async () => undefined })
    ).rejects.toThrow(DelayedError);
    expect((await readRow(row.id)).stoppedAt).toBeNull();
  });

  it('goes through once the actions are listed when the automation itself ended the IF', async () => {
    const rule = await automation('session.paused', [
      {
        type: 'if',
        conditions: when('trust_score', 100),
        then: [{ type: 'trust', mode: 'adjust', amount: -10 }, kill],
        else: [],
      },
    ]);
    const row = await pausedStream(await viewer(), 90, 1);
    await fire(rule, row.id);
    const job = only();
    const [listed] = await runsOf(rule.id);
    // A later action is still running, so the run does not list any yet.
    await forget(rule.id, 0);

    await expect(
      runJob(job, 0, { ...waited, moveToDelayed: async () => undefined })
    ).rejects.toThrow(DelayedError);
    await db
      .update(automationRuns)
      .set({ steps: listed?.steps })
      .where(eq(automationRuns.automationId, rule.id));
    await runJob(job, 0, waited);

    expect((await readRow(row.id)).forceStopped).toBe(true);
  });

  const besideAnIf = [
    kill,
    { ...stopOnTranscode, then: [{ ...kill, target: 'all_user' }] } as Action,
  ];
  it.each([
    { name: 'on its own, right after the match', actions: [kill], minutes: 0 },
    {
      name: 'beside an IF that does not hold, right after the match',
      actions: besideAnIf,
      minutes: 0,
    },
    { name: 'beside an IF that does not hold, later on', actions: besideAnIf, minutes: 2 },
  ])('carries out a stop outside any IF, $name', async ({ actions, minutes }) => {
    const rule = await automation('session.paused', actions);
    const row = await stream(
      await viewer(),
      { state: 'paused', lastPausedAt: ago(1) },
      DIRECT_PLAY
    );
    await fire(rule, row.id);
    await forget(rule.id, minutes);

    await runJob(only(), 0, { ...waited, moveToDelayed: async () => undefined });

    expect((await readRow(row.id)).forceStopped).toBe(true);
  });
});
