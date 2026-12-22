import { describe, expect, it } from 'vitest';
import type { EngineAutomation, TriggerNode } from '@tracearr/shared';
import { CROSSING_PAD_MS } from '../wakes/crossings.js';
import {
  type RunStream,
  firingKey,
  hasNewerOpenStream,
  judgeNodes,
  playCounts,
  playedForNodes,
  runOf,
} from '../wakes/playClock.js';

const m = (minutes: number) => minutes * 60_000;

function stream(overrides: Partial<RunStream> = {}): RunStream {
  const startedAt = overrides.startedAt ?? 0;
  const stoppedAt = overrides.stoppedAt === undefined ? startedAt + m(20) : overrides.stoppedAt;
  return {
    id: 's',
    mediaType: 'episode',
    durationMs: stoppedAt === null ? null : stoppedAt - startedAt,
    pausedDurationMs: 0,
    lastPausedAt: null,
    stoppedByTracearr: false,
    ...overrides,
    startedAt,
    stoppedAt,
  };
}

function playedFor(id: string, minutes: number, pauseResets: boolean): TriggerNode {
  return { id, type: 'session.played_for', enabled: true, params: { minutes, pauseResets } };
}

function rule(overrides: Partial<EngineAutomation>): EngineAutomation {
  return {
    id: 'r',
    name: 'r',
    isActive: true,
    severity: 'warning',
    triggers: [],
    conditions: { groups: [] },
    actions: { actions: [] },
    ...overrides,
  } as unknown as EngineAutomation;
}

describe('runOf', () => {
  it('chains streams that start within five minutes of the last stop', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20) });
    const b = stream({ id: 'b', startedAt: m(22), stoppedAt: m(44) });
    const c = stream({ id: 'c', startedAt: m(45), stoppedAt: null });
    expect(runOf([c, b, a], 'c')?.map((s) => s.id)).toEqual(['c', 'b', 'a']);
  });

  it('ends at a gap of more than five minutes', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20) });
    const b = stream({ id: 'b', startedAt: m(25) + 1, stoppedAt: null });
    expect(runOf([b, a], 'b')?.map((s) => s.id)).toEqual(['b']);
  });

  it('ends at a stream Tracearr stopped and leaves it out', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20) });
    const b = stream({ id: 'b', startedAt: m(20), stoppedAt: m(40), stoppedByTracearr: true });
    const c = stream({ id: 'c', startedAt: m(41), stoppedAt: null });
    expect(runOf([c, b, a], 'c')?.map((s) => s.id)).toEqual(['c']);
  });

  it('joins a stream that overlaps the run', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(30) });
    const b = stream({ id: 'b', startedAt: m(29), stoppedAt: null });
    expect(runOf([b, a], 'b')?.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('is null when the stream is not in the list', () => {
    expect(runOf([stream({ id: 'a' })], 'zz')).toBeNull();
  });
});

describe('hasNewerOpenStream', () => {
  it('sees an open stream that started later, never a trailer', () => {
    const old = stream({ id: 'old', startedAt: m(0), stoppedAt: null });
    const next = stream({ id: 'next', startedAt: m(1), stoppedAt: null });
    const trailer = stream({ id: 'pre', mediaType: 'trailer', startedAt: m(2), stoppedAt: null });
    expect(hasNewerOpenStream([next, old], 'old')).toBe(true);
    expect(hasNewerOpenStream([next, old], 'next')).toBe(false);
    expect(hasNewerOpenStream([trailer, next, old], 'next')).toBe(false);
  });
});

describe('playCounts, strict', () => {
  it('adds each stopped stream, never more than the time to the next start', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(26), durationMs: m(26) });
    const b = stream({ id: 'b', startedAt: m(20), stoppedAt: null });
    expect(playCounts([b, a], m(50), null).strictMs).toBe(m(20) + m(30));
  });

  it('counts an open earlier stream to the next start, less its pauses', () => {
    const a = stream({
      id: 'a',
      startedAt: m(0),
      stoppedAt: null,
      durationMs: null,
      pausedDurationMs: m(2),
      lastPausedAt: m(17),
    });
    const b = stream({ id: 'b', startedAt: m(20), stoppedAt: null });
    expect(playCounts([b, a], m(30), null).strictMs).toBe(m(20) - m(2) - m(3) + m(10));
  });

  it('gives a trailer no time', () => {
    const film = stream({ id: 'film', startedAt: m(3), stoppedAt: null });
    const preroll = stream({
      id: 'pre',
      mediaType: 'trailer',
      startedAt: m(0),
      stoppedAt: m(3),
      durationMs: m(3),
    });
    expect(playCounts([film, preroll], m(13), null).strictMs).toBe(m(10));
  });

  it('leaves paused time out of the current stream', () => {
    const now = stream({
      id: 'c',
      startedAt: m(0),
      stoppedAt: null,
      pausedDurationMs: m(4),
      lastPausedAt: m(28),
    });
    expect(playCounts([now], m(30), null).strictMs).toBe(m(30) - m(4) - m(2));
  });

  it('starts at the first start in the run', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20), durationMs: m(20) });
    const b = stream({ id: 'b', startedAt: m(21), stoppedAt: null });
    expect(playCounts([b, a], m(40), null).strictStart).toBe(m(0));
  });
});

