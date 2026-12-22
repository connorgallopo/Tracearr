import { and, eq, gte, isNull, notInArray } from 'drizzle-orm';
import type { EngineAutomation, MediaType } from '@tracearr/shared';
import { db } from '../../../db/client.js';
import { sessions } from '../../../db/schema.js';
import { activeSessionFloor } from '../../../db/sessions/row.js';
import { getActiveAutomations } from '../../../jobs/poller/database.js';
import { broadcastViolations } from '../../../jobs/poller/violations.js';
import { automationsLogger } from '../../../utils/logger.js';
import { isLeader } from '../../leaderLease.js';
import { loadEvaluationContext, toRuleSession } from '../events/contextAssembly.js';
import { dispatch, subscribe } from '../events/dispatcher.js';
import {
  type CountAnchor,
  PLAY_LOOKBACK_MS,
  PLAY_RESET_PAUSE_MS,
  type RunStream,
  firingKey,
  hasNewerOpenStream,
  judgeNodes,
  playCounts,
  playedForNodes,
  runOf,
} from './playClock.js';
import { loadLastFirings, loadRunStreams } from './playRunReads.js';
import { WAKE_RETRY_MS, createWakeTimers, onWakeRulesChange } from './wakeTimers.js';
import type { PubSubService } from '../../cache.js';
import type { SessionRow, SubscriberOutcome } from '../events/types.js';

/** The row is committed and its start final by then; session.started fires inside the insert. */
export const PLAY_FIRST_LOOK_MS = 5_000;

/** The longest wait between failed looks; the first is WAKE_RETRY_MS, doubling up to this. */
const RETRY_CEILING_MS = 10 * 60_000;

/** Music and photos never count, and a trailer adds no time, so none of them is judged. */
const UNCLOCKED_MEDIA: ReadonlySet<MediaType> = new Set(['trailer', 'track', 'photo']);

interface StreamClock {
  /** Only the first look may start a count from stored pause time: when that pause ended is not stored. */
  looked: boolean;
  /** The first look found no row; it gets one more try before the stream is forgotten. */
  missedRow: boolean;
  /** The row's paused total the service has accounted for, by a look or a pause it watched end. The first look sets it. */
  seenPausedMs: number;
  /** When the pause now running began. */
  pausedAt: number | null;
  /** The end of a pause of a minute or more that the next look has yet to start the count from. */
  resumedAt: number | null;
  anchor: CountAnchor | null;
  /** The count start each node was last evaluated for in this stream, by firingKey. */
  evaluated: Map<string, number>;
  /** Bumped by a pause or a resume, so a look already in flight writes nothing from the row it read. */
  version: number;
}

const timers = createWakeTimers<null>((sessionId) => {
  timers.cancel(sessionId);
  void lookAtStream(sessionId);
});
const clocks = new Map<string, StreamClock>();
/** When the service last watched a pause of a minute or more end, per viewer and device. */
const watchedResets = new Map<string, number>();
const looks = new Map<string, Promise<void>>();
/** Failed looks in a row per stream; a stream plays for hours, so a lasting failure backs off. */
const failedLooks = new Map<string, number>();
let deps: { pubSubService: Pick<PubSubService, 'publish'> | null } = { pubSubService: null };
let registered = false;

export function setPlayWakeDeps(next: {
  pubSubService: Pick<PubSubService, 'publish'> | null;
}): void {
  deps = next;
}

export function pendingPlayWakeCount(): number {
  return timers.size();
}

function clockFor(sessionId: string): StreamClock {
  let clock = clocks.get(sessionId);
  if (!clock) {
    clock = {
      looked: false,
      missedRow: false,
      seenPausedMs: 0,
      pausedAt: null,
      resumedAt: null,
      anchor: null,
      evaluated: new Map(),
      version: 0,
    };
    clocks.set(sessionId, clock);
  }
  return clock;
}

function forget(sessionId: string): void {
  timers.cancel(sessionId);
  clocks.delete(sessionId);
  failedLooks.delete(sessionId);
}

