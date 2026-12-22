import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { EngineAutomation } from '@tracearr/shared';
import type { SQL } from 'drizzle-orm';

const MIN = 60_000;
const t0 = Date.UTC(2026, 11, 22, 20, 0, 0);

const rowWheres: SQL[] = [];
const readRow = vi.fn();
const mockOpenRows = vi.fn();
vi.mock('../../../db/client.js', () => ({
  db: {
    select: () => ({
      from: () => ({
        // where() awaited directly is the rehydrate scan; where().limit() is the read of one row.
        where: (clause: SQL) => ({
          then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            (mockOpenRows() as Promise<unknown>).then(res, rej),
          limit: () => {
            rowWheres.push(clause);
            return readRow() as Promise<unknown>;
          },
        }),
      }),
    }),
  },
}));
vi.mock('../../../db/schema.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
}));
const mockGetActiveAutomations = vi.fn();
const mockOnActiveAutomationsRefill = vi.fn();
vi.mock('../../../jobs/poller/database.js', () => ({
  getActiveAutomations: (...args: unknown[]) => mockGetActiveAutomations(...args),
  onActiveAutomationsRefill: (...args: unknown[]) => mockOnActiveAutomationsRefill(...args),
}));
const loadRunStreams = vi.fn();
const loadLastFirings = vi.fn();
vi.mock('../wakes/playRunReads.js', () => ({
  loadRunStreams: (...args: unknown[]) => loadRunStreams(...args),
  loadLastFirings: (...args: unknown[]) => loadLastFirings(...args),
}));
const mockLoadContext = vi.fn();
vi.mock('../events/contextAssembly.js', () => ({
  loadEvaluationContext: (...args: unknown[]) => mockLoadContext(...args),
  toRuleSession: (row: unknown) => row,
}));
const mockDispatch = vi.fn();
const mockSubscribe = vi.fn();
vi.mock('../events/dispatcher.js', () => ({
  dispatch: (...args: unknown[]) => mockDispatch(...args),
  subscribe: (...args: unknown[]) => mockSubscribe(...args),
}));
const mockBroadcast = vi.fn();
vi.mock('../../../jobs/poller/violations.js', () => ({
  broadcastViolations: (...args: unknown[]) => mockBroadcast(...args),
}));
const isLeader = vi.fn(() => true);
vi.mock('../../leaderLease.js', () => ({ isLeader: () => isLeader() }));
vi.mock('../../../utils/logger.js', () => ({
  automationsLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { CROSSING_PAD_MS } from '../wakes/crossings.js';
import { type RunStream, firingKey } from '../wakes/playClock.js';
import { WAKE_RETRY_MS } from '../wakes/wakeTimers.js';
import {
  PLAY_FIRST_LOOK_MS,
  lookAtStream,
  pendingPlayWakeCount,
  registerPlayWakeSubscriptions,
  rehydratePlayWakes,
  resetPlayWakesForTests,
  setPlayWakeDeps,
  stopPlayWakes,
} from '../wakes/playWakes.js';

const refs = {
  server: { id: 'srv', name: 'S', type: 'plex' },
  serverUser: {
    id: 'su1',
    userId: 'u1',
    username: 'x',
    thumbUrl: null,
    identityName: null,
    trustScore: 100,
    lastActivityAt: null,
    createdAt: new Date(),
    identityServerUserIds: [],
  },
};

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * MIN);

let rules: EngineAutomation[] = [];
function activeRules(next: EngineAutomation[]) {
  rules = next;
  mockGetActiveAutomations.mockResolvedValue(next);
}
function ruleWith(node: {
  nodeId: string;
  minutes: number;
  pauseResets: boolean;
  ruleId?: string;
}) {
  return {
    id: node.ruleId ?? `rule-${node.nodeId}`,
    name: node.nodeId,
    isActive: true,
    severity: 'warning',
    triggers: [
      {
        id: node.nodeId,
        type: 'session.played_for',
        enabled: true,
        params: { minutes: node.minutes, pauseResets: node.pauseResets },
      },
    ],
    conditions: { groups: [] },
    actions: { actions: [] },
  } as unknown as EngineAutomation;
}

interface RowFields {
  id: string;
  deviceId: string | null;
  state: 'playing' | 'paused';
  mediaType: string;
  startedAt: Date;
  stoppedAt: Date | null;
  lastPausedAt: Date | null;
  pausedDurationMs: number;
}
let current: RowFields;
function row(overrides: Partial<RowFields> = {}) {
  current = {
    id: 's1',
    deviceId: 'tv',
    state: 'playing',
    mediaType: 'episode',
    startedAt: minutesAgo(30),
    stoppedAt: null,
    lastPausedAt: null,
    pausedDurationMs: 0,
    ...overrides,
  };
  const rows = [{ ...current, serverId: 'srv', serverUserId: 'su1' }];
  readRow.mockResolvedValue(rows);
  return rows;
}
function open(stream: {
  id: string;
  startedAt: Date;
  pausedDurationMs?: number;
  lastPausedAt?: Date | null;
}): RunStream {
  return {
    id: stream.id,
    mediaType: 'episode',
    startedAt: stream.startedAt.getTime(),
    stoppedAt: null,
    durationMs: null,
    pausedDurationMs: stream.pausedDurationMs ?? 0,
    lastPausedAt: stream.lastPausedAt?.getTime() ?? null,
    stoppedByTracearr: false,
  };
}
function openRows(rows: { id: string }[]) {
  mockOpenRows.mockResolvedValue(rows);
}

const dispatched = () => mockDispatch.mock.calls.map((call) => call[0] as Record<string, unknown>);

type Handler = (event: unknown, inputs?: unknown, opts?: unknown) => Promise<void>;
async function emit(type: string, event: Record<string, unknown>): Promise<void> {
  const calls = mockSubscribe.mock.calls as unknown as [string, string, Handler][];
  const call = calls.find((c) => c[0] === type && c[1] === 'play-wakes');
  if (!call) throw new Error(`no play-wakes subscriber registered for ${type}`);
  const inputs = { activeAutomations: rules, activeSessions: [], recentSessions: [] };
  return call[2]({ type, ...event }, inputs, {});
}
function startedEvent(session: { id: string; mediaType?: string }) {
  return {
    at: new Date(),
    ...refs,
    session: { mediaType: 'episode', state: 'playing', ...session },
  };
}
function pausedEvent(session: { id: string }, pausedDurationMs = 0) {
  return {
    at: new Date(),
    ...refs,
    session: {
      serverUserId: 'su1',
      deviceId: 'tv',
      mediaType: 'episode',
      state: 'paused',
      ...session,
    },
    pauseData: { lastPausedAt: new Date(), pausedDurationMs },
  };
}
const resumedEvent = () => ({ sessionId: 's1', serverId: 'srv', at: new Date() });

describe('playWakes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    vi.clearAllMocks();
    rowWheres.length = 0;
    resetPlayWakesForTests();
    setPlayWakeDeps({ pubSubService: null });
    isLeader.mockReturnValue(true);
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    row();
    loadRunStreams.mockImplementation(async () => [open(current)]);
    loadLastFirings.mockResolvedValue(new Map());
    mockOpenRows.mockResolvedValue([]);
    mockLoadContext.mockResolvedValue({
      ...refs,
      inputs: { activeAutomations: rules, activeSessions: [], recentSessions: [] },
    });
    mockDispatch.mockResolvedValue({ violations: [], outcomes: [] });
    registerPlayWakeSubscriptions();
  });
  afterEach(() => {
    stopPlayWakes();
    vi.useRealTimers();
  });

  it('reads nothing on session.started and looks five seconds later', async () => {
    await emit('session.started', startedEvent({ id: 's1' }));
    expect(readRow).not.toHaveBeenCalled();
    expect(loadRunStreams).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PLAY_FIRST_LOOK_MS);
    expect(readRow).toHaveBeenCalledTimes(1);
  });

  it('does not throw from the session.started handler when arming fails', async () => {
    isLeader.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(emit('session.started', startedEvent({ id: 's1' }))).resolves.toBeUndefined();
  });

  it('tries an id with no row once more, then forgets it, without reading by id alone', async () => {
    readRow.mockResolvedValue([]);
    await lookAtStream('ghost');
    expect(readRow).toHaveBeenCalledTimes(1);
    expect(pendingPlayWakeCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    expect(readRow).toHaveBeenCalledTimes(2);
    for (const where of rowWheres) {
      const { sql, params } = new PgDialect().sqlToQuery(where);
      expect(sql).toContain('"sessions"."id" = $1');
      expect(sql).toContain('"sessions"."started_at" >= $2');
      expect(params[0]).toBe('ghost');
    }
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('looks at a stream normally when its row appears before the second try', async () => {
    row({ startedAt: minutesAgo(61) });
    readRow.mockResolvedValueOnce([]);
    await lookAtStream('s1');
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    expect(dispatched()).toEqual([expect.objectContaining({ triggerNodeId: 'n1' })]);
  });

  it('forgets a stream at once when its row goes missing after it was seen', async () => {
    row({ startedAt: minutesAgo(40) });
    await lookAtStream('s1');
    readRow.mockResolvedValue([]);
    await lookAtStream('s1');
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('arms nothing and reads nothing on start or pause when no active rule has the trigger', async () => {
    activeRules([]);
    await emit('session.started', startedEvent({ id: 's1' }));
    expect(pendingPlayWakeCount()).toBe(0);
    await emit('session.paused', pausedEvent({ id: 's1' }));
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(PLAY_FIRST_LOOK_MS);
    expect(mockGetActiveAutomations).not.toHaveBeenCalled();
    expect(readRow).not.toHaveBeenCalled();
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('sets no timer and dispatches nothing for a trailer that starts', async () => {
    row({ mediaType: 'trailer', startedAt: minutesAgo(61) });
    await emit('session.started', startedEvent({ id: 's1', mediaType: 'trailer' }));
    await vi.advanceTimersByTimeAsync(PLAY_FIRST_LOOK_MS);
    expect(pendingPlayWakeCount()).toBe(0);
    expect(dispatched()).toEqual([]);
  });

  it('returns before any read when no active rule has the trigger', async () => {
    activeRules([]);
    await emit('session.resumed', resumedEvent());
    await lookAtStream('s1');
    expect(readRow).not.toHaveBeenCalled();
  });

  it('does nothing when this instance is not the leader', async () => {
    isLeader.mockReturnValue(false);
    await lookAtStream('s1');
    expect(readRow).not.toHaveBeenCalled();
  });

  it.each(['trailer', 'track', 'photo'])('forgets a %s stream and sets no timer', async (type) => {
    row({ mediaType: type, startedAt: minutesAgo(61) });
    await lookAtStream('s1');
    expect(loadRunStreams).not.toHaveBeenCalled();
    expect(dispatched()).toEqual([]);
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('gives a stream with no device id a run of its own', async () => {
    row({ id: 's1', deviceId: null, startedAt: minutesAgo(61) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('s1');
    expect(loadRunStreams).not.toHaveBeenCalled();
    expect(loadLastFirings).toHaveBeenCalledWith(['s1'], ['rule-n1']);
    expect(dispatched()).toEqual([
      expect.objectContaining({ type: 'session.played_for', triggerNodeId: 'n1' }),
    ]);
  });

  it('sets a timer for the moment the nearest node will cross', async () => {
    row({ id: 's1', startedAt: minutesAgo(40) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('s1');
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(20 * MIN + CROSSING_PAD_MS);
    expect(dispatched()).toHaveLength(1);
  });

  it('leaves an older open row to the newer stream', async () => {
    row({ id: 'old', startedAt: minutesAgo(90) });
    loadRunStreams.mockResolvedValue([
      open({ id: 'new', startedAt: minutesAgo(1) }),
      open({ id: 'old', startedAt: minutesAgo(90) }),
    ]);
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('old');
    expect(dispatched()).toEqual([]);
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('sets no timer on a paused stream and takes the pause start from the row', async () => {
    row({ id: 's1', state: 'paused', lastPausedAt: minutesAgo(2), startedAt: minutesAgo(30) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await lookAtStream('s1');
    expect(pendingPlayWakeCount()).toBe(0);
    row({
      id: 's1',
      state: 'playing',
      lastPausedAt: null,
      pausedDurationMs: 2 * 60_000,
      startedAt: minutesAgo(30),
    });
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000 + CROSSING_PAD_MS);
    expect(dispatched()).toHaveLength(1);
  });

  it('does not restart the count for a pause under a minute', async () => {
    row({ id: 's1', startedAt: minutesAgo(50) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await lookAtStream('s1');
    await emit('session.paused', pausedEvent({ id: 's1' }));
    await vi.advanceTimersByTimeAsync(30_000);
    row({ id: 's1', startedAt: minutesAgo(50.5), pausedDurationMs: 30_000 });
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(10 * 60_000 + CROSSING_PAD_MS);
    expect(dispatched()).toHaveLength(1);
  });

  it('does not restart the count when short pauses it watched add up past a minute', async () => {
    const startedAt = minutesAgo(50);
    row({ startedAt });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await lookAtStream('s1');
    for (const pausedDurationMs of [40_000, 80_000]) {
      await emit('session.paused', pausedEvent({ id: 's1' }));
      await vi.advanceTimersByTimeAsync(40_000);
      row({ startedAt, pausedDurationMs });
      await emit('session.resumed', resumedEvent());
    }
    await vi.advanceTimersByTimeAsync(10 * MIN + CROSSING_PAD_MS);
    expect(dispatched()).toHaveLength(1);
  });

  it('starts the reset count at its first look on a stream with a minute of stored pause', async () => {
    row({ startedAt: minutesAgo(90), pausedDurationMs: 2 * MIN });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await lookAtStream('s1');
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60 * MIN + CROSSING_PAD_MS);
    expect(dispatched()).toHaveLength(1);
  });

  it('does not take a count started at its first look as a pause it watched end', async () => {
    row({ startedAt: minutesAgo(90), pausedDurationMs: 2 * MIN });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    loadLastFirings.mockResolvedValue(new Map([[firingKey('rule-n1', 'n1'), Date.now() - MIN]]));
    await lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(60 * MIN + CROSSING_PAD_MS);
    expect(dispatched()).toEqual([]);
  });

  it('fires a node that already fired in the run again after a pause it watched end', async () => {
    const startedAt = minutesAgo(70);
    row({ startedAt });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    loadLastFirings.mockResolvedValue(
      new Map([[firingKey('rule-n1', 'n1'), Date.now() - 10 * MIN]])
    );
    await lookAtStream('s1');
    expect(dispatched()).toEqual([]);

    await emit('session.paused', pausedEvent({ id: 's1' }));
    await vi.advanceTimersByTimeAsync(2 * MIN);
    row({ startedAt, pausedDurationMs: 2 * MIN });
    const resumedAt = new Date();
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(60 * MIN + CROSSING_PAD_MS);

    expect(dispatched()).toEqual([
      expect.objectContaining({ triggerNodeId: 'n1', countStartedAt: resumedAt }),
    ]);
  });

  it('dispatches a node once per stream for one count', async () => {
    row({ id: 's1', startedAt: minutesAgo(61) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('s1');
    await lookAtStream('s1');
    expect(dispatched()).toHaveLength(1);
  });

  it('dispatches a node once when two looks at a stream overlap', async () => {
    row({ startedAt: minutesAgo(61) });
    await Promise.all([lookAtStream('s1'), lookAtStream('s1')]);
    expect(dispatched()).toHaveLength(1);
  });

  it('resolves session.resumed without waiting for the look it starts', async () => {
    await emit('session.paused', pausedEvent({ id: 's1' }));
    readRow.mockImplementationOnce(() => new Promise(() => {}));
    const settled = vi.fn();
    void emit('session.resumed', resumedEvent()).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(readRow).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalled();
  });

  it('resolves rehydrate without waiting for the looks it starts', async () => {
    openRows([{ id: 's1' }]);
    readRow.mockImplementationOnce(() => new Promise(() => {}));
    const settled = vi.fn();
    void rehydratePlayWakes().then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(readRow).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalled();
  });

  it.each([
    ['the lease is lost', () => isLeader.mockReturnValue(false)],
    ['the producers stop', () => stopPlayWakes()],
  ])('neither dispatches nor sets a timer when %s during a look', async (_, lose) => {
    row({ startedAt: minutesAgo(61) });
    let resolveRules: ((value: unknown) => void) | undefined;
    mockGetActiveAutomations.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRules = resolve;
        })
    );
    const looking = lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(0);
    lose();
    resolveRules?.(rules);
    await looking;
    expect(dispatched()).toEqual([]);
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('ends a look that read the row paused as one look after the resume would', async () => {
    const startedAt = minutesAgo(30);
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await emit('session.paused', pausedEvent({ id: 's1' }));
    const pausedAt = new Date();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    const pausedRows = row({ startedAt, state: 'paused', lastPausedAt: pausedAt });
    let resolveRead: ((value: unknown) => void) | undefined;
    readRow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    const looking = lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(0);

    row({ startedAt, pausedDurationMs: 2 * MIN });
    await emit('session.resumed', resumedEvent());
    resolveRead?.(pausedRows);
    await looking;
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingPlayWakeCount()).toBe(1);

    // A resume with no pause seen before it: a pause start left over from the stale row would restart the count.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(30 * MIN - 1);
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(CROSSING_PAD_MS + 1);
    expect(dispatched()).toHaveLength(1);
  });

  it.each([
    ['a short pause', 30_000, 59 * MIN],
    ['a second long pause', 2 * MIN, 60 * MIN],
  ])(
    'counts from the right resume when %s follows a long one before any look runs',
    async (_, secondPauseMs, untilDue) => {
      const startedAt = minutesAgo(30);
      activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
      const rows = row({ startedAt });
      let resolveRead: ((value: unknown) => void) | undefined;
      readRow.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          })
      );
      const held = lookAtStream('s1');
      await vi.advanceTimersByTimeAsync(0);

      await emit('session.paused', pausedEvent({ id: 's1' }));
      await vi.advanceTimersByTimeAsync(2 * MIN);
      await emit('session.resumed', resumedEvent());
      await vi.advanceTimersByTimeAsync(MIN);
      await emit('session.paused', pausedEvent({ id: 's1' }, 2 * MIN));
      await vi.advanceTimersByTimeAsync(secondPauseMs);
      row({ startedAt, pausedDurationMs: 2 * MIN + secondPauseMs });
      await emit('session.resumed', resumedEvent());
      resolveRead?.(rows);
      await held;
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(untilDue + CROSSING_PAD_MS - 1);
      expect(dispatched()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatched()).toHaveLength(1);
    }
  );

  it('starts the count over after a pause of a minute or more whose start it never saw', async () => {
    const startedAt = minutesAgo(50);
    row({ startedAt });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    await lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(2 * MIN);
    row({ startedAt, pausedDurationMs: 2 * MIN });
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(60 * MIN + CROSSING_PAD_MS - 1);
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatched()).toHaveLength(1);
  });

  it('does not take a pause whose start it never saw as one that lets a rule fire again', async () => {
    const startedAt = minutesAgo(70);
    row({ startedAt });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    loadLastFirings.mockResolvedValue(
      new Map([[firingKey('rule-n1', 'n1'), Date.now() - 10 * MIN]])
    );
    await lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(2 * MIN);
    row({ startedAt, pausedDurationMs: 2 * MIN });
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(60 * MIN + CROSSING_PAD_MS);
    expect(dispatched()).toEqual([]);
  });

  it('keeps the count a watched resume started when a later look sees that pause banked', async () => {
    const startedAt = minutesAgo(30);
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: true })]);
    const rows = row({ startedAt });
    await lookAtStream('s1');
    let resolveRead: ((value: unknown) => void) | undefined;
    readRow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    const held = lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(0);

    await emit('session.paused', pausedEvent({ id: 's1' }));
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await emit('session.resumed', resumedEvent());
    await vi.advanceTimersByTimeAsync(MIN);
    await emit('session.paused', pausedEvent({ id: 's1' }, 2 * MIN));
    await vi.advanceTimersByTimeAsync(30_000);
    row({ startedAt, pausedDurationMs: 2.5 * MIN });
    await emit('session.resumed', resumedEvent());
    resolveRead?.(rows);
    await held;
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(59 * MIN + CROSSING_PAD_MS - 1);
    expect(dispatched()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatched()).toHaveLength(1);
  });

  it('neither dispatches nor sets a timer when the stream pauses during a look', async () => {
    const rows = row({ startedAt: minutesAgo(61) });
    let resolveRead: ((value: unknown) => void) | undefined;
    readRow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    const looking = lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(0);
    await emit('session.paused', pausedEvent({ id: 's1' }));
    resolveRead?.(rows);
    await looking;
    expect(dispatched()).toEqual([]);
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('dispatches one event per due node, each naming its node', async () => {
    row({ startedAt: minutesAgo(125) });
    activeRules([
      ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false }),
      ruleWith({ nodeId: 'n2', minutes: 120, pauseResets: false }),
      ruleWith({ nodeId: 'n3', minutes: 180, pauseResets: false }),
    ]);
    await lookAtStream('s1');
    expect(dispatched()).toEqual([
      expect.objectContaining({ triggerNodeId: 'n1', playedMinutes: 125 }),
      expect.objectContaining({ triggerNodeId: 'n2', playedMinutes: 125 }),
    ]);
    expect(pendingPlayWakeCount()).toBe(1);
  });

  it('names the owning rule on each firing when two rules share a node id', async () => {
    row({ startedAt: minutesAgo(125) });
    activeRules([
      ruleWith({ ruleId: 'a', nodeId: 'n1', minutes: 60, pauseResets: false }),
      ruleWith({ ruleId: 'b', nodeId: 'n1', minutes: 120, pauseResets: false }),
    ]);
    await lookAtStream('s1');
    await lookAtStream('s1');
    expect(dispatched()).toEqual([
      expect.objectContaining({ ruleId: 'a', triggerNodeId: 'n1' }),
      expect.objectContaining({ ruleId: 'b', triggerNodeId: 'n1' }),
    ]);
  });

  it('leaves a node unevaluated and retries when the rule pipeline threw', async () => {
    row({ startedAt: minutesAgo(61) });
    mockDispatch.mockResolvedValueOnce({
      violations: [],
      outcomes: [{ subscriber: 'session-rules', ok: false, error: new Error('tx') }],
    });
    await lookAtStream('s1');
    expect(dispatched()).toHaveLength(1);
    expect(pendingPlayWakeCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
    expect(dispatched()).toHaveLength(2);
    await lookAtStream('s1');
    expect(dispatched()).toHaveLength(2);
  });

  it.each([
    ['first', 'a'],
    ['second', 'b'],
  ])(
    'still dispatches every due node when the %s one fails, and retries only that one',
    async (_, failing) => {
      row({ startedAt: minutesAgo(125) });
      activeRules([
        ruleWith({ ruleId: 'a', nodeId: 'n1', minutes: 60, pauseResets: false }),
        ruleWith({ ruleId: 'b', nodeId: 'n2', minutes: 120, pauseResets: false }),
      ]);
      mockDispatch.mockImplementation(async (event: { ruleId: string }) => ({
        violations: [],
        outcomes: [
          event.ruleId === failing
            ? { subscriber: 'session-rules', ok: false, error: new Error('tx') }
            : { subscriber: 'session-rules', ok: true },
        ],
      }));
      await lookAtStream('s1');
      expect(dispatched().map((event) => event.ruleId)).toEqual(['a', 'b']);
      expect(pendingPlayWakeCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS);
      expect(dispatched().map((event) => event.ruleId)).toEqual(['a', 'b', failing]);
    }
  );

  it('dispatches nothing and sets no timer once the rule is gone', async () => {
    row({ id: 's1', startedAt: minutesAgo(40) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('s1');
    activeRules([]);
    await vi.advanceTimersByTimeAsync(20 * 60_000 + CROSSING_PAD_MS);
    expect(dispatched()).toEqual([]);
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it.each(['session.ended', 'session.media_changed'])('forgets the stream on %s', async (type) => {
    row({ id: 's1', startedAt: minutesAgo(40) });
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await lookAtStream('s1');
    expect(pendingPlayWakeCount()).toBe(1);
    await emit(type, { sessionId: 's1', serverId: 'srv', at: new Date() });
    expect(pendingPlayWakeCount()).toBe(0);
  });

  it('retries a look that threw in thirty seconds', async () => {
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    readRow.mockRejectedValueOnce(new Error('db'));
    await lookAtStream('s1');
    row({ id: 's1', startedAt: minutesAgo(61) });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dispatched()).toHaveLength(1);
  });

  /** Nothing reads the row until `ms` has passed, then exactly one look does. */
  async function expectRetryAfter(ms: number) {
    const before = readRow.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(readRow).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(readRow).toHaveBeenCalledTimes(before + 1);
  }

  it('waits longer after each failed look in a row: 30 seconds, then 1, 2 and 4 minutes', async () => {
    readRow.mockRejectedValue(new Error('db'));
    await lookAtStream('s1');
    for (const ms of [30_000, MIN, 2 * MIN, 4 * MIN]) await expectRetryAfter(ms);
  });

  it('never waits more than ten minutes between failed looks', async () => {
    readRow.mockRejectedValue(new Error('db'));
    await lookAtStream('s1');
    for (const ms of [30_000, MIN, 2 * MIN, 4 * MIN, 8 * MIN, 10 * MIN, 10 * MIN, 10 * MIN]) {
      await expectRetryAfter(ms);
    }
  });

  it('backs off a firing whose rule pipeline keeps failing the same way', async () => {
    row({ startedAt: minutesAgo(61) });
    mockDispatch.mockResolvedValue({
      violations: [],
      outcomes: [{ subscriber: 'session-rules', ok: false, error: new Error('tx') }],
    });
    await lookAtStream('s1');
    for (const ms of [30_000, MIN, 2 * MIN]) await expectRetryAfter(ms);
    expect(dispatched()).toHaveLength(4);
  });

  it('dispatches another rule at its crossing while a failing rule backs off', async () => {
    row({ startedAt: minutesAgo(61) });
    activeRules([
      ruleWith({ ruleId: 'a', nodeId: 'n1', minutes: 60, pauseResets: false }),
      ruleWith({ ruleId: 'b', nodeId: 'n2', minutes: 90, pauseResets: false }),
    ]);
    mockDispatch.mockImplementation(async (event: { ruleId: string }) => ({
      violations: [],
      outcomes: [
        event.ruleId === 'a'
          ? { subscriber: 'session-rules', ok: false, error: new Error('tx') }
          : { subscriber: 'session-rules', ok: true },
      ],
    }));
    const firings = (ruleId: string) =>
      dispatched().filter((event) => event.ruleId === ruleId).length;

    await lookAtStream('s1');
    // Failed looks at 0, 0.5, 1.5, 3.5, 7.5, 15.5 and 25.5 minutes; the next wait is ten minutes.
    await vi.advanceTimersByTimeAsync(29 * MIN + CROSSING_PAD_MS - 1);
    expect(firings('b')).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(firings('b')).toBe(1);

    const failedSoFar = firings('a');
    await vi.advanceTimersByTimeAsync(10 * MIN - 1);
    expect(firings('a')).toBe(failedSoFar);
    await vi.advanceTimersByTimeAsync(1);
    expect(firings('a')).toBe(failedSoFar + 1);
    expect(firings('b')).toBe(1);
  });

  it('keeps another rule on its crossing when the context read throws while a failing rule backs off', async () => {
    row({ startedAt: minutesAgo(61) });
    activeRules([
      ruleWith({ ruleId: 'a', nodeId: 'n1', minutes: 60, pauseResets: false }),
      ruleWith({ ruleId: 'b', nodeId: 'n2', minutes: 90, pauseResets: false }),
    ]);
    mockDispatch.mockImplementation(async (event: { ruleId: string }) => ({
      violations: [],
      outcomes: [
        event.ruleId === 'a'
          ? { subscriber: 'session-rules', ok: false, error: new Error('tx') }
          : { subscriber: 'session-rules', ok: true },
      ],
    }));
    const firings = (ruleId: string) =>
      dispatched().filter((event) => event.ruleId === ruleId).length;

    await lookAtStream('s1');
    // Failed looks at 0, 0.5, 1.5, 3.5, 7.5 and 15.5 minutes; the one at 25.5 cannot read its context.
    await vi.advanceTimersByTimeAsync(25.5 * MIN - 1);
    mockLoadContext.mockRejectedValueOnce(new Error('redis'));
    await vi.advanceTimersByTimeAsync(1);
    expect(mockLoadContext).toHaveBeenCalledTimes(7);

    await vi.advanceTimersByTimeAsync(3.5 * MIN + CROSSING_PAD_MS - 1);
    expect(firings('b')).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(firings('b')).toBe(1);
  });

  it('keeps no failure and sets no timer for a look that throws after leadership is lost', async () => {
    let rejectRead: ((reason: unknown) => void) | undefined;
    readRow.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRead = reject;
        })
    );
    const looking = lookAtStream('s1');
    await vi.advanceTimersByTimeAsync(0);
    isLeader.mockReturnValue(false);
    stopPlayWakes();
    rejectRead?.(new Error('db'));
    await looking;
    expect(pendingPlayWakeCount()).toBe(0);

    isLeader.mockReturnValue(true);
    readRow.mockRejectedValueOnce(new Error('db'));
    await lookAtStream('s1');
    await expectRetryAfter(30_000);
  });

  it('starts the wait over at thirty seconds after a clean look', async () => {
    readRow.mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db'));
    await lookAtStream('s1');
    await expectRetryAfter(30_000);
    await expectRetryAfter(MIN);
    readRow.mockRejectedValueOnce(new Error('db'));
    await lookAtStream('s1');
    await expectRetryAfter(30_000);
  });

  it('starts the wait over at thirty seconds once the stream is forgotten', async () => {
    readRow.mockRejectedValue(new Error('db'));
    await lookAtStream('s1');
    await expectRetryAfter(30_000);
    await emit('session.ended', { sessionId: 's1', serverId: 'srv', at: new Date() });
    await lookAtStream('s1');
    await expectRetryAfter(30_000);
  });

  it('keeps the wait it has backed off to across a look that a pause and resume left stale', async () => {
    readRow.mockRejectedValue(new Error('db'));
    await lookAtStream('s1');
    for (const ms of [30_000, MIN, 2 * MIN, 4 * MIN]) await expectRetryAfter(ms);

    const rows = row();
    let resolveRead: ((value: unknown) => void) | undefined;
    readRow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    await vi.advanceTimersByTimeAsync(8 * MIN);
    await emit('session.paused', pausedEvent({ id: 's1' }));
    await emit('session.resumed', resumedEvent());
    readRow.mockRejectedValueOnce(new Error('db'));
    resolveRead?.(rows);
    await vi.advanceTimersByTimeAsync(0);

    await expectRetryAfter(10 * MIN);
  });

  it('broadcasts the violations a dispatch returns with the stream', async () => {
    const pubSubService = { publish: vi.fn() };
    setPlayWakeDeps({ pubSubService });
    mockDispatch.mockResolvedValue({
      violations: [{ violation: { id: 'v1' }, rule: { id: 'rule-n1', name: 'n1', type: null } }],
      outcomes: [],
    });
    row({ startedAt: minutesAgo(61) });
    await lookAtStream('s1');
    expect(mockBroadcast).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ id: 's1' }),
      pubSubService
    );
  });

  it('still dispatches the next due node when a broadcast throws, and does not dispatch the first again', async () => {
    setPlayWakeDeps({ pubSubService: { publish: vi.fn() } });
    row({ startedAt: minutesAgo(125) });
    activeRules([
      ruleWith({ ruleId: 'a', nodeId: 'n1', minutes: 60, pauseResets: false }),
      ruleWith({ ruleId: 'b', nodeId: 'n2', minutes: 120, pauseResets: false }),
    ]);
    mockDispatch.mockImplementation(async (event: { ruleId: string }) => ({
      violations: [{ violation: { id: `v-${event.ruleId}` }, rule: { id: event.ruleId } }],
      outcomes: [{ subscriber: 'session-rules', ok: true }],
    }));
    mockBroadcast.mockRejectedValueOnce(new Error('redis'));

    await lookAtStream('s1');
    expect(dispatched().map((event) => event.ruleId)).toEqual(['a', 'b']);
    expect(mockBroadcast).toHaveBeenCalledTimes(2);

    await expectRetryAfter(WAKE_RETRY_MS);
    expect(dispatched().map((event) => event.ruleId)).toEqual(['a', 'b']);
  });

  it('looks at every open stream on rehydrate, and again when the set of nodes changes', async () => {
    openRows([{ id: 's1' }, { id: 's2' }]);
    activeRules([ruleWith({ nodeId: 'n1', minutes: 60, pauseResets: false })]);
    await rehydratePlayWakes();
    await vi.advanceTimersByTimeAsync(0);
    expect(readRow).toHaveBeenCalledTimes(2);

    const refill = mockOnActiveAutomationsRefill.mock.calls[0]?.[0] as (
      rules: EngineAutomation[]
    ) => void;
    refill(rules);
    await vi.advanceTimersByTimeAsync(0);
    expect(readRow).toHaveBeenCalledTimes(2);
    refill([ruleWith({ nodeId: 'n1', minutes: 90, pauseResets: false })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(readRow).toHaveBeenCalledTimes(4);
  });
});
