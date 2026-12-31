import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { REDIS_KEYS } from '@tracearr/shared';
import { withComputeSingleFlight } from '../utils.js';

const KEY = 'tracearr:library:test';
const LOCK = REDIS_KEYS.LIBRARY_SINGLE_FLIGHT_LOCK(KEY);
const parse = (raw: string) => JSON.parse(raw) as number;

function fakeRedis(entries: [string, string][] = []) {
  const store = new Map(entries);
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      if (store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => Number(store.delete(key))),
  };
  return { store, redis: redis as unknown as Redis };
}

describe('withComputeSingleFlight', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands callers that arrive during a compute its result the moment it is done', async () => {
    const { redis } = fakeRedis();
    const compute = vi.fn(async () => 7);

    const results = await Promise.all([
      withComputeSingleFlight(redis, KEY, compute, parse),
      withComputeSingleFlight(redis, KEY, compute, parse),
      withComputeSingleFlight(redis, KEY, compute, parse),
    ]);

    expect(results).toEqual([7, 7, 7]);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads what another holder of the lock has already saved without waiting', async () => {
    const { redis } = fakeRedis([
      [LOCK, '1'],
      [KEY, '9'],
    ]);
    const compute = vi.fn(async () => 7);

    await expect(withComputeSingleFlight(redis, KEY, compute, parse)).resolves.toBe(9);
    expect(compute).not.toHaveBeenCalled();
  });

  it('waits for another instance that is still computing', async () => {
    const { redis, store } = fakeRedis([[LOCK, '1']]);
    const compute = vi.fn(async () => 7);

    const waiting = withComputeSingleFlight(redis, KEY, compute, parse);
    await vi.advanceTimersByTimeAsync(100);
    store.set(KEY, '9');
    await vi.advanceTimersByTimeAsync(500);

    await expect(waiting).resolves.toBe(9);
    expect(compute).not.toHaveBeenCalled();
  });

  it('lets the next caller compute at once when the saved result was cleared', async () => {
    const { redis, store } = fakeRedis();
    const compute = vi.fn(async () => {
      store.set(KEY, '7');
      return 7;
    });

    await withComputeSingleFlight(redis, KEY, compute, parse);
    store.delete(KEY);
    const next = withComputeSingleFlight(redis, KEY, compute, parse);
    await vi.advanceTimersByTimeAsync(0);

    expect(compute).toHaveBeenCalledTimes(2);
    await expect(next).resolves.toBe(7);
  });

  it('lets the next caller compute at once after a failure', async () => {
    const { redis } = fakeRedis();
    const compute = vi.fn(async () => 7).mockRejectedValueOnce(new Error('timed out'));

    await expect(withComputeSingleFlight(redis, KEY, compute, parse)).rejects.toThrow('timed out');
    await expect(withComputeSingleFlight(redis, KEY, compute, parse)).resolves.toBe(7);
  });
});
