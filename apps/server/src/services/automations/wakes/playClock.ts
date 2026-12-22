import type { EngineAutomation, TriggerNode } from '@tracearr/shared';
import { CROSSING_PAD_MS } from './crossings.js';

export const PLAY_RUN_GAP_MS = 5 * 60_000;
/** Whether every server keeps buffering out of its pause time is unknown, so a shorter pause is not a break. */
export const PLAY_RESET_PAUSE_MS = 60_000;
/** Covers the largest threshold, 24 hours played, with room for pauses and gaps; a longer run counts from this edge. */
export const PLAY_LOOKBACK_MS = 48 * 60 * 60 * 1000;

type PlayedForNode = Extract<TriggerNode, { type: 'session.played_for' }>;

export interface RunStream {
  id: string;
  mediaType: string;
  startedAt: number;
  stoppedAt: number | null;
  durationMs: number | null;
  pausedDurationMs: number;
  lastPausedAt: number | null;
  stoppedByTracearr: boolean;
}

/** Where the reset count starts inside the current stream. */
export interface CountAnchor {
  at: number;
  pausedMs: number;
}

export interface PlayCounts {
  strictMs: number;
  strictStart: number;
  resetMs: number;
  resetStart: number;
}

export interface PlayedForNodeRef {
  ruleId: string;
  nodeId: string;
  minutes: number;
  pauseResets: boolean;
}

export interface NodeVerdict {
  node: PlayedForNodeRef;
  countMs: number;
  countStart: number;
  due: boolean;
  /** When a node below its minutes will reach them; null once reached. */
  crossesAt: number | null;
}

export function firingKey(ruleId: string, nodeId: string): string {
  return `${ruleId}:${nodeId}`;
}

export function playedForNodes(rules: readonly EngineAutomation[]): PlayedForNodeRef[] {
  return rules.flatMap((rule) => {
    if (!rule.isActive) return [];
    return rule.triggers
      .filter((node): node is PlayedForNode => node.enabled && node.type === 'session.played_for')
      .map((node) => ({
        ruleId: rule.id,
        nodeId: node.id,
        minutes: node.params.minutes,
        pauseResets: node.params.pauseResets,
      }));
  });
}

export function hasNewerOpenStream(streams: readonly RunStream[], currentId: string): boolean {
  const index = streams.findIndex((stream) => stream.id === currentId);
  // A trailer never gets a timer, so it cannot take the clock over from the stream it sits in.
  return streams
    .slice(0, Math.max(index, 0))
    .some((stream) => stream.stoppedAt === null && stream.mediaType !== 'trailer');
}

/** The current stream first, then the earlier streams of its run, newest first. Null when the current stream is not in the list. */
export function runOf(streams: readonly RunStream[], currentId: string): RunStream[] | null {
  const index = streams.findIndex((stream) => stream.id === currentId);
  const current = streams[index];
  if (!current) return null;

  const run = [current];
  let earliestStart = current.startedAt;
  for (const stream of streams.slice(index + 1)) {
    if (stream.stoppedByTracearr) break;
    if (stream.stoppedAt !== null && earliestStart - stream.stoppedAt > PLAY_RUN_GAP_MS) break;
    run.push(stream);
    earliestStart = Math.min(earliestStart, stream.startedAt);
  }
  return run;
}

/** An open stream's paused_duration_ms takes in a pause only once it ends, so the one still running is measured to `end`. */
function runningPauseMs(stream: RunStream, end: number): number {
  return stream.lastPausedAt === null ? 0 : Math.max(0, end - stream.lastPausedAt);
}

/** Time played from `from` to `end`, less the pause banked since `from` and any pause still running at `end`. */
function playedSince(stream: RunStream, from: number, pausedBefore: number, end: number): number {
  const pausedMs = stream.pausedDurationMs - pausedBefore + runningPauseMs(stream, end);
  return Math.max(0, end - from - pausedMs);
}

/** Time a stream played before `end`, the next stream's start or now. A trailer links a run and adds no time. */
function playedMs(stream: RunStream, end: number): number {
  if (stream.mediaType === 'trailer') return 0;
  if (stream.stoppedAt !== null) return Math.min(stream.durationMs ?? 0, end - stream.startedAt);
  return playedSince(stream, stream.startedAt, 0, end);
}

export function playCounts(
  run: readonly RunStream[],
  now: number,
  anchor: CountAnchor | null
): PlayCounts {
  const [current, ...earlier] = run;
  if (!current) return { strictMs: 0, strictStart: now, resetMs: 0, resetStart: now };

  const currentMs = playedMs(current, now);
  let strictMs = currentMs;
  let strictStart = current.startedAt;
  let resetMs = anchor ? playedSince(current, anchor.at, anchor.pausedMs, now) : currentMs;
  let resetStart = anchor ? anchor.at : current.startedAt;
  // An anchor is a long pause inside the current stream, so nothing before it counts.
  let resetting = anchor === null;
  let nextStart = current.startedAt;

  for (const stream of earlier) {
    const ms = playedMs(stream, nextStart);
    strictMs += ms;
    strictStart = stream.startedAt;
    const pausedMs = stream.pausedDurationMs + runningPauseMs(stream, nextStart);
    if (resetting && pausedMs >= PLAY_RESET_PAUSE_MS) resetting = false;
    if (resetting) {
      resetMs += ms;
      resetStart = stream.startedAt;
    }
    nextStart = stream.startedAt;
  }
  return { strictMs, strictStart, resetMs, resetStart };
}

export function judgeNodes(args: {
  nodes: readonly PlayedForNodeRef[];
  counts: PlayCounts;
  now: number;
  lastFiredAt: ReadonlyMap<string, number>;
  resetSeenAt: number | null;
}): NodeVerdict[] {
  const { counts, now, lastFiredAt, resetSeenAt } = args;
  return args.nodes.map((node) => {
    const countMs = node.pauseResets ? counts.resetMs : counts.strictMs;
    const countStart = node.pauseResets ? counts.resetStart : counts.strictStart;
    const thresholdMs = node.minutes * 60_000;
    if (countMs < thresholdMs) {
      return {
        node,
        countMs,
        countStart,
        due: false,
        crossesAt: now + thresholdMs - countMs + CROSSING_PAD_MS,
      };
    }
    const firedAt = lastFiredAt.get(firingKey(node.ruleId, node.nodeId));
    // Stored paused time is not proof of a break: only a pause the service saw end re-arms a node.
    const due =
      firedAt === undefined || (node.pauseResets && resetSeenAt !== null && resetSeenAt > firedAt);
    return { node, countMs, countStart, due, crossesAt: null };
  });
}
