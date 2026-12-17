/**
 * The sessions compression policy's background worker compresses the same chunks
 * these tests compress by hand, and TimescaleDB aborts the loser expecting a
 * retry: 40001, or 42710 "already compressed" when the worker finishes between
 * the if_not_compressed check and the lock. A scheduler attaches to a worker
 * database about a minute after it is created, so only a long suite run ever races.
 */

import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { invalidateTimescaleStatusCache } from '../db/timescale.js';

const LOST_RACE_CODES = new Set(['40001', '42710']);
const MAX_ATTEMPTS = 5;

function lostRaceToPolicy(error: unknown): boolean {
  const direct = (error as { code?: string }).code;
  const wrapped = (error as { cause?: { code?: string } }).cause?.code;
  return [direct, wrapped].some((code) => code !== undefined && LOST_RACE_CODES.has(code));
}

export async function compressSessionChunks(olderThanDays?: number): Promise<unknown[]> {
  const chunks =
    olderThanDays === undefined
      ? sql`show_chunks('sessions')`
      : sql`show_chunks('sessions', older_than => NOW() - INTERVAL '${sql.raw(String(olderThanDays))} days')`;

  for (let attempt = 1; ; attempt++) {
    try {
      const result = await db.execute(sql`SELECT compress_chunk(c, true) FROM ${chunks} AS c`);
      invalidateTimescaleStatusCache();
      return result.rows;
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !lostRaceToPolicy(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}
