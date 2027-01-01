/**
 * Connection budget: pool sizing from the connections postgres allows, the memory it was tuned
 * for and the live instance count. The share math is what keeps two instances against a small
 * postgres from tripping "sorry, too many clients already", and one instance with a long history
 * from getting postgres killed for memory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockSetPoolMax = vi.fn();
const mockGetPoolMax = vi.fn().mockReturnValue(50);
const mockExecute = vi.fn();

vi.mock('../../db/client.js', () => ({
  db: { execute: (...args: unknown[]) => mockExecute(...args) },
  setPoolMax: (...args: unknown[]) => mockSetPoolMax(...args),
  getPoolMax: () => mockGetPoolMax(),
  getPageReadMax: () => mockGetPoolMax() - 2,
  KEPT_FROM_PAGES: 2,
}));

import {
  computePoolShare,
  type DatabaseCapacity,
  startConnectionBudget,
  stopConnectionBudget,
} from '../connectionBudget.js';

function mockRedis(instanceCount: number) {
  return {
    zadd: vi.fn().mockResolvedValue(1),
    zremrangebyscore: vi.fn().mockResolvedValue(0),
    zcard: vi.fn().mockResolvedValue(instanceCount),
    pexpire: vi.fn().mockResolvedValue(1),
    zrem: vi.fn().mockResolvedValue(1),
  };
}

const MB = 1024 * 1024;

/** A database with room for more than the pool ever takes, unless told otherwise. */
const capacity = (fields: Partial<DatabaseCapacity> = {}): DatabaseCapacity => ({
  maxConnections: 100,
  effectiveCacheBytes: 12_288 * MB,
  sharedBuffersBytes: 4096 * MB,
  chunks: 141,
  ...fields,
});

/** What the tuner gives PostgreSQL in the all-in-one at a container limit of 3 GB and of 2 GB. */
const AT_3_GB = { effectiveCacheBytes: 1536 * MB, sharedBuffersBytes: 512 * MB };
const AT_2_GB = {
  maxConnections: 25,
  effectiveCacheBytes: 768 * MB,
  sharedBuffersBytes: 256 * MB,
};

const pool = (connections: number, pageReads: number) => ({ connections, pageReads });

describe('computePoolShare', () => {
  it('stops at 20 when neither connections nor memory are short', () => {
    expect(computePoolShare(capacity(), 1)).toEqual(pool(20, 18));
    expect(computePoolShare(capacity({ maxConnections: 400 }), 1)).toEqual(pool(20, 18));
  });

  it('lets pages read the whole history as often at once as fits the memory of the all-in-one', () => {
    expect(computePoolShare(capacity(AT_3_GB), 1)).toEqual(pool(10, 8));
    expect(computePoolShare(capacity({ ...AT_3_GB, chunks: 245 }), 1)).toEqual(pool(7, 5));
    expect(computePoolShare(capacity(AT_2_GB), 1)).toEqual(pool(6, 4));
    expect(computePoolShare(capacity({ ...AT_2_GB, chunks: 245 }), 1)).toEqual(pool(5, 2));
  });

  it('splits connections and memory across instances after the reserve', () => {
    expect(computePoolShare(capacity({ maxConnections: 30 }), 2)).toEqual(pool(11, 9));
    expect(computePoolShare(capacity({ maxConnections: 50 }), 3)).toEqual(pool(14, 12));
    expect(computePoolShare(capacity({ ...AT_3_GB, chunks: 60 }), 2)).toEqual(pool(10, 8));
  });

  it('floors tiny shares so the app still functions, oversubscribed or not', () => {
    expect(computePoolShare(capacity({ maxConnections: 12 }), 2)).toEqual(pool(5, 3));
    expect(computePoolShare(capacity({ effectiveCacheBytes: 0 }), 1)).toEqual(pool(5, 1));
  });

  it('treats a zero instance count as one', () => {
    expect(computePoolShare(capacity(), 0)).toEqual(pool(20, 18));
  });
});

describe('startConnectionBudget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPoolMax.mockReturnValue(50);
    mockExecute.mockResolvedValue({
      rows: [
        {
          max_connections: 40,
          effective_cache_bytes: String(12_288 * MB),
          shared_buffers_bytes: String(4096 * MB),
          chunks: 141,
        },
      ],
    });
  });

  afterEach(async () => {
    await stopConnectionBudget();
    vi.unstubAllEnvs();
  });

  it('sizes the pool to the fair share for the live instance count', async () => {
    const redis = mockRedis(2);

    await startConnectionBudget(redis as never);

    expect(mockSetPoolMax).toHaveBeenCalledWith(16, 14);
    expect(redis.zadd).toHaveBeenCalled();
  });

  it('leaves the pool alone when the share already matches', async () => {
    mockGetPoolMax.mockReturnValue(20);
    const redis = mockRedis(1);

    await startConnectionBudget(redis as never);

    expect(mockSetPoolMax).not.toHaveBeenCalled();
  });

  it('sizes the pool as usual when DATABASE_POOL_MAX is still set, and says so', async () => {
    vi.stubEnv('DATABASE_POOL_MAX', '120');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await startConnectionBudget(mockRedis(1) as never);

    expect(mockSetPoolMax).toHaveBeenCalledOnce();
    expect(mockSetPoolMax).not.toHaveBeenCalledWith(120, expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no longer used'));
    warn.mockRestore();
  });

  it('keeps the default pool when the database cannot be asked', async () => {
    mockExecute.mockRejectedValue(new Error('connection refused'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const redis = mockRedis(1);

    await startConnectionBudget(redis as never);

    expect(mockSetPoolMax).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
