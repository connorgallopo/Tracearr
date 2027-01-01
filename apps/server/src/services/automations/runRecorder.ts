import { and, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  REDIS_KEYS,
  WS_EVENTS,
  type GroupEvidence,
  type RunFinishedEvent,
  type NearMissEntry,
  type EngineAutomation,
  type Session,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { automationRuns } from '../../db/schema.js';
import { getRedis } from '../../lib/redisShared.js';
import { getPubSubService, type PubSubService } from '../cache.js';
import { stoppedSummary } from './engine.js';
import { armCooldown, isCoolingDown } from './v2Integration.js';
import { firingKey } from './wakes/playClock.js';
import { recomputeIdentityAggregatesForServerUser } from '../userService.js';
import type { DbTx, TriggerType } from './events/types.js';
import type { EvaluationResult } from './types.js';
import type { ActionResult } from './executors/index.js';

export type AutomationRunRow = typeof automationRuns.$inferSelect;

export type RunScope =
  /** fresh: the session id was created in this transaction; nothing can contend it, so no lock and no gate. */
  | { kind: 'session'; sessionId: string; fresh?: boolean }
  | { kind: 'account'; serverUserId: string }
  /** The library item copy the diff ran against, unique per (server, rating key). */
  | { kind: 'media'; libraryItemId: string }
  | { kind: 'server'; serverId: string }
  | { kind: 'install' };

export interface RunTrigger {
  type: TriggerType;
  /** The stored trigger node that matched, when the automation has one. */
  nodeId: string | null;
  /** What makes this firing distinct from the last; null when the subject alone is the edge. */
  edgeKey: string | null;
  /** The event's own timestamp, so the run's duration covers the evaluation. */
  at: Date;
  /** When the pause a held_for firing is about began; a node fires once in it, released or not. */
  pausedAt?: Date | null;
}

export interface RecordRunArgs {
  automation: EngineAutomation;
  result: EvaluationResult;
  /** null for server and install runs, which are about no account. */
  serverUserId: string | null;
  /** null for install runs, the only ones no server is behind. */
  serverId: string | null;
  scope: RunScope;
  session: Session | null;
  trigger: RunTrigger;
  /** Per-trigger marker kept for anything downstream that reads run data. */
  marker?: Record<string, true>;
  tx?: DbTx;
  /**
   * Collects the violation recount, the cooldown arm and the run:finished publish so
   * they land after the caller commits. Without it, a rolled-back tx leaves them behind.
   */
  defer?: (effect: () => Promise<void>) => void;
}

/** The ring entry as the pipeline hands it over; the writer stamps `at`. */
export type NearMiss = Omit<NearMissEntry, 'at'>;

/** How many near misses the ring keeps, and how many the evaluations route reads back. */
export const EVAL_RING_SIZE = 50;
const EVAL_RING_TTL_SECONDS = 30 * 24 * 60 * 60;

export const subjectKeyOf = (scope: RunScope): string => {
  switch (scope.kind) {
    case 'session':
      return scope.sessionId;
    case 'account':
      return scope.serverUserId;
    case 'media':
      return `media:${scope.libraryItemId}`;
    case 'server':
      return `server:${scope.serverId}`;
    case 'install':
      return 'install';
  }
};

function relatedSessionIdsOf(result: EvaluationResult): string[] {
  const ids = new Set<string>();
  for (const group of result.evidence ?? []) {
    for (const cond of group.conditions) {
      for (const id of cond.relatedSessionIds ?? []) ids.add(id);
    }
  }
  return Array.from(ids);
}

/** The failing values, without the evidence bulk: a stopped row is a diagnostic, not history. */
function stoppedDetail(stoppedBy: GroupEvidence): Record<string, unknown> {
  return {
    groupIndex: stoppedBy.groupIndex,
    conditions: stoppedBy.conditions.map((cond) => ({
      field: cond.field,
      operator: cond.operator,
      threshold: cond.threshold,
      actual: cond.actual,
    })),
  };
}

function triggerStep(args: RecordRunArgs): Record<string, unknown> {
  const { trigger, scope, serverId, serverUserId, result } = args;
  return {
    trigger: { id: trigger.nodeId, type: trigger.type, edgeKey: trigger.edgeKey },
    sessionId: scope.kind === 'session' ? scope.sessionId : null,
    serverId,
    serverUserId,
    ...(result.stoppedBy ? { stoppedBy: stoppedDetail(result.stoppedBy) } : {}),
  };
}

export function buildRunValues(args: RecordRunArgs): typeof automationRuns.$inferInsert {
  const { automation, result, serverUserId, serverId, scope, session, trigger, marker } = args;
  const now = new Date();
  return {
    automationId: automation.id,
    serverUserId,
    sessionId: scope.kind === 'session' ? scope.sessionId : null,
    // new Date: a session rehydrated from the active cache carries its start as a string
    sessionStartedAt:
      scope.kind === 'session' && session?.startedAt ? new Date(session.startedAt) : null,
    subjectKey: subjectKeyOf(scope),
    definitionVersionId: automation.currentVersionId,
    kind: automation.kind,
    serverId,
    outcome: result.matched ? 'completed' : 'stopped_by_condition',
    humanSummary: result.matched ? null : stoppedSummary(result.stoppedBy),
    startedAt: trigger.at,
    finishedAt: now,
    // Severity is a violation triage field; notification runs have none to triage.
    severity: automation.kind === 'notification' ? null : (automation.severity ?? 'warning'),
    steps: [triggerStep(args)],
    data: {
      evidence: result.evidence,
      relatedSessionIds: relatedSessionIdsOf(result),
      ruleName: automation.name,
      matchedGroups: result.matchedGroups,
      // The notification gate reads these back: the table has no edge columns and
      // notification volume does not justify one yet.
      triggerId: trigger.nodeId,
      edgeKey: trigger.edgeKey,
      ...(session
        ? {
            sessionKey: session.sessionKey,
            mediaTitle: session.mediaTitle,
            ipAddress: session.ipAddress,
          }
        : {}),
      ...marker,
    },
  };
}

const RELEASED_NODE_ID = sql<string | null>`${automationRuns.data}->>'releasedTriggerId'`;

/**
 * Only completed runs gate; stopped and error rows never block a later match.
 * Each branch reads its own kind, so flipping an automation's kind re-arms it
 * instead of inheriting the other kind's history.
 */
/** The longest download window the automation's conditions use, 24 h when none sets one. */
function burstWindowMs(automation: EngineAutomation): number {
  const hours = automation.conditions.groups
    .flatMap((group) => group.conditions)
    .map((condition) => condition.params?.window_hours ?? 24);
  return Math.max(24, ...hours) * 60 * 60 * 1000;
}

function gateFor(args: RecordRunArgs): SQL | undefined {
  const { automation, scope, trigger } = args;
  const completed = eq(automationRuns.outcome, 'completed');

  if (automation.kind === 'notification') {
    const sameEdge = [
      sql`${automationRuns.data}->>'triggerId' IS NOT DISTINCT FROM ${trigger.nodeId}`,
      sql`${automationRuns.data}->>'edgeKey' IS NOT DISTINCT FROM ${trigger.edgeKey}`,
    ];
    return and(
      eq(automationRuns.automationId, automation.id),
      eq(automationRuns.subjectKey, subjectKeyOf(scope)),
      eq(automationRuns.kind, 'notification'),
      completed,
      // One statement for both: releaseRun takes no lock, and two reads could each miss the run.
      ...(trigger.pausedAt
        ? [
            or(
              and(...sameEdge),
              and(
                eq(RELEASED_NODE_ID, trigger.nodeId),
                gte(automationRuns.startedAt, trigger.pausedAt)
              )
            ),
          ]
        : sameEdge)
    );
  }

  if (scope.kind === 'media' || scope.kind === 'server' || scope.kind === 'install') {
    // Validation keeps policy automations on session and account triggers, so a
    // policy run here has no subject the violation gate could key on.
    throw new Error(`policy automation ${automation.id} cannot run on a ${scope.kind} subject`);
  }

  if (scope.kind === 'session') {
    // Acknowledged-and-not-dismissed re-arms; open or dismissed blocks. The index alone
    // cannot express the re-arm case, which is why the pre-check exists at all.
    return and(
      eq(automationRuns.automationId, automation.id),
      eq(automationRuns.sessionId, scope.sessionId),
      eq(automationRuns.kind, 'policy'),
      or(isNull(automationRuns.acknowledgedAt), isNotNull(automationRuns.dismissedAt)),
      completed
    );
  }
  // Inactivity is a standing state, so any completed row for the pair blocks it forever;
  // re-arming would re-record it every hour after an acknowledge. A download burst is an
  // event and re-arms the way a session does, except that an account's subject never
  // changes, so a dismissal only covers the burst it was about: runs older than the
  // window no longer block.
  return and(
    eq(automationRuns.automationId, automation.id),
    eq(automationRuns.serverUserId, scope.serverUserId),
    eq(automationRuns.kind, 'policy'),
    trigger.type === 'account.media_downloaded'
      ? and(
          or(isNull(automationRuns.acknowledgedAt), isNotNull(automationRuns.dismissedAt)),
          gte(automationRuns.createdAt, new Date(Date.now() - burstWindowMs(automation)))
        )
      : undefined,
    completed
  );
}

/**
 * A stop that was skipped because its reason had passed handled nothing, so its run gives up the
 * trigger node it fired for, and the automation can fire for that node again: the edge gate and
 * the played-for clock both look for the node. It stays in `releasedTriggerId` and in the run's
 * trigger step. Policy runs keep theirs: an open violation holds those. So does a transcode change:
 * a stream can flap between two decisions, and each turn would repeat the other actions as well.
 */
export async function releaseRun(runId: string): Promise<void> {
  await db
    .update(automationRuns)
    .set({
      data: sql`${automationRuns.data} || jsonb_build_object('triggerId', null, 'releasedTriggerId', ${automationRuns.data}->'triggerId')`,
    })
    .where(
      and(
        eq(automationRuns.id, runId),
        eq(automationRuns.kind, 'notification'),
        sql`${automationRuns.steps}->0->'trigger'->>'type' IN ('session.held_for', 'session.paused', 'session.played_for')`,
        sql`${automationRuns.data}->'releasedTriggerId' IS NULL`
      )
    );
}

/**
 * The trigger nodes of these automations that a released run about the subject fired for, as
 * firingKey names them. `since` keeps the runs fired at or after it.
 */
export async function releasedNodes(
  automationIds: string[],
  subjectKey: string,
  since?: Date
): Promise<Set<string>> {
  if (automationIds.length === 0) return new Set();
  const rows = await db
    .select({ automationId: automationRuns.automationId, nodeId: RELEASED_NODE_ID })
    .from(automationRuns)
    .where(
      and(
        inArray(automationRuns.automationId, automationIds),
        eq(automationRuns.subjectKey, subjectKey),
        eq(automationRuns.kind, 'notification'),
        eq(automationRuns.outcome, 'completed'),
        isNotNull(RELEASED_NODE_ID),
        since && gte(automationRuns.startedAt, since)
      )
    );
  return new Set(rows.map((row) => firingKey(row.automationId, row.nodeId ?? '')));
}

type WriteOutcome = AutomationRunRow | 'blocked' | null;

/**
 * The single run insert site. Returns the row, or null when the gate, the index
 * or a cooled-down subject said no. Announcing the row is the caller's: it holds
 * the whole dispatch and publishes one frame for it.
 */
export async function recordRun(args: RecordRunArgs): Promise<AutomationRunRow | null> {
  const { automation, result, serverUserId, scope, trigger, tx, defer } = args;
  const values = buildRunValues(args);
  const subjectKey = subjectKeyOf(scope);
  const guarded = result.matched && !(scope.kind === 'session' && scope.fresh);
  /** The account whose violation totals this run moves; null when nothing counts. */
  const counted = result.matched && automation.kind === 'policy' ? serverUserId : null;
  // The recount takes a predicate lock on automation_runs, which pivots against
  // every concurrent insert; inside a serializable caller both transactions abort.
  const recountAfterCommit = tx !== undefined && defer !== undefined;

  const write = async (executor: DbTx): Promise<WriteOutcome> => {
    if (guarded) {
      await executor.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${subjectKey} || '::' || ${automation.id}))`
      );
      const existing = await executor
        .select({ id: automationRuns.id })
        .from(automationRuns)
        .where(gateFor(args))
        .limit(1);
      if (existing[0]) return 'blocked';
    }
    const rows = await executor
      .insert(automationRuns)
      .values(values)
      .onConflictDoNothing()
      .returning();
    const row = rows[0];
    if (!row) return null;
    if (counted && !recountAfterCommit) {
      await recomputeIdentityAggregatesForServerUser(counted, executor);
    }
    return row;
  };

  const outcome = tx ? await write(tx) : await db.transaction(write);

  // Not awaited: the ring is best-effort and a caller transaction still holds its locks here.
  if (outcome === 'blocked') {
    void recordNearMiss(automation.id, {
      reason: automation.kind === 'notification' ? 'edge_replayed' : 'gate_blocked',
      subjectKey,
      trigger: trigger.type,
    });
    return null;
  }
  // The partial unique index caught a concurrent duplicate: same near miss, one layer down.
  if (!outcome) {
    void recordNearMiss(automation.id, {
      reason: 'gate_blocked',
      subjectKey,
      trigger: trigger.type,
    });
    return null;
  }

  const announce = async (): Promise<void> => {
    if (counted && recountAfterCommit) {
      await recomputeIdentityAggregatesForServerUser(counted);
    }
    if (result.matched && automation.cooldownMinutes) {
      await armCooldown(
        getRedis(),
        REDIS_KEYS.AUTOMATION_COOLDOWN(automation.id, subjectKey),
        automation.cooldownMinutes
      );
    }
  };

  if (tx && defer) defer(announce);
  else await announce();
  return outcome;
}

/** What the run keeps of one action it took. */
export function actionStep(result: ActionResult): Record<string, unknown> {
  return {
    action: result.action.type,
    success: result.success,
    ...(result.branch
      ? { branch: result.branch, matched: result.matched ?? false, evidence: result.evidence ?? [] }
      : {}),
    ...(result.path ? { path: result.path } : {}),
    ...(result.skipped ? { skipped: true, skipReason: result.skipReason ?? null } : {}),
    ...(result.success ? {} : { message: result.message ?? null }),
  };
}

/**
 * Post-commit finalization: steps and summary only, never the columns the gate reads. The run's own
 * actions go right after its trigger step, since a queued one can already have added its result.
 */
export async function addActionSteps(runId: string, entries: unknown[]): Promise<void> {
  if (entries.length === 0) return;
  const steps = sql`coalesce(${automationRuns.steps}, '[]'::jsonb)`;
  await db
    .update(automationRuns)
    .set({
      steps: sql`jsonb_path_query_array(${steps}, '$[0]') || ${JSON.stringify(entries)}::jsonb || (${steps} - 0)`,
    })
    .where(eq(automationRuns.id, runId));
}

/** Adds what came of a queued action, after everything the run lists. */
export async function appendRunSteps(runId: string, entries: unknown[]): Promise<void> {
  if (entries.length === 0) return;
  await db
    .update(automationRuns)
    .set({
      steps: sql`coalesce(${automationRuns.steps}, '[]'::jsonb) || ${JSON.stringify(entries)}::jsonb`,
    })
    .where(eq(automationRuns.id, runId));
}

const FAILURE_DETAIL_LIMIT = 200;

/**
 * The run already happened and its outcome is written; a failure to record the
 * action results is evidence on the row, never a demotion that would re-open the gate.
 */
export async function noteRunFailure(args: {
  run: AutomationRunRow;
  serverId: string | null;
  message: string;
}): Promise<void> {
  // Driver errors can carry the statement's parameter values, so only the head is stored.
  const message = args.message.slice(0, FAILURE_DETAIL_LIMIT);
  const entry = {
    failure: 'action_bookkeeping',
    runId: args.run.id,
    serverId: args.serverId,
    message,
  };
  await db
    .update(automationRuns)
    .set({
      humanSummary: `Action bookkeeping failed: ${message}`,
      steps: sql`coalesce(${automationRuns.steps}, '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb`,
    })
    .where(eq(automationRuns.id, args.run.id));
}

