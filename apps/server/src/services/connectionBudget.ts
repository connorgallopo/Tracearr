/**
 * Sizes the pg pool from what postgres reports of itself: the connections it allows and the memory
 * it was tuned for. The live instances (registered via shared Redis) split both.
 */

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { getRedisPrefix } from '@tracearr/shared';
import { db, setPoolMax, getPoolMax, getPageReadMax, KEPT_FROM_PAGES } from '../db/client.js';

const HEARTBEAT_MS = 30_000;
const INSTANCE_TTL_MS = 3 * HEARTBEAT_MS;
/** Superuser/maintenance slots plus this app's transient raw pg clients */
const RESERVED_CONNECTIONS = 8;
/**
 * Work that holds a connection may ask for a second one: merging people and pairing a device do
 * through Better Auth, a rebuild of the views and the import duplicate cleanup for what they look
 * up. Each runs about once at a time, so one more than these four is enough for all to finish.
 */
export const MIN_POOL = 5;
/** More does not answer sooner: the work is CPU-bound in postgres, on far fewer cores than this */
const MAX_POOL = 20;

const MB = 1024 * 1024;
/**
 * Private memory of a connection that reads the whole history. Postgres keeps every chunk of
 * sessions with its indexes until the connection closes, measured after every page as 84 MB with
 * 141 chunks and 126 MB with 245, and takes up to half as much again while it plans.
 */
const CONNECTION_BYTES = 25 * MB;
const CHUNK_BYTES = 0.65 * MB;

const instanceId = randomUUID();
let heartbeatTimer: NodeJS.Timeout | null = null;

function registryKey(): string {
  return `${getRedisPrefix()}tracearr:instances`;
}

export interface DatabaseCapacity {
  maxConnections: number;
  effectiveCacheBytes: number;
  sharedBuffersBytes: number;
  /** Of sessions, the only table whose chunks a page reads all of with their indexes */
  chunks: number;
}

/** Connections per instance that the database allows, before the pool's own bounds. */
function connectionShare({ maxConnections }: DatabaseCapacity, instances: number): number {
  return Math.floor((maxConnections - RESERVED_CONNECTIONS) / instances);
}

/**
 * Reads of the whole history per instance that fit in memory at once. effective_cache_size is the
 * memory postgres was told it can count on, shared_buffers included, and what private memory takes
 * comes out of the rest of it.
 */
function memoryShare(capacity: DatabaseCapacity, instances: number): number {
  const spare = capacity.effectiveCacheBytes - capacity.sharedBuffersBytes;
  return Math.floor(spare / (CONNECTION_BYTES + capacity.chunks * CHUNK_BYTES) / instances);
}

export interface PoolShare {
  connections: number;
  /** How many of them page reads may use */
  pageReads: number;
}

/** Per-instance pool size for a database and the live instance count. Exported for tests. */
export function computePoolShare(capacity: DatabaseCapacity, instanceCount: number): PoolShare {
  const instances = Math.max(1, instanceCount);
  const fitting = memoryShare(capacity, instances);
  const share = Math.min(connectionShare(capacity, instances), fitting + KEPT_FROM_PAGES);
  const connections = Math.min(MAX_POOL, Math.max(MIN_POOL, share));
  return {
    connections,
    pageReads: Math.max(1, Math.min(fitting, connections - KEPT_FROM_PAGES)),
  };
}

/** Every chunk is a child of its table, so the count needs nothing of TimescaleDB. */
export async function readDatabaseCapacity(): Promise<DatabaseCapacity | null> {
  try {
    const result = await db.execute<{
      max_connections: number;
      effective_cache_bytes: string;
      shared_buffers_bytes: string;
      chunks: number;
    }>(sql`
      SELECT
        current_setting('max_connections')::int AS max_connections,
        pg_size_bytes(current_setting('effective_cache_size')) AS effective_cache_bytes,
        pg_size_bytes(current_setting('shared_buffers')) AS shared_buffers_bytes,
        (SELECT count(*) FROM pg_inherits WHERE inhparent = to_regclass('sessions'))::int AS chunks
    `);
    const row = result.rows[0];
    if (!row) return null;
    return {
      maxConnections: row.max_connections,
      effectiveCacheBytes: Number(row.effective_cache_bytes),
      sharedBuffersBytes: Number(row.shared_buffers_bytes),
      chunks: row.chunks,
    };
  } catch (err) {
    console.warn('[ConnectionBudget] Could not read what the database has room for:', err);
    return null;
  }
}

/** Heartbeat this instance into the shared registry and count the live ones */
async function refreshRegistry(redis: Redis): Promise<number> {
  const key = registryKey();
  const now = Date.now();
  await redis.zadd(key, now, instanceId);
  await redis.zremrangebyscore(key, '-inf', now - INSTANCE_TTL_MS);
  const count = await redis.zcard(key);
  await redis.pexpire(key, INSTANCE_TTL_MS * 2);
  return Math.max(1, count);
}

async function tick(redis: Redis): Promise<void> {
  // Re-read each tick: a retuned postgres or a longer history propagates without an app restart
  const capacity = await readDatabaseCapacity();
  if (!capacity) return;

  const instances = await refreshRegistry(redis);
  const { connections, pageReads } = computePoolShare(capacity, instances);
  if (connections !== getPoolMax() || pageReads !== getPageReadMax()) {
    console.log(
      `[ConnectionBudget] Pool sized to ${connections}, ${pageReads} of them for pages ` +
        `(max_connections=${capacity.maxConnections}, instances=${instances}, reserved=${RESERVED_CONNECTIONS}, ` +
        `effective_cache_size=${Math.round(capacity.effectiveCacheBytes / MB)}MB, chunks=${capacity.chunks})`
    );
    const unclamped = connectionShare(capacity, instances);
    if (unclamped < MIN_POOL) {
      console.warn(
        `[ConnectionBudget] max_connections=${capacity.maxConnections} is very low for ${instances} instance(s) - the fair share is ${unclamped} but the pool floors at ${MIN_POOL}, which oversubscribes the cap; raise max_connections`
      );
    }
    setPoolMax(connections, pageReads);
  }
}

export async function startConnectionBudget(redis: Redis): Promise<void> {
  if (process.env.DATABASE_POOL_MAX) {
    console.warn(
      '[ConnectionBudget] DATABASE_POOL_MAX is no longer used and can be removed; the pool is sized to the database'
    );
  }

  await tick(redis);
  heartbeatTimer = setInterval(() => {
    tick(redis).catch((err: unknown) => console.warn('[ConnectionBudget] Heartbeat failed:', err));
  }, HEARTBEAT_MS);
  heartbeatTimer.unref();
}

export async function stopConnectionBudget(redis?: Redis): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (redis) {
    await redis.zrem(registryKey(), instanceId).catch(() => undefined);
  }
}
