/**
 * The played-for clock against a real database: streams backdated from now, real rules through
 * the rule pipeline, and a look at a stream taken directly. A firing is read back from the run
 * rows, which is what keeps a rule from repeating across a run and what lets a viewer Tracearr
 * stopped start over.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playWakes
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { createTestAutomation, createTestSession } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { automationRuns, sessions } from '../../src/db/schema.js';
import { invalidateAutomationsCache } from '../../src/jobs/poller/database.js';
import { setContextAssemblyDeps } from '../../src/services/automations/events/contextAssembly.js';
import { resetDispatcherForTests } from '../../src/services/automations/events/dispatcher.js';
import {
  registerRuleSubscribers,
  resetRuleSubscribersForTests,
} from '../../src/services/automations/events/subscribers.js';
import {
  lookAtStream,
  pendingPlayWakeCount,
  resetPlayWakesForTests,
} from '../../src/services/automations/wakes/playWakes.js';
import { type Viewer, logTermination, recordFiring, viewer } from './playRunFixtures.js';
import type { AutomationConditions } from '@tracearr/shared';

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/leaderLease.js')>()),
  isLeader: () => true,
}));

const MIN = 60_000;

let now: number;
const at = (minutesAgo: number) => new Date(now - minutesAgo * MIN);

/** One stream on the viewer's TV, from `from` minutes ago until `to` minutes ago, or still open. */
async function stream(
  who: Viewer,
  from: number,
  to: number | null,
  extra: { episodeNumber?: number; pausedDurationMs?: number } = {}
) {
  return createTestSession({
    ...who,
    ...extra,
    deviceId: 'tv',
    mediaType: 'episode',
    state: to === null ? 'playing' : 'stopped',
    startedAt: at(from),
    stoppedAt: to === null ? null : at(to),
    durationMs: to === null ? null : (from - to) * MIN - (extra.pausedDurationMs ?? 0),
  });
}

async function stop(id: string, from: number, to: number, set: { forceStopped?: boolean } = {}) {
  await db
    .update(sessions)
    .set({ ...set, state: 'stopped', stoppedAt: at(to), durationMs: (from - to) * MIN })
    .where(eq(sessions.id, id));
}

async function playedForRule(
  minutes: number,
  pauseResets = false,
  conditions?: AutomationConditions,
  nodeId: string = randomUUID()
) {
  const rule = await createTestAutomation({
    kind: 'notification',
    ...(conditions ? { conditions } : {}),
    triggers: [
      { id: nodeId, type: 'session.played_for', enabled: true, params: { minutes, pauseResets } },
    ],
  });
  invalidateAutomationsCache();
  return { id: rule.id, nodeId };
}

async function runsOf(automationId: string, outcome?: 'completed' | 'stopped_by_condition') {
  const rows = await db
    .select({ sessionId: automationRuns.sessionId })
    .from(automationRuns)
    .where(
      and(
        eq(automationRuns.automationId, automationId),
        outcome ? eq(automationRuns.outcome, outcome) : undefined
      )
    );
  return rows.map((row) => row.sessionId);
}