/** stopProducers calls this on demotion; without it a former leader's timers keep firing. */
export function stopPlayWakes(): void {
  timers.clear();
  clocks.clear();
  watchedResets.clear();
  failedLooks.clear();
}

function viewerDevice(stream: Pick<SessionRow, 'id' | 'serverUserId' | 'deviceId'>): string {
  return `${stream.serverUserId}:${stream.deviceId ?? stream.id}`;
}

function noteWatchedReset(key: string, at: number): void {
  for (const [other, seenAt] of watchedResets) {
    if (at - seenAt > PLAY_LOOKBACK_MS) watchedResets.delete(other);
  }
  watchedResets.set(key, at);
}

function watchedResetFor(key: string, now: number): number | null {
  const at = watchedResets.get(key);
  return at !== undefined && now - at <= PLAY_LOOKBACK_MS ? at : null;
}

/** Starts the reset count at a pending watched resume, from the stream's paused total as of that resume. */
function startCountAtResume(clock: StreamClock, viewer: string, pausedMs: number): void {
  if (clock.resumedAt === null) return;
  clock.anchor = { at: clock.resumedAt, pausedMs };
  noteWatchedReset(viewer, clock.resumedAt);
  clock.resumedAt = null;
}

function runStreamOf(row: SessionRow): RunStream {
  return {
    id: row.id,
    mediaType: row.mediaType,
    startedAt: row.startedAt.getTime(),
    stoppedAt: null,
    durationMs: row.durationMs,
    pausedDurationMs: row.pausedDurationMs,
    lastPausedAt: row.lastPausedAt?.getTime() ?? null,
    stoppedByTracearr: false,
  };
}

/** A look failed after its nodes were judged; the nodes not yet due still have their crossing to keep. */
class FiringFailed extends Error {
  readonly nextCrossing: number | null;

  constructor(nextCrossing: number | null, cause: unknown) {
    super('Played-for firing failed', { cause });
    this.nextCrossing = nextCrossing;
  }
}

/** One look at a stream: read it, judge each node, dispatch what is due, set the next timer. */
export function lookAtStream(sessionId: string): Promise<void> {
  // One look per stream at a time, so two looks cannot both dispatch a node for one count. It is
  // also why a look may forget the stream or cancel its timer without checking `current` first:
  // nothing outside a look arms a timer for a stream that already has a clock.
  const previous = looks.get(sessionId) ?? Promise.resolve();
  const next = previous.then(() => lookWithRetry(sessionId));
  looks.set(sessionId, next);
  void next.then(() => {
    if (looks.get(sessionId) === next) looks.delete(sessionId);
  });
  return next;
}

async function lookWithRetry(sessionId: string): Promise<void> {
  if (!isLeader()) return;
  const clock = clockFor(sessionId);
  const version = clock.version;
  // A pause, a resume, a forget or a lost lease since the look began leaves what it read stale.
  const current = () => isLeader() && clocks.get(sessionId) === clock && clock.version === version;

  try {
    if (await judgeStream(sessionId, clock, current)) failedLooks.delete(sessionId);
  } catch (error) {
    automationsLogger.error('Play wake failed', { sessionId, error });
    // A look gone stale meanwhile has nothing to retry; whatever made it stale looks again or ended the stream.
    if (!current()) return;
    const failed = failedLooks.get(sessionId) ?? 0;
    failedLooks.set(sessionId, failed + 1);
    const retryAt = Date.now() + Math.min(WAKE_RETRY_MS * 2 ** failed, RETRY_CEILING_MS);
    const crossing = error instanceof FiringFailed ? error.nextCrossing : null;
    timers.arm(sessionId, crossing === null ? retryAt : Math.min(retryAt, crossing), null);
  }
}

