/**
 * Moves the plays of an account that was combined into another one of the same person.
 *
 * Changing a packed play unpacks up to a thousand around it, so on a server with a long history the
 * old plays take far longer than a request should. Those follow in the background, a chunk at a
 * time. Until the last has moved, the account they are on stays as a removed account of the same
 * person: whatever counts the person's plays counts them, at any moment. The database says that it
 * is being folded, so a restart goes on where it stopped.
 */

import { and, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { TIME_MS } from '@tracearr/shared';
import { db, type Executor } from '../db/client.js';
import { packSessionChunk } from '../db/sessionPacking.js';
import { floorToUtcDay } from '../db/sessions/rules.js';
import {
  automationRuns,
  mediaDownloads,
  mediaRequests,
  serverUsers,
  sessions,
  terminationLogs,
} from '../db/schema.js';
import {
  getSessionsCompressionHorizon,
  getTimescaleStatus,
  safeFullRefreshAggregate,
  uncapDecompressionForTx,
} from '../db/timescale.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('merge');

/** So many packed plays are unpacked and moved within a second or two */
const PLAYS_AT_ONCE = 20_000;

/** From when on an account's plays are to be moved at once, or null for all of them */
export async function moveAtOnceFrom(
  tx: Executor,
  account: { id: string; serverId: string }
): Promise<Date | null> {
  const packedUntil = await getSessionsCompressionHorizon();
  if (!packedUntil) return null;
  const { rows } = await tx.execute<{ plays: number }>(sql`
    SELECT count(*)::int AS plays FROM sessions
    WHERE server_id = ${account.serverId}
      AND started_at < ${packedUntil.toISOString()}::timestamptz
      AND started_at >= (SELECT min(started_at) FROM sessions WHERE server_user_id = ${account.id})
  `);
  return (rows[0]?.plays ?? 0) > PLAYS_AT_ONCE ? packedUntil : null;
}

/** Everything that names the account, its plays only from a time on if there is one. */
export async function moveAccountRows(
  tx: Executor,
  sourceId: string,
  targetId: string,
  playsFrom: Date | null = null
): Promise<void> {
  // The default cap per statement would stop an account with a long history halfway
  await uncapDecompressionForTx(tx);
  const moved = { serverUserId: targetId };
  await tx
    .update(sessions)
    .set(moved)
    .where(
      and(
        eq(sessions.serverUserId, sourceId),
        playsFrom ? gte(sessions.startedAt, playsFrom) : undefined
      )
    );
  for (const table of [automationRuns, terminationLogs, mediaRequests, mediaDownloads]) {
    await tx.update(table).set(moved).where(eq(table.serverUserId, sourceId));
  }
}

let onFolding: () => void = () => undefined;

/** Who moves the plays that do not move at once (jobs/playHistoryPacking.ts) */
export function whenAccountFolds(start: () => void): void {
  onFolding = start;
}

export const movePlaysLater = (): void => onFolding();

export interface Fold {
  sourceId: string;
  serverId: string;
}

export async function nextFold(): Promise<Fold | null> {
  const [fold] = await db
    .select({ sourceId: serverUsers.id, serverId: serverUsers.serverId })
    .from(serverUsers)
    .where(isNotNull(serverUsers.foldingIntoId))
    .orderBy(serverUsers.removedAt, serverUsers.id)
    .limit(1);
  return fold ?? null;
}

/**
 * The account it goes to, which another merge can change. That merge takes the same lock first, so
 * it sees the plays moved here, and nothing moves to an account that is about to go.
 */
async function lockTarget(tx: Executor, { sourceId }: Fold): Promise<string | null> {
  const [source] = await tx
    .select({ targetId: serverUsers.foldingIntoId })
    .from(serverUsers)
    .where(eq(serverUsers.id, sourceId))
    .for('update');
  return source?.targetId ?? null;
}

/** Moves the plays in the newest chunk that has any. False when none are left. */
export async function foldNextChunk(fold: Fold): Promise<boolean> {
  const { rows } = await db.execute<{
    chunk: string;
    packed: boolean;
    start: string;
    end: string;
  }>(sql`
    SELECT format('%I.%I', c.chunk_schema, c.chunk_name) AS chunk, c.is_compressed AS packed,
      c.range_start AS start, c.range_end AS end
    FROM timescaledb_information.chunks c
    JOIN (
      SELECT max(started_at) AS at FROM sessions WHERE server_user_id = ${fold.sourceId}
    ) newest ON newest.at >= c.range_start AND newest.at < c.range_end
    WHERE c.hypertable_name = 'sessions'
  `);
  const [at] = rows;
  if (!at) return false;

  await db.transaction(async (tx) => {
    const targetId = await lockTarget(tx, fold);
    if (!targetId) return;
    await uncapDecompressionForTx(tx);
    await tx.execute(sql`
      UPDATE sessions SET server_user_id = ${targetId}
      WHERE server_user_id = ${fold.sourceId} AND server_id = ${fold.serverId}
        AND started_at >= ${new Date(at.start).toISOString()}::timestamptz
        AND started_at < ${new Date(at.end).toISOString()}::timestamptz
    `);
  });
  if (at.packed) {
    await packSessionChunk(at.chunk).catch((err: unknown) =>
      log.debug('A chunk is left for the compression policy to pack', { err })
    );
  }
  return true;
}

/** Takes the account away, once the views of plays have no day left under it. */
export async function finishFold(fold: Fold): Promise<void> {
  const timescale = await getTimescaleStatus();
  for (const aggregate of timescale.extensionInstalled ? timescale.continuousAggregates : []) {
    const { rows } = await db.execute<{ oldest: string | null; newest: string | null }>(sql`
      SELECT min(day) AS oldest, max(day) AS newest FROM ${sql.identifier(aggregate)}
      WHERE server_user_id = ${fold.sourceId}
    `);
    const [days] = rows;
    if (days?.oldest && days.newest) {
      await refreshMovedDays(aggregate, new Date(days.oldest), new Date(days.newest));
    }
  }
  await db.transaction(async (tx) => {
    const targetId = await lockTarget(tx, fold);
    if (!targetId) return;
    await moveAccountRows(tx, fold.sourceId, targetId);
    await tx.delete(serverUsers).where(eq(serverUsers.id, fold.sourceId));
  });
}

/**
 * The continuous aggregates group by account and their policies only revisit the last few days, so
 * older days keep the combined account's id until something refreshes them. A failed batch stays
 * invalidated for the next refresh that covers it.
 */
async function refreshMovedDays(aggregate: string, oldest: Date, newest: Date): Promise<void> {
  // Materializing today's bucket would hide every session recorded after it from real-time reads.
  const end = new Date(
    Math.min(newest.getTime() + TIME_MS.DAY, floorToUtcDay(new Date()).getTime())
  );
  const failures = await safeFullRefreshAggregate(aggregate, oldest, end);
  if (failures.length > 0) {
    log.warn(`${failures.length} ${aggregate} refresh batch(es) failed for combined history`);
  }
}

/** Not awaited by the merge: years of history take minutes in batches. */
export async function refreshCombinedHistory(oldest: Date, newest: Date): Promise<void> {
  try {
    const timescale = await getTimescaleStatus();
    if (!timescale.extensionInstalled) return;
    for (const aggregate of timescale.continuousAggregates) {
      await refreshMovedDays(aggregate, oldest, newest);
    }
  } catch (err) {
    log.error('Aggregate refresh after a same-server combine failed', { err });
  }
}
