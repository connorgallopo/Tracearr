/**
 * Kill Queue Re-verification
 *
 * Re-checks a matched kill_stream condition against current state right
 * before the delayed termination fires. delay_seconds is the sustain window
 * between the original match and this check, so a session that stopped or a
 * condition that cleared in the meantime must abort rather than kill on
 * stale evidence. Builds its evaluation context through the same seams live
 * rule evaluation uses (excludeUncountableSessions, gracePeriodSessionIds,
 * evaluateRulesAsync) so re-verification and live evaluation can never
 * disagree about what counts as an active session.
 *
 * A kill job carries two session ids. The TRIGGER is the session whose match
 * produced the kill; its context (user, server, media, geo, identity,
 * recentSessions) is what the rule matched on, so re-verification rebuilds the
 * evaluation context from the trigger. The TARGET is the session actually
 * terminated - for target: 'triggering' the two are the same, but multi-target
 * (oldest/newest/all_*) and enforceAcrossServers kills point the target at a
 * different session, possibly on another server or account, whose own context
 * never matched the rule. Re-verifying against the target instead of the
 * trigger loses those kills and, for serverId/serverUserId-scoped
 * enforceAcrossServers rules, self-aborts every time on the scope check. The
 * target still owns the already-stopped short-circuit and the termination call.
 *
 * The cache is not a faithful stand-in for "current state" for the triggering
 * session specifically: createSessionWithRulesAtomic skips re-adding it to the
 * cache once a kill job is enqueued for it (wasTerminatedByRule), so at
 * delay_seconds 0 this can run before any poll tick rediscovers it. The context
 * and target sessions are appended back into the count context only when
 * genuinely uncached (absent from the RAW cache list), never when
 * excludeUncountableSessions dropped them for being grace-flagged, which would
 * count a stream the system already thinks stopped. A pending flag on either is
 * stale instead: both have a DB row, a pending session has none, and a delay 0
 * job runs before the confirming caller rewrites the entry it cached at first
 * sight. The flag is cleared before filtering.
 *
 * A multi-target match fans out one kill job per target, all sharing one
 * violation id. A sibling stopped BY THIS violation is ACTION REACH, not the
 * condition genuinely clearing, so it must not weaken the condition for its
 * still-pending siblings. Two effects are undone: (a) when the trigger itself
 * was the sibling stopped under this violation (its termination log carries the
 * violation id), it is treated as still-present and the context is rebuilt
 * as-at-trigger from its row rather than aborting; (b) every session terminated
 * under this violation is folded back into the count context so a threshold like
 * concurrent_streams does not drop below its limit as siblings die. A genuine
 * trigger loss (user stopped it, no rule termination log tying the stop to this
 * violation) still aborts.
 *
 * The automation's own conditions are not the whole match. The trigger that fired is a
 * test too (a pause held for 30 minutes), and a stop inside an `if` ran because of that
 * `if`'s conditions, so both are checked again. The job names neither; the run it
 * belongs to does, by trigger node and by the steps the actions left. Both are about the
 * triggering session, so they are skipped once a sibling job stopped it: that job passed
 * the same checks a moment earlier.
 */