/** False when the look went stale and stopped at one of its checks of `current`. */
async function judgeStream(
  sessionId: string,
  clock: StreamClock,
  current: () => boolean
): Promise<boolean> {
  const rules = await getActiveAutomations();
  const nodes = playedForNodes(rules);
  if (nodes.length === 0) {
    forget(sessionId);
    return true;
  }
  if (!current()) return false;

  // No id-only fallback: for an id that never committed it would read every compressed chunk.
  const [row] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), gte(sessions.startedAt, activeSessionFloor())))
    .limit(1);
  if (!current()) return false;
  if (!row && !clock.looked && !clock.missedRow) {
    // The insert can still be committing; an id that never commits is forgotten on the second try.
    clock.missedRow = true;
    timers.arm(sessionId, Date.now() + WAKE_RETRY_MS, null);
    return true;
  }
  if (!row || row.stoppedAt || UNCLOCKED_MEDIA.has(row.mediaType)) {
    forget(sessionId);
    return true;
  }

  const now = Date.now();
  if (!clock.looked) {
    clock.looked = true;
    if (clock.anchor === null && row.pausedDurationMs >= PLAY_RESET_PAUSE_MS) {
      clock.anchor = { at: now, pausedMs: row.pausedDurationMs };
    }
  } else if (
    clock.pausedAt === null &&
    row.pausedDurationMs - clock.seenPausedMs >= PLAY_RESET_PAUSE_MS
  ) {
    // A pause the service never saw start: count from here, and never as a watched reset.
    clock.anchor = { at: now, pausedMs: row.pausedDurationMs };
  }
  clock.seenPausedMs = row.pausedDurationMs;
  startCountAtResume(clock, viewerDevice(row), row.pausedDurationMs);
  if (row.state === 'paused') {
    clock.pausedAt ??= row.lastPausedAt?.getTime() ?? null;
    timers.cancel(sessionId);
    return true;
  }

  let run = [runStreamOf(row)];
  if (row.deviceId) {
    const streams = await loadRunStreams(
      { serverUserId: row.serverUserId, deviceId: row.deviceId },
      new Date(now)
    );
    if (hasNewerOpenStream(streams, row.id)) {
      timers.cancel(sessionId);
      return true;
    }
    run = runOf(streams, row.id) ?? run;
  }
  const lastFiredAt = await loadLastFirings(
    run.map((stream) => stream.id),
    [...new Set(nodes.map((node) => node.ruleId))]
  );
  if (!current()) return false;

  const verdicts = judgeNodes({
    nodes,
    counts: playCounts(run, now, clock.anchor),
    now,
    lastFiredAt,
    resetSeenAt: watchedResetFor(viewerDevice(row), now),
  });
  const crossings = verdicts.flatMap((verdict) => verdict.crossesAt ?? []);
  const nextCrossing = crossings.length > 0 ? Math.min(...crossings) : null;
  const due = verdicts.filter(
    (verdict) =>
      verdict.due &&
      clock.evaluated.get(firingKey(verdict.node.ruleId, verdict.node.nodeId)) !==
        verdict.countStart
  );
  if (due.length > 0) {
    let failure: Pick<SubscriberOutcome, 'error'> | undefined;
    try {
      const ctx = await loadEvaluationContext(row.serverId, row.serverUserId, rules);
      if (!ctx) {
        forget(sessionId);
        return true;
      }
      for (const verdict of due) {
        if (!current()) return false;
        const { violations, outcomes } = await dispatch(
          {
            type: 'session.played_for',
            at: new Date(now),
            server: ctx.server,
            serverUser: ctx.serverUser,
            session: toRuleSession(row),
            ruleId: verdict.node.ruleId,
            triggerNodeId: verdict.node.nodeId,
            playedMinutes: verdict.countMs / 60_000,
            countStartedAt: new Date(verdict.countStart),
          },
          ctx.inputs
        );
        const failed = outcomes.find((outcome) => !outcome.ok);
        // Left unevaluated so the retry fires it; a run that did commit is seen by the last-firings read.
        // The other due nodes still go out: one failing rule must not hold back another.
        if (failed) {
          failure ??= failed;
          continue;
        }
        // Recorded whether the rule matched or not: failed conditions are read again on the next stream, not this one.
        clock.evaluated.set(
          firingKey(verdict.node.ruleId, verdict.node.nodeId),
          verdict.countStart
        );
        if (violations.length > 0 && deps.pubSubService) {
          try {
            await broadcastViolations(violations, row, deps.pubSubService);
          } catch (error) {
            automationsLogger.error('Play wake broadcast failed', { sessionId, error });
            failure ??= { error };
          }
        }
      }
    } catch (error) {
      throw new FiringFailed(nextCrossing, error);
    }
    if (failure) throw new FiringFailed(nextCrossing, failure.error);
  }

  if (!current()) return false;
  if (nextCrossing === null) timers.cancel(sessionId);
  else timers.arm(sessionId, nextCrossing, null);
  return true;
}

