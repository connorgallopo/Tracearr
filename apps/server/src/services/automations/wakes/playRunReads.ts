import { and, desc, eq, exists, gt, isNull, max, notInArray, sql } from 'drizzle-orm';
import { db } from '../../../db/client.js';
import { automationRuns, sessions, terminationLogs } from '../../../db/schema.js';
import { PLAY_LOOKBACK_MS, type RunStream, firingKey } from './playClock.js';

/** The viewer's Tracearr-captured streams on one device in the look-back, newest first. Music and photos never count toward a run. */
export async function loadRunStreams(
  viewer: { serverUserId: string; deviceId: string },
  now: Date
): Promise<RunStream[]> {
  const rows = await db
    .select({
      id: sessions.id,
      mediaType: sessions.mediaType,
      startedAt: sessions.startedAt,
      stoppedAt: sessions.stoppedAt,
      durationMs: sessions.durationMs,
      pausedDurationMs: sessions.pausedDurationMs,
      lastPausedAt: sessions.lastPausedAt,
      // force_stopped is not used: the stale sweep sets it too.
      stoppedByTracearr: sql<boolean>`${exists(
        db
          .select({ id: terminationLogs.id })
          .from(terminationLogs)
          .where(and(eq(terminationLogs.sessionId, sessions.id), eq(terminationLogs.success, true)))
      )}`,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.serverUserId, viewer.serverUserId),
        eq(sessions.deviceId, viewer.deviceId),
        gt(sessions.startedAt, new Date(now.getTime() - PLAY_LOOKBACK_MS)),
        isNull(sessions.externalSessionId),
        notInArray(sessions.mediaType, ['track', 'photo'])
      )
    )
    .orderBy(desc(sessions.startedAt), desc(sessions.id));

  return rows.map((row) => ({
    ...row,
    startedAt: row.startedAt.getTime(),
    stoppedAt: row.stoppedAt?.getTime() ?? null,
    lastPausedAt: row.lastPausedAt?.getTime() ?? null,
  }));
}

/** The latest completed firing per rule and node on the given streams, keyed by firingKey. */
export async function loadLastFirings(
  streamIds: readonly string[],
  ruleIds: readonly string[]
): Promise<Map<string, number>> {
  const firings = new Map<string, number>();
  if (streamIds.length === 0 || ruleIds.length === 0) return firings;

  const nodeId = sql<string | null>`${automationRuns.data}->>'triggerId'`;
  const rows = await db
    .select({
      ruleId: automationRuns.automationId,
      nodeId,
      firedAt: max(automationRuns.createdAt),
    })
    .from(automationRuns)
    .where(
      and(
        sql`${automationRuns.sessionId} = ANY(${sql.param(streamIds)}::uuid[])`,
        sql`${automationRuns.automationId} = ANY(${sql.param(ruleIds)}::uuid[])`,
        eq(automationRuns.outcome, 'completed')
      )
    )
    .groupBy(automationRuns.automationId, nodeId);

  for (const row of rows) {
    if (row.nodeId === null || row.firedAt === null) continue;
    firings.set(firingKey(row.ruleId, row.nodeId), row.firedAt.getTime());
  }
  return firings;
}