export async function automationCoolingDown(
  automation: EngineAutomation,
  subjectKey: string
): Promise<boolean> {
  if (!automation.cooldownMinutes) return false;
  return isCoolingDown(getRedis(), REDIS_KEYS.AUTOMATION_COOLDOWN(automation.id, subjectKey));
}

/**
 * Capped Redis ring of evaluations that matched a trigger but recorded no run.
 * Trigger-filter misses stay out: they are every automation on every event.
 */
export async function recordNearMiss(automationId: string, entry: NearMiss): Promise<void> {
  const key = REDIS_KEYS.AUTOMATION_EVALS(automationId);
  try {
    await getRedis()
      .multi()
      .lpush(key, JSON.stringify({ ...entry, at: new Date().toISOString() }))
      .ltrim(key, 0, EVAL_RING_SIZE - 1)
      .expire(key, EVAL_RING_TTL_SECONDS)
      .exec();
  } catch {
    // Best-effort: a lost near miss costs one line in a diagnostic list
  }
}

/** The four fields a client needs to know which lists went stale. */
export function runFinishedOf(
  row: Pick<AutomationRunRow, 'id' | 'automationId' | 'kind' | 'outcome'>
): RunFinishedEvent {
  return {
    id: row.id,
    automationId: row.automationId,
    kind: row.kind,
    outcome: row.outcome,
  };
}

/** One frame per dispatch: a twenty-automation install evaluates them all on every start. */
export async function publishRunFinished(
  runs: RunFinishedEvent[],
  pubSubService: Pick<PubSubService, 'publish'> | null = getPubSubService()
): Promise<void> {
  if (runs.length === 0 || !pubSubService) return;
  try {
    await pubSubService.publish(WS_EVENTS.RUN_FINISHED, runs);
  } catch {
    // Best-effort: the run row is the record, the event is only a nudge to refetch
  }
}
