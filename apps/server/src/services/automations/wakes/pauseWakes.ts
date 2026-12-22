import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { EngineAutomation } from '@tracearr/shared';
import { db } from '../../../db/client.js';
import { sessions } from '../../../db/schema.js';
import { sessionRowById } from '../../../db/sessions/row.js';
import { getActiveAutomations } from '../../../jobs/poller/database.js';
import { broadcastViolations } from '../../../jobs/poller/violations.js';
import { automationsLogger } from '../../../utils/logger.js';
import { isLeader } from '../../leaderLease.js';
import { loadEvaluationContext, toRuleSession } from '../events/contextAssembly.js';
import { dispatch, subscribe } from '../events/dispatcher.js';
import { heldForNodes, pauseCrossings } from './crossings.js';
import { WAKE_RETRY_MS, createWakeTimers, onWakeRulesChange } from './wakeTimers.js';
import type { PubSubService } from '../../cache.js';

interface PauseWake {
  startedAt: Date;
  anchor: number;
  /** The held_for node this wake is for; null when it is the compound-rule recheck. */
  nodeId: string | null;
}

interface PausedSessionLike {
  id: string;
  startedAt: Date;
  lastPausedAt: Date | null;
  pausedDurationMs: number | null;
}

const timers = createWakeTimers<PauseWake>((sessionId, gen) => void fire(sessionId, gen));
let deps: { pubSubService: Pick<PubSubService, 'publish'> | null } = { pubSubService: null };
let registered = false;

export function setPauseWakeDeps(next: {
  pubSubService: Pick<PubSubService, 'publish'> | null;
}): void {
  deps = next;
}

export function pendingWakeCount(): number {
  return timers.size();
}

/** Set or replace the one timer for a paused session; a null crossing cancels it. Leader only. */
export function schedulePauseWake(
  session: PausedSessionLike,
  rules: EngineAutomation[],
  opts: { evaluateIfPast?: boolean } = {}
): void {
  cancelPauseWake(session.id);
  if (!isLeader() || !session.lastPausedAt) return;

  const now = Date.now();
  const anchor = session.lastPausedAt.getTime();
  const { next, earliest } = pauseCrossings({
    lastPausedAt: anchor,
    pausedDurationMs: session.pausedDurationMs ?? 0,
    now,
    rules,
  });

  const overdue = opts.evaluateIfPast && earliest !== null && earliest.at <= now;
  const crossing = overdue && earliest ? { at: now, nodeId: earliest.nodeId } : next;
  if (crossing) {
    timers.arm(session.id, crossing.at, {
      startedAt: session.startedAt,
      anchor,
      nodeId: crossing.nodeId,
    });
  }
}

export function cancelPauseWake(sessionId: string): void {
  timers.cancel(sessionId);
}

/** stopProducers calls this on demotion; without it a former leader's timers keep firing. */
export function stopPauseWakes(): void {
  timers.clear();
}

function readSession(sessionId: string, startedAt: Date) {
  return db
    .select()
    .from(sessions)
    .where(sessionRowById({ id: sessionId, startedAt }))
    .limit(1);
}

async function fire(sessionId: string, gen: number): Promise<void> {
  const entry = timers.owned(sessionId, gen);
  if (!entry) return;
  const wake = entry.data;
  const now = Date.now();

  try {
    const [row] = await readSession(sessionId, wake.startedAt);
    if (!timers.owned(sessionId, gen)) return;
    if (row?.state !== 'paused' || row.stoppedAt || !row.lastPausedAt) {
      cancelPauseWake(sessionId);
      return;
    }

    const rules = await getActiveAutomations();
    if (!timers.owned(sessionId, gen)) return;
    if (row.lastPausedAt.getTime() !== wake.anchor) {
      schedulePauseWake(row, rules);
      return;
    }

    const ctx = await loadEvaluationContext(row.serverId, row.serverUserId, rules);
    if (!timers.owned(sessionId, gen)) return;
    if (!ctx) {
      cancelPauseWake(sessionId);
      return;
    }

    const { violations } = await dispatch(
      {
        type: 'session.held_for',
        at: new Date(now),
        server: ctx.server,
        serverUser: ctx.serverUser,
        session: toRuleSession(row),
        pauseData: { lastPausedAt: row.lastPausedAt, pausedDurationMs: row.pausedDurationMs },
        heldMinutes: (now - row.lastPausedAt.getTime()) / 60_000,
        ...(wake.nodeId ? { triggerNodeId: wake.nodeId } : {}),
      },
      ctx.inputs
    );
    if (violations.length > 0 && deps.pubSubService) {
      await broadcastViolations(violations, row, deps.pubSubService);
    }
    if (timers.owned(sessionId, gen)) schedulePauseWake(row, rules);
  } catch (error) {
    automationsLogger.error('Pause wake failed', { sessionId, error });
    if (timers.owned(sessionId, gen)) timers.arm(sessionId, Date.now() + WAKE_RETRY_MS, wake);
  }
}

/** Every paused row gets a wake; crossings already behind us evaluate now. Leader acquire and pause-rule changes. */
export async function rehydratePauseWakes(): Promise<void> {
  if (!isLeader()) return;
  const rules = await getActiveAutomations();
  const rows = await db
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.state, 'paused'),
        isNotNull(sessions.lastPausedAt),
        isNull(sessions.stoppedAt)
      )
    );
  for (const row of rows) schedulePauseWake(row, rules, { evaluateIfPast: true });
}

/** Only what moves a crossing: which rules hold a held_for node, and on what threshold. */
function pauseRulesFingerprint(rules: EngineAutomation[]): string {
  const parts: string[] = [];
  for (const rule of rules) {
    if (!rule.isActive) continue;
    for (const node of heldForNodes(rule)) {
      parts.push(`${rule.id}:${node.params.measure}:${String(node.params.minutes)}`);
    }
  }
  return parts.sort().join('|');
}

export function registerPauseWakeSubscriptions(): void {
  if (registered) return;
  registered = true;

  subscribe('session.paused', 'pause-wakes', async (event, inputs) => {
    if (inputs) schedulePauseWake(event.session, inputs.activeAutomations);
  });
  subscribe('session.started', 'pause-wakes', async (event, inputs) => {
    if (inputs && event.session.state === 'paused' && event.session.lastPausedAt) {
      schedulePauseWake(event.session, inputs.activeAutomations);
    }
  });
  subscribe('session.resumed', 'pause-wakes', async (event) => cancelPauseWake(event.sessionId));
  subscribe('session.ended', 'pause-wakes', async (event) => cancelPauseWake(event.sessionId));
  subscribe('session.media_changed', 'pause-wakes', async (event) =>
    cancelPauseWake(event.sessionId)
  );

  onWakeRulesChange(pauseRulesFingerprint, rehydratePauseWakes, 'Pause wake rehydrate failed');
}

export function resetPauseWakesForTests(): void {
  stopPauseWakes();
  registered = false;
}