describe('playCounts, with the pause reset', () => {
  it('stops at an earlier stream with a minute or more paused and counts it as zero', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20), durationMs: m(20) });
    const b = stream({
      id: 'b',
      startedAt: m(20),
      stoppedAt: m(45),
      durationMs: m(22),
      pausedDurationMs: m(1),
    });
    const c = stream({ id: 'c', startedAt: m(45), stoppedAt: m(65), durationMs: m(20) });
    const d = stream({ id: 'd', startedAt: m(65), stoppedAt: null });
    const counts = playCounts([d, c, b, a], m(75), null);
    expect(counts.resetMs).toBe(m(20) + m(10));
    expect(counts.resetStart).toBe(m(45));
    expect(counts.strictMs).toBe(m(20) + m(22) + m(20) + m(10));
  });

  it('keeps counting through earlier pauses under a minute', () => {
    const a = stream({
      id: 'a',
      startedAt: m(0),
      stoppedAt: m(21),
      durationMs: m(20),
      pausedDurationMs: 59_999,
    });
    const b = stream({ id: 'b', startedAt: m(21), stoppedAt: null });
    expect(playCounts([b, a], m(31), null).resetMs).toBe(m(20) + m(10));
  });

  it('stops at an earlier open stream whose pause still running reached a minute by the next start', () => {
    const a = stream({
      id: 'a',
      startedAt: m(0),
      stoppedAt: null,
      durationMs: null,
      pausedDurationMs: 0,
      lastPausedAt: m(18),
    });
    const b = stream({ id: 'b', startedAt: m(20), stoppedAt: null });
    const counts = playCounts([b, a], m(30), null);
    expect(counts.resetMs).toBe(m(10));
    expect(counts.resetStart).toBe(m(20));
    expect(counts.strictMs).toBe(m(20) - m(2) + m(10));
  });

  it('keeps counting through an earlier pause still running for under a minute', () => {
    const a = stream({
      id: 'a',
      startedAt: m(0),
      stoppedAt: null,
      durationMs: null,
      pausedDurationMs: 0,
      lastPausedAt: m(20) - 59_999,
    });
    const b = stream({ id: 'b', startedAt: m(20), stoppedAt: null });
    const counts = playCounts([b, a], m(30), null);
    expect(counts.resetMs).toBe(m(20) - 59_999 + m(10));
    expect(counts.resetStart).toBe(m(0));
  });

  it('counts from the anchor in the current stream, less pauses after it', () => {
    const a = stream({ id: 'a', startedAt: m(0), stoppedAt: m(20), durationMs: m(20) });
    const b = stream({
      id: 'b',
      startedAt: m(20),
      stoppedAt: null,
      pausedDurationMs: m(5) + 30_000,
    });
    const counts = playCounts([b, a], m(60), { at: m(30), pausedMs: m(5) });
    expect(counts.resetMs).toBe(m(30) - 30_000);
    expect(counts.resetStart).toBe(m(30));
  });
});

describe('judgeNodes', () => {
  const strict = { ruleId: 'r1', nodeId: 'n1', minutes: 60, pauseResets: false };
  const reset = { ruleId: 'r2', nodeId: 'n2', minutes: 60, pauseResets: true };
  const counts = { strictMs: m(61), strictStart: 0, resetMs: m(61), resetStart: 0 };
  const none = new Map<string, number>();

  it('is due once the count reaches the minutes and nothing has fired', () => {
    const [verdict] = judgeNodes({
      nodes: [strict],
      counts,
      now: m(61),
      lastFiredAt: none,
      resetSeenAt: null,
    });
    expect(verdict).toMatchObject({ due: true, crossesAt: null, countMs: m(61) });
  });

  it('says when a node below its minutes will cross', () => {
    const below = { ...counts, strictMs: m(40) };
    const [verdict] = judgeNodes({
      nodes: [strict],
      counts: below,
      now: m(40),
      lastFiredAt: none,
      resetSeenAt: null,
    });
    expect(verdict).toMatchObject({ due: false, crossesAt: m(60) + CROSSING_PAD_MS });
  });

  it('is done for the run once it fired, with the option off', () => {
    const fired = new Map([[firingKey('r1', 'n1'), m(60)]]);
    const [verdict] = judgeNodes({
      nodes: [strict],
      counts,
      now: m(200),
      lastFiredAt: fired,
      resetSeenAt: m(100),
    });
    expect(verdict).toMatchObject({ due: false, crossesAt: null });
  });

  it('is due again with the option on only after a pause seen after the firing', () => {
    const fired = new Map([[firingKey('r2', 'n2'), m(60)]]);
    const args = { nodes: [reset], counts, now: m(200), lastFiredAt: fired };
    expect(judgeNodes({ ...args, resetSeenAt: null })[0]?.due).toBe(false);
    expect(judgeNodes({ ...args, resetSeenAt: m(59) })[0]?.due).toBe(false);
    expect(judgeNodes({ ...args, resetSeenAt: m(61) })[0]?.due).toBe(true);
  });

  it('reads each node off its own count', () => {
    const split = { strictMs: m(61), strictStart: 0, resetMs: m(10), resetStart: m(51) };
    const verdicts = judgeNodes({
      nodes: [strict, reset],
      counts: split,
      now: m(61),
      lastFiredAt: none,
      resetSeenAt: null,
    });
    expect(verdicts.map((v) => v.due)).toEqual([true, false]);
    expect(verdicts[1]).toMatchObject({ countStart: m(51), crossesAt: m(111) + CROSSING_PAD_MS });
  });
});

describe('playedForNodes', () => {
  it('lists enabled nodes on active rules only', () => {
    const rules = [
      rule({
        id: 'on',
        isActive: true,
        triggers: [playedFor('n1', 60, true), { ...playedFor('n2', 90, false), enabled: false }],
      }),
      rule({ id: 'off', isActive: false, triggers: [playedFor('n3', 60, true)] }),
    ];
    expect(playedForNodes(rules)).toEqual([
      { ruleId: 'on', nodeId: 'n1', minutes: 60, pauseResets: true },
    ]);
  });
});