/**
 * Runs on leader acquire, and again when the enabled played-for nodes on active rules change.
 * Every open stream gets a look, one after another, after this returns: a look can run a rule's
 * actions, and leader acquire holds the lease's renewal until this resolves.
 */
export async function rehydratePlayWakes(): Promise<void> {
  if (!isLeader()) return;
  if (playedForNodes(await getActiveAutomations()).length === 0) return;
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        isNull(sessions.stoppedAt),
        gte(sessions.startedAt, activeSessionFloor()),
        notInArray(sessions.mediaType, [...UNCLOCKED_MEDIA])
      )
    );
  void (async () => {
    for (const { id } of rows) await lookAtStream(id);
  })();
}

/** Only what moves a count or a threshold: which rules hold a played_for node, and its params. */
function playRulesFingerprint(rules: EngineAutomation[]): string {
  return playedForNodes(rules)
    .map(
      (node) => `${node.ruleId}:${node.nodeId}:${String(node.minutes)}:${String(node.pauseResets)}`
    )
    .sort()
    .join('|');
}

export function registerPlayWakeSubscriptions(): void {
  if (registered) return;
  registered = true;

  subscribe('session.started', 'play-wakes', async (event, inputs) => {
    // Dispatched inside the stream's insert transaction: a throw here would abort the insert.
    try {
      if (!inputs || UNCLOCKED_MEDIA.has(event.session.mediaType) || !isLeader()) return;
      if (playedForNodes(inputs.activeAutomations).length === 0) return;
      timers.arm(event.session.id, Date.now() + PLAY_FIRST_LOOK_MS, null);
    } catch (error) {
      automationsLogger.error('Play wake arm failed', { sessionId: event.session.id, error });
    }
  });
  subscribe('session.paused', 'play-wakes', async (event, inputs) => {
    if (!inputs || UNCLOCKED_MEDIA.has(event.session.mediaType) || !isLeader()) return;
    if (playedForNodes(inputs.activeAutomations).length === 0) return;
    timers.cancel(event.session.id);
    const clock = clockFor(event.session.id);
    // A look may not run before this pause is banked into the row, so a pending resume is settled
    // from the total as it stands now, which holds the long pause and not this one.
    startCountAtResume(clock, viewerDevice(event.session), event.pauseData.pausedDurationMs);
    clock.pausedAt = (event.pauseData.lastPausedAt ?? event.at).getTime();
    clock.version += 1;
  });
  subscribe('session.resumed', 'play-wakes', async (event) => {
    const clock = clocks.get(event.sessionId);
    // A stream never looked at and never seen to pause has no clock to resume.
    if (!clock) return;
    const at = event.at.getTime();
    if (clock.pausedAt !== null) {
      const pausedMs = at - clock.pausedAt;
      // The row banks the same length on this resume, so a later look does not take it as unseen.
      clock.seenPausedMs += pausedMs;
      if (pausedMs >= PLAY_RESET_PAUSE_MS) clock.resumedAt = at;
    }
    clock.pausedAt = null;
    clock.version += 1;
    // Not awaited: a due node runs its rule's actions, and the producer waits on this dispatch.
    void lookAtStream(event.sessionId);
  });
  subscribe('session.ended', 'play-wakes', async (event) => forget(event.sessionId));
  subscribe('session.media_changed', 'play-wakes', async (event) => forget(event.sessionId));

  onWakeRulesChange(playRulesFingerprint, rehydratePlayWakes, 'Play wake rehydrate failed');
}

export function resetPlayWakesForTests(): void {
  stopPlayWakes();
  looks.clear();
  registered = false;
}