import { eq } from 'drizzle-orm';
import {
  TIME_MS,
  assertNever,
  type EngineAutomation,
  type GroupEvidence,
  type Session,
  type TriggerNode,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { automationRuns, automations } from '../../db/schema.js';
import { readSessionRow } from '../../db/sessions/row.js';
import { getCacheService } from '../cache.js';
import {
  batchGetIdentityServerUserIds,
  batchGetRecentUserSessions,
  maxWindowHoursFromAutomations,
  getSessionsTerminatedByViolation,
  mapAutomationRow,
  widenRecentSessionsForMergedIdentities,
} from '../../jobs/poller/database.js';
import { excludeUncountableSessions, withoutReplacedPlays } from '../../jobs/poller/utils.js';
import { gracePeriodSessionIds } from '../../jobs/poller/processor.js';
import { buildRuleContextSessions } from './events/contextAssembly.js';
import { terminateSession } from '../termination.js';
import { stopRefusal } from '../mediaServer/byServerType.js';
import { automationsLogger } from '../../utils/logger.js';
import { isLocalSession } from '../../db/sessions/rules.js';
import { evaluateAllGroupsAsync, evaluateRulesAsync } from './engine.js';
import { pauseMinutes } from './wakes/crossings.js';
import { PLAY_RESET_PAUSE_MS } from './wakes/playClock.js';
import type { EvaluationContext } from './types.js';

export type ReverifyOutcome =
  | 'killed'
  | 'skipped_already_stopped'
  | 'skipped_rule_gone'
  | 'skipped_condition_cleared'
  /** What the decision needs is still being written; ask again after `retryInMs` */
  | 'not_yet'
  | 'failed'
  /** The server's key may not stop streams: recorded once with the reason, never retried */
  | 'refused';

export interface ReverifyKillConditionParams {
  /** Session whose match produced this kill. The evaluation context (session,
   *  serverUser, server, identity, recentSessions) is rebuilt from THIS row so
   *  the re-check reproduces the match live evaluation made. */
  triggeringSessionId: string;
  /** Session actually terminated. Equals triggeringSessionId for
   *  target: 'triggering'; differs for oldest/newest/all_* and
   *  enforceAcrossServers kills. */
  targetSessionId: string;
  serverId: string;
  ruleId: string;
  /** Violation the kill_stream match created; carried through to the
   *  termination log so rule kills are attributed to their violation. */
  violationId?: string | null;
  /** Message to display to the user before termination (Plex only). */
  message?: string;
  /** True when a prior attempt of this same BullMQ job already ran (and
   *  failed after termination, e.g. storeActionResults threw). Narrows the
   *  already-stopped idempotency check below to retries only. */
  isRetry?: boolean;
  /** Starts captured at match time; absent on jobs queued before they were carried. */
  targetStartedAt?: string;
  triggeringStartedAt?: string;
  /** Set shortly after Tracearr started: a stream last seen before this cannot be judged yet. */
  seenSince?: Date;
  /** Whether time passed between the match and this check: a delay, a retry or a hand-back. */
  waited?: boolean;
  /** Whether the job of this same match that stops the triggering session has yet to finish. */
  triggerStopPending?: () => Promise<boolean>;
  /** Whether another job of this same match is past its own check and stopping its stream now. */
  siblingStopUnderWay?: () => Promise<boolean>;
  /** Called once this job is past its check, before the server is asked to stop the stream. */
  onStopping?: () => Promise<void>;
}

export interface ReverifyKillConditionResult {
  outcome: ReverifyOutcome;
  error?: string;
  /** More specific reason than the coarse outcome enum, persisted as the
   *  action's skipReason when present. Used when a skipped_condition_cleared
   *  outcome would otherwise misread the truth - e.g. a cross-server kill that
   *  cannot be re-evaluated after the trigger is genuinely gone, which is "not
   *  evaluable", not "condition cleared". */
  skipReason?: string;
  /** With not_yet: how long to wait before the next check. */
  retryInMs?: number;
  /** Something the owner should read on the run itself. */
  runNote?: string;
}

/** How soon to look again when the server has yet to be read, and when a write is moments away. */
const UNSEEN_RECHECK_MS = 5 * TIME_MS.SECOND;
const PENDING_RECHECK_MS = TIME_MS.SECOND;
/** Longer than one stop request can take; past it, a closed trigger was not closed by its own stop. */
const TRIGGER_STOP_GRACE_MS = 30 * TIME_MS.SECOND;
/** How long after the match its other actions may still be running, the run's steps unwritten. */
const RUN_STEPS_GRACE_MS = TIME_MS.MINUTE;
/** A stop without a wait normally runs within moments of being queued. */
const JUST_QUEUED_MS = 10 * TIME_MS.SECOND;
const UNVERIFIABLE_NOTE =
  'Not stopped: the run does not say which branch asked for it, so its condition could not be checked again';

/** A session with its server and account, in the shape the engine evaluates */
async function readContextSession(id: string, startedAt: string | undefined) {
  const found = await readSessionRow(id, startedAt, (where) =>
    db.query.sessions.findFirst({ where, with: { server: true, serverUser: true } })
  );
  return found && { ...found, isLocal: isLocalSession(found) };
}

async function stoppedByMatch(
  sessionId: string,
  violationId: string | null | undefined
): Promise<boolean> {
  if (!violationId) return false;
  return (await getSessionsTerminatedByViolation(violationId)).some(({ id }) => id === sessionId);
}

type TriggeringSession = Pick<
  Session,
  'state' | 'lastPausedAt' | 'pausedDurationMs' | 'videoDecision' | 'audioDecision'
>;

/** Whether the stream still does what this trigger fired on. `edgeKey` is the one its run recorded. */
function triggerHolds(
  node: TriggerNode,
  session: TriggeringSession,
  edgeKey: string | null
): boolean {
  const pause =
    session.state === 'paused' && session.lastPausedAt
      ? {
          lastPausedAt: new Date(session.lastPausedAt).getTime(),
          pausedDurationMs: session.pausedDurationMs,
          now: Date.now(),
        }
      : null;
  switch (node.type) {
    case 'session.paused':
      return pause !== null;
    case 'session.held_for':
      return pause !== null && pauseMinutes(node.params.measure, pause) >= node.params.minutes;
    case 'session.played_for':
      // Only a pause long enough to start the count over undoes the time already played.
      return (
        !node.params.pauseResets ||
        pause === null ||
        pause.now - pause.lastPausedAt < PLAY_RESET_PAUSE_MS
      );
    case 'session.transcode_changed': {
      // The edge is the pair of decisions the stream changed to, joined by a slash.
      const changedToTranscode = edgeKey === null || edgeKey.split('/').includes('transcode');
      const transcoding =
        session.videoDecision === 'transcode' || session.audioDecision === 'transcode';
      return transcoding === changedToTranscode;
    }
    default:
      return true;
  }
}

type MatchedRun = Pick<typeof automationRuns.$inferSelect, 'data' | 'steps' | 'finishedAt'>;

async function readMatchedRun(runId: string | null | undefined): Promise<MatchedRun | undefined> {
  if (!runId) return undefined;
  const [run] = await db
    .select({
      data: automationRuns.data,
      steps: automationRuns.steps,
      finishedAt: automationRuns.finishedAt,
    })
    .from(automationRuns)
    .where(eq(automationRuns.id, runId))
    .limit(1);
  return run;
}

/**
 * Checks the trigger node the run names. Without one (no run, or a node edited away since),
 * any enabled trigger that holds now will do: the automation as it stands would still match.
 */
function matchedTriggerHolds(
  rule: EngineAutomation,
  run: MatchedRun | undefined,
  session: TriggeringSession
): boolean {
  const enabled = rule.triggers.filter((node) => node.enabled);
  // Another job of the same match can have released the run already.
  const firedId = run?.data.releasedTriggerId ?? run?.data.triggerId;
  const fired = enabled.find((node) => node.id === firedId);
  if (!fired) return enabled.some((node) => triggerHolds(node, session, null));
  const edgeKey = run?.data.edgeKey;
  return triggerHolds(fired, session, typeof edgeKey === 'string' ? edgeKey : null);
}

/** What the executor leaves on the run for each action it took. */
interface ActionStep {
  action?: string;
  path?: string;
  skipReason?: string;
  evidence?: GroupEvidence[];
  /** Set by noteRunFailure: the steps that are missing will not come. */
  failure?: string;
}

/** `unknown`: the run lists no actions, and the automation has stops that say yes and stops that say no. */
type StopVerdict = 'taken' | 'cleared' | 'pending' | 'unknown';

/**
 * Whether the automation, run now, would still take a stop like the one that queued this job:
 * one with the same target, at the top level or in the branch its `if` picks today.
 */
async function stopStillTaken(
  context: EvaluationContext,
  run: MatchedRun | undefined,
  targetsTrigger: boolean,
  waited: boolean
): Promise<StopVerdict> {
  const steps = (run?.steps ?? []) as ActionStep[];
  const queuedStops = steps.filter(
    (step) => step.action === 'kill_stream' && step.skipReason === 'queued'
  );
  // The steps are written once every action has run. A stop without a wait can get here before
  // that, straight after its `if` was evaluated and with the other actions still taking effect.
  const unlisted = run !== undefined && queuedStops.length === 0;
  const runAge = Date.now() - (run?.finishedAt?.getTime() ?? 0);
  if (unlisted && !waited && runAge < JUST_QUEUED_MS) return 'taken';

  // The automation can lower the score itself beside the stop, so an `if` reads the one it matched on.
  const matchedTrust = steps
    .flatMap((step) => step.evidence ?? [])
    .flatMap((group) => group.conditions)
    .find((condition) => condition.field === 'trust_score')?.actual;
  const matchContext =
    context.serverUser && typeof matchedTrust === 'number'
      ? { ...context, serverUser: { ...context.serverUser, trustScore: matchedTrust } }
      : context;

  const stops: { path?: string; target: string; taken: boolean }[] = [];
  for (const [position, action] of context.rule.actions.actions.entries()) {
    if (action.enabled === false) continue;
    if (action.type === 'kill_stream') {
      stops.push({ target: action.target ?? 'triggering', taken: true });
    }
    if (action.type !== 'if') continue;
    const { matchedGroups } = await evaluateAllGroupsAsync(matchContext, action.conditions);
    const picked = matchedGroups === null ? 'else' : 'then';
    for (const branch of ['then', 'else'] as const) {
      for (const [index, leaf] of action[branch].entries()) {
        if (leaf.type !== 'kill_stream' || leaf.enabled === false) continue;
        stops.push({
          path: `${action.id ?? `if@${position}`}.${branch}.${index}`,
          target: leaf.target ?? 'triggering',
          taken: branch === picked,
        });
      }
    }
  }

  const reaching = stops.filter((stop) => targetsTrigger || stop.target !== 'triggering');
  if (unlisted) {
    // A stop outside every `if` was asked for whatever the others say.
    const certain = reaching.some((stop) => stop.path === undefined);
    if (certain || (reaching.length > 0 && reaching.every((stop) => stop.taken))) return 'taken';
    // A "no" can come from what the automation itself just changed, which only the steps can tell.
    const stepsMayCome = runAge < RUN_STEPS_GRACE_MS && !steps.some((step) => step.failure);
    if (stepsMayCome) return 'pending';
    return reaching.some((stop) => stop.taken) ? 'unknown' : 'cleared';
  }
  const queuedPaths = queuedStops.map((step) => step.path);
  const queuedTargets = reaching
    .filter((stop) => queuedPaths.includes(stop.path))
    .map((stop) => stop.target);
  // No queued stop is known when the run is gone or the automation was edited since.
  return reaching.some(
    (stop) => stop.taken && (queuedTargets.length === 0 || queuedTargets.includes(stop.target))
  )
    ? 'taken'
    : 'cleared';
}

/**
 * Re-verify a kill_stream match at fire time and terminate if it still holds.
 * Ownership of the actual termination call lives here rather than in the
 * queue worker, so a "matched" result and a "killed" outcome can never drift
 * apart.
 */
export async function reverifyKillCondition(
  params: ReverifyKillConditionParams
): Promise<ReverifyKillConditionResult> {
  const {
    triggeringSessionId,
    targetSessionId,
    serverId,
    ruleId,
    violationId,
    message,
    isRetry,
    targetStartedAt,
    triggeringStartedAt,
    seenSince,
    waited = false,
    triggerStopPending,
    siblingStopUnderWay,
    onStopping,
  } = params;

  // The TARGET decides the already-stopped short-circuit and is the session we
  // actually terminate.
  const targetRow = await readContextSession(targetSessionId, targetStartedAt);
  if (!targetRow) {
    return { outcome: 'skipped_already_stopped' };
  }

  if (targetRow.server.historicalAt) {
    return { outcome: 'skipped_condition_cleared', skipReason: 'server_historical' };
  }

  if (targetRow.stoppedAt) {
    // A retry only happens after a prior attempt of this exact job got past
    // termination and then threw (e.g. storeActionResults failing) - forceStopped
    // is already on the row we just fetched, so this costs no extra query and
    // avoids relabeling that earlier success as skipped_already_stopped. It
    // can't tell this job's kill apart from an unrelated forced stop (admin,
    // stale sweep) landing in the same narrow retry window; that tradeoff is
    // accepted given how rarely the two coincide within a few seconds. The log
    // covers a row the server closed first and whose flag could not be written.
    if (isRetry && (targetRow.forceStopped || (await stoppedByMatch(targetRow.id, violationId)))) {
      return { outcome: 'killed' };
    }
    return { outcome: 'skipped_already_stopped' };
  }

  const [ruleRow] = await db.select().from(automations).where(eq(automations.id, ruleId)).limit(1);
  if (!ruleRow || !ruleRow.isActive || !ruleRow.conditions) {
    return { outcome: 'skipped_rule_gone' };
  }

  // No version id: re-verification decides a kill against the live definition and records no run.
  const rule = mapAutomationRow(ruleRow, null);

  // Asked before the rows are read: a stop that finishes in between has then written what they
  // are read for, and one that is still under way is waited for below.
  const triggerStopWasPending =
    triggeringSessionId !== targetSessionId && ((await triggerStopPending?.()) ?? false);

  // Sessions this same violation already terminated (see module header), to tell a
  // self-inflicted trigger stop apart from a genuine one.
  const terminatedBeforeTrigger = violationId
    ? await getSessionsTerminatedByViolation(violationId)
    : [];
  const violationTerminatedIds = new Set(terminatedBeforeTrigger.map((s) => s.id));

  // Evaluate against the TRIGGER's context, not the target's. The rule matched
  // because of the triggering session (its user, server, media, geo, ...); a
  // multi-target or enforceAcrossServers kill can point at a sibling session on
  // another server/account whose own context never matched the rule (and whose
  // server fails the rule's serverId scope), so re-verifying against the target
  // would lose legitimate kills and, for scoped enforceAcrossServers rules,
  // self-abort every time.
  let contextSession = targetRow;
  if (triggeringSessionId !== targetSessionId) {
    const triggerRow = await readContextSession(triggeringSessionId, triggeringStartedAt);

    if (triggerRow && !triggerRow.stoppedAt) {
      contextSession = triggerRow;
    } else if (triggerRow && violationTerminatedIds.has(triggerRow.id)) {
      // The trigger IS stopped, but a sibling job of THIS same match killed it -
      // its termination log carries this violation id.
      // That stop is action reach, not the condition clearing, so evaluate
      // as-at-trigger from its row (still coherent: id, user, server, geo, media
      // are all on the row) rather than aborting as if the user walked away.
      contextSession = triggerRow;
    } else if (
      triggerRow?.stoppedAt &&
      triggerStopWasPending &&
      Date.now() - triggerRow.stoppedAt.getTime() < TRIGGER_STOP_GRACE_MS
    ) {
      // The server's own event closed the trigger while the sibling job that stops it was still
      // waiting for the answer, so the log that says so is not written yet.
      return { outcome: 'not_yet', retryInMs: PENDING_RECHECK_MS };
    } else if (rule.enforceAcrossServers) {
      // The trigger genuinely ended during the delay window (no rule kill under
      // this violation stopped it), so the as-at-trigger context is gone. For an
      // identity-wide rule the target's own context is still coherent (detection
      // aggregates across the whole identity regardless of which session is
      // "session"), so fall back to it - UNLESS the rule is scoped to a specific
      // server/account the target does not satisfy. Then the engine scope check
      // would drop it and report skipped_condition_cleared, which reads as "the
      // condition cleared" when the truth is "cannot re-evaluate cross-server
      // after the trigger is gone". Say that plainly instead.
      const targetOutOfScope =
        (rule.serverId != null && rule.serverId !== targetRow.serverId) ||
        (rule.serverUserId != null && rule.serverUserId !== targetRow.serverUserId);
      if (targetOutOfScope) {
        automationsLogger.info(
          'Kill queue: trigger gone, target out of rule scope, cannot re-verify',
          {
            triggeringSessionId,
            targetSessionId,
            ruleId,
          }
        );
        return {
          outcome: 'skipped_condition_cleared',
          skipReason: 'trigger_gone_cross_server_unverifiable',
        };
      }
      contextSession = targetRow;
    } else {
      // Non-identity rule with the trigger gone: the condition can no longer be
      // evaluated as-at-trigger and the target's context never matched on its
      // own, so abort instead of killing on a context that was never checked.
      automationsLogger.info('Kill queue: trigger session gone, aborting kill', {
        triggeringSessionId,
        targetSessionId,
        ruleId,
      });
      return { outcome: 'skipped_condition_cleared' };
    }
  }

  // The viewer may have resumed or left while Tracearr was down, which no row says before the
  // server is read again.
  if (
    seenSince &&
    [targetRow, contextSession].some((row) => !row.stoppedAt && row.lastSeenAt < seenSince)
  ) {
    return { outcome: 'not_yet', retryInMs: UNSEEN_RECHECK_MS };
  }

  const run = await readMatchedRun(violationId);
  if (!contextSession.stoppedAt && !matchedTriggerHolds(rule, run, contextSession)) {
    automationsLogger.info('Kill queue: trigger no longer holds, aborting kill', {
      triggeringSessionId,
      targetSessionId,
      ruleId,
    });
    return { outcome: 'skipped_condition_cleared' };
  }

  const cacheService = getCacheService();
  const persistedIds = new Set([contextSession.id, targetRow.id]);
  const cachedSessions = (cacheService ? await cacheService.getAllActiveSessions() : []).map((s) =>
    s.pending && persistedIds.has(s.id) ? { ...s, pending: false } : s
  );
  const countableCachedSessions = excludeUncountableSessions(
    cachedSessions,
    gracePeriodSessionIds(),
    contextSession.id
  );
  // A stream a sibling job stops leaves the cache before the log names it. So once the cache is
  // read, ask for stops still under way and only then read the log: a stop that finished in
  // between is in the log, and one that did not is waited for below.
  const siblingStopWasUnderWay = (await siblingStopUnderWay?.()) ?? false;
  const violationTerminatedSessions = violationId
    ? await getSessionsTerminatedByViolation(violationId)
    : [];

  // contextSession is missing from countableCachedSessions exactly when this
  // kill was enqueued for the triggering session (see module header) - append
  // it back so conditions like concurrent_streams count it instead of
  // undercounting by one and self-aborting. Append ONLY when it is genuinely
  // uncached (absent from the RAW cache list). If it sits in the raw cache but
  // excludeUncountableSessions dropped it (grace-flagged), trust the filter
  // and leave it out.
  const rawCacheIds = new Set(cachedSessions.map((s) => s.id));
  let activeSessions = buildRuleContextSessions(countableCachedSessions, contextSession, null);
  if (rawCacheIds.has(contextSession.id)) {
    // Raw-cached: trust excludeUncountableSessions rather than the unconditional
    // append above. If the filter dropped it (grace), it stays out.
    activeSessions = countableCachedSessions;
  }
  // The target, if it is a different still-playing session that is genuinely
  // uncached, is counted too. Same grace guard: a raw-cached target the filter
  // dropped must stay dropped.
  if (
    targetRow.id !== contextSession.id &&
    !rawCacheIds.has(targetRow.id) &&
    !activeSessions.some((s) => s.id === targetRow.id)
  ) {
    activeSessions = [...activeSessions, targetRow];
  }
  // Fold back the siblings this same violation already terminated: they left the
  // cache as each sibling job killed its target, but a session stopped BY THIS
  // violation is action reach, not the condition clearing, so it must keep
  // counting for the still-pending siblings (see module header). Without this a
  // threshold like concurrent_streams >= 3 drops below its limit as siblings die
  // and the later jobs self-abort, killing only some of the matched sessions.
  for (const terminated of violationTerminatedSessions) {
    if (!activeSessions.some((s) => s.id === terminated.id)) {
      activeSessions = [...activeSessions, terminated];
    }
  }
  activeSessions = withoutReplacedPlays(activeSessions, contextSession.id);

  // Identity aggregation runs unconditionally here, mirroring the live poller
  // (processor.ts) - detection-side identity counting is NOT gated by
  // enforceAcrossServers, that flag only controls whether a MATCHED rule's
  // actions reach sessions beyond the triggering one. Gating this lookup on
  // the flag would let a kill matched under live evaluation's identity-wide
  // count re-verify with single-account context and wrongly self-abort as
  // skipped_condition_cleared. Always re-derived here from the DB rather than
  // trusting the identityServerUserIds snapshot the enqueue payload carries
  // from match time: identity membership (server merges/unmerges) can change
  // during the delay window between match and this re-check.
  const identityMap = await batchGetIdentityServerUserIds([contextSession.serverUser.userId]);
  const identityServerUserIds = identityMap.get(contextSession.serverUser.userId);

  const recentSessionsUserIds =
    identityServerUserIds && identityServerUserIds.length > 1
      ? identityServerUserIds
      : [contextSession.serverUserId];
  // The kill worker runs on every instance while the rules cache (and the
  // window default it feeds) only refreshes where rules evaluate, so the
  // window must be derived from THIS rule (its `if` nodes included), never from
  // the module default.
  const branchRules = rule.actions.actions.flatMap((action) =>
    action.type === 'if' ? [{ ...rule, conditions: action.conditions }] : []
  );
  const ruleWindowHours = maxWindowHoursFromAutomations([rule, ...branchRules]);
  const recentSessionsMap = await batchGetRecentUserSessions(
    recentSessionsUserIds,
    ruleWindowHours
  );

  // Widen recentSessions across the identity's server_user ids so windowed
  // evaluators (unique_ips_in_window, travel_speed_kmh, ...) see the same
  // cross-server history live evaluation matched on, not just this session's
  // own account - otherwise a cross-server match can silently fail to
  // reproduce here and abort as skipped_condition_cleared.
  if (identityServerUserIds && identityServerUserIds.length > 1) {
    await widenRecentSessionsForMergedIdentities(
      recentSessionsMap,
      new Map([[contextSession.serverUser.userId, identityServerUserIds]]),
      ruleWindowHours
    );
  }

  // The context session's own row is present in recentSessions by re-verify
  // time (it has been persisted). The evaluators exclude the current session by
  // object reference, not id, and contextSession is a different object than its
  // recent-sessions row, so drop it by id here - otherwise travel_speed_kmh and
  // friends compare the session against itself (0 km, speed 0) and clear.
  const recentSessions = (recentSessionsMap.get(contextSession.serverUserId) ?? []).filter(
    (s) => s.id !== contextSession.id
  );

  const baseContext: Omit<EvaluationContext, 'rule'> = {
    session: contextSession,
    serverUser: contextSession.serverUser,
    server: contextSession.server,
    media: null,
    subjectKey: contextSession.id,
    activeSessions,
    recentSessions,
    identityServerUserIds,
  };

  const results = await evaluateRulesAsync(baseContext, [rule]);
  const matched = results.some((r) => r.ruleId === rule.id && r.matched);

  let verdict: StopVerdict = 'cleared';
  if (matched) {
    verdict = contextSession.stoppedAt
      ? 'taken'
      : await stopStillTaken(
          { ...baseContext, rule },
          run,
          targetSessionId === triggeringSessionId,
          waited
        );
  }
  // The count can be one short only because a sibling's stream is gone and not yet logged.
  if (verdict !== 'taken' && siblingStopWasUnderWay) verdict = 'pending';
  switch (verdict) {
    case 'taken':
      break;
    case 'cleared':
      return { outcome: 'skipped_condition_cleared' };
    case 'pending':
      return { outcome: 'not_yet', retryInMs: PENDING_RECHECK_MS };
    case 'unknown':
      automationsLogger.warn('Kill queue: the run lists no actions, cannot re-check its branch', {
        targetSessionId,
        ruleId,
        violationId,
      });
      return {
        outcome: 'skipped_condition_cleared',
        skipReason: 'branch_unverifiable',
        runNote: UNVERIFIABLE_NOTE,
      };
    default:
      return assertNever(verdict);
  }

  // A refusal does not change between attempts. The termination service writes its one failed
  // log row without asking the server, and the outcome keeps the queue from retrying.
  const refusal = stopRefusal(targetRow);
  if (refusal) {
    await terminateSession({
      sessionId: targetSessionId,
      sessionStartedAt: targetRow.startedAt,
      trigger: 'rule',
      ruleId,
      violationId: violationId ?? undefined,
      reason: message,
    });
    return { outcome: 'refused', error: refusal };
  }

  await onStopping?.();
  try {
    const result = await terminateSession({
      sessionId: targetSessionId,
      sessionStartedAt: targetRow.startedAt,
      trigger: 'rule',
      ruleId,
      violationId: violationId ?? undefined,
      reason: message,
    });

    if (!result.success) {
      return { outcome: 'failed', error: result.error ?? 'Termination failed' };
    }

    automationsLogger.info('Kill queue: terminated session after re-verification', {
      triggeringSessionId,
      targetSessionId,
      serverId,
      ruleId,
    });

    return { outcome: 'killed' };
  } catch (err) {
    return {
      outcome: 'failed',
      error: err instanceof Error ? err.message : 'Unknown termination error',
    };
  }
}
