/**
 * Connection budget against the real database: reads what it reports
 * of itself, resizes the live pool, and proves queries still flow through the
 * resized pool. The registry arithmetic is unit-tested; what a mock cannot
 * prove is the read itself and pg-pool honoring a runtime options.max change.
 *
 * Run with: pnpm --filter @tracearr/server test:integration connectionBudgetLive
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, getPoolMax, setPoolMax } from '../../src/db/client.js';
import {
  computePoolShare,
  readDatabaseCapacity,
  startConnectionBudget,
  stopConnectionBudget,
} from '../../src/services/connectionBudget.js';

/** Minimal zset stand-in: the registry only needs these four commands */
function stubRegistry(instanceCount: number) {
  return {
    zadd: async () => 1,
    zremrangebyscore: async () => 0,
    zcard: async () => instanceCount,
    pexpire: async () => 1,
    zrem: async () => 1,
  };
}

describe('connection budget against real postgres', () => {
  let originalPoolMax: number;
  beforeEach(() => {
    originalPoolMax = getPoolMax();
  });

  afterEach(async () => {
    await stopConnectionBudget();
    setPoolMax(originalPoolMax);
  });

  it('sizes the pool from the real settings and chunks and keeps queries flowing', async () => {
    const capacity = await readDatabaseCapacity();
    const { rows } = await db.execute<{ max_connections: string; chunks: number }>(sql`
      SELECT current_setting('max_connections') AS max_connections,
        (SELECT count(*)::int FROM timescaledb_information.chunks WHERE hypertable_name = 'sessions') AS chunks
    `);
    expect(capacity?.maxConnections).toBe(Number(rows[0]?.max_connections));
    expect(capacity?.chunks).toBe(rows[0]?.chunks);
    expect(capacity?.effectiveCacheBytes).toBeGreaterThan(capacity?.sharedBuffersBytes ?? 0);

    await startConnectionBudget(stubRegistry(2) as never);
    expect(getPoolMax()).toBe(computePoolShare(capacity!, 2).connections);

    // The resized pool still serves queries (pg-pool reads options.max live)
    const ping = await db.execute(sql`SELECT 1 AS ok`);
    expect((ping.rows[0] as { ok: number }).ok).toBe(1);

    await stopConnectionBudget();

    // Enough instances that the fair share drops below the pool's own cap
    await startConnectionBudget(stubRegistry(16) as never);
    const sixteenWayShare = computePoolShare(capacity!, 16).connections;
    expect(sixteenWayShare).toBeLessThan(20);
    expect(getPoolMax()).toBe(sixteenWayShare);
  });
});