describe('the played-for clock', () => {
  beforeEach(() => {
    now = Date.now();
    resetDispatcherForTests();
    resetRuleSubscribersForTests();
    registerRuleSubscribers();
    resetPlayWakesForTests();
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [],
      gracePeriodSessionIds: () => new Set(),
    });
  });
  afterEach(() => {
    resetPlayWakesForTests();
    vi.useRealTimers();
  });

  it('fires once across a run', async () => {
    const who = await viewer();
    const rule = await playedForRule(60);
    await stream(who, 65, 40);
    await stream(who, 40, 15);
    const third = await stream(who, 15, null);

    await lookAtStream(third.id);
    expect(await runsOf(rule.id, 'completed')).toEqual([third.id]);

    await stop(third.id, 15, 0.5);
    const fourth = await stream(who, 0, null);
    await lookAtStream(fourth.id);

    expect(await runsOf(rule.id, 'completed')).toEqual([third.id]);
  });

  it('begins from zero when the viewer restarts after Tracearr stopped the stream', async () => {
    const who = await viewer();
    const rule = await playedForRule(60);
    await stream(who, 66, 41);
    await stream(who, 41, 16);
    const third = await stream(who, 16, null);
    await lookAtStream(third.id);
    expect(await runsOf(rule.id, 'completed')).toEqual([third.id]);

    await stop(third.id, 16, 1);
    await logTermination(who, third);
    const restarted = await stream(who, 0, null);
    await lookAtStream(restarted.id);

    expect(await runsOf(rule.id)).toEqual([third.id]);
    expect(pendingPlayWakeCount()).toBe(1);
  });

  it('fires a threshold the run passed with no look at the next look', async () => {
    const who = await viewer();
    const rule = await playedForRule(60);
    await stream(who, 70, 45);
    const second = await stream(who, 45, null);

    await lookAtStream(second.id);

    expect(await runsOf(rule.id, 'completed')).toEqual([second.id]);
  });

  it('fires each of two rules once, at its own threshold, across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const who = await viewer();
    const hour = await playedForRule(60);
    const twoHours = await playedForRule(120);
    await stream(who, 65, 40);
    await stream(who, 40, 15);
    const third = await stream(who, 15, null);

    await lookAtStream(third.id);
    expect(await runsOf(hour.id, 'completed')).toEqual([third.id]);
    expect(await runsOf(twoHours.id, 'completed')).toEqual([]);

    resetPlayWakesForTests();
    vi.setSystemTime(now + 60 * MIN);
    await lookAtStream(third.id);

    expect(await runsOf(hour.id)).toEqual([third.id]);
    expect(await runsOf(twoHours.id, 'completed')).toEqual([third.id]);
  });

  it('fires each of two rules that share a node id once, at its own threshold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const who = await viewer();
    const nodeId = randomUUID();
    const hour = await playedForRule(60, false, undefined, nodeId);
    const twoHours = await playedForRule(120, false, undefined, nodeId);
    await stream(who, 65, 40);
    await stream(who, 40, 15);
    const third = await stream(who, 15, null);

    await lookAtStream(third.id);
    expect(await runsOf(hour.id, 'completed')).toEqual([third.id]);
    expect(await runsOf(twoHours.id)).toEqual([]);

    await stop(third.id, 15, 0.5);
    const fourth = await stream(who, 0, null);
    vi.setSystemTime(now + 60 * MIN);
    await lookAtStream(fourth.id);

    expect(await runsOf(hour.id)).toEqual([third.id]);
    expect(await runsOf(twoHours.id, 'completed')).toEqual([fourth.id]);
  });

  it('reads conditions that failed again on the next stream of the run', async () => {
    const who = await viewer();
    const rule = await playedForRule(60, false, {
      groups: [{ conditions: [{ field: 'episode_number', operator: 'gt', value: 1 }] }],
    });
    const first = await stream(who, 65, null, { episodeNumber: 1 });

    await lookAtStream(first.id);
    await lookAtStream(first.id);
    expect(await runsOf(rule.id, 'stopped_by_condition')).toEqual([first.id]);
    expect(await runsOf(rule.id, 'completed')).toEqual([]);

    await stop(first.id, 65, 0.5);
    const second = await stream(who, 0, null, { episodeNumber: 2 });
    await lookAtStream(second.id);

    expect(await runsOf(rule.id, 'completed')).toEqual([second.id]);
  });

  it('does not take stored paused time as a pause that lets a rule fire again', async () => {
    const who = await viewer();
    const rule = await playedForRule(60, true);
    await stream(who, 141, 111);
    const second = await stream(who, 111, 81);
    await recordFiring({
      automationId: rule.id,
      sessionId: second.id,
      serverUserId: who.serverUserId,
      triggerId: rule.nodeId,
      at: at(85),
    });
    await stream(who, 81, 61, { pausedDurationMs: 2 * MIN });
    const fourth = await stream(who, 61, null);

    await lookAtStream(fourth.id);

    expect(await runsOf(rule.id)).toEqual([second.id]);
  });

  it('does not end a run on the force_stopped flag alone', async () => {
    const who = await viewer();
    const rule = await playedForRule(60);
    await stream(who, 65, 40);
    const middle = await stream(who, 40, 15);
    await stop(middle.id, 40, 15, { forceStopped: true });
    const third = await stream(who, 15, null);

    await lookAtStream(third.id);

    expect(await runsOf(rule.id, 'completed')).toEqual([third.id]);
  });
});
