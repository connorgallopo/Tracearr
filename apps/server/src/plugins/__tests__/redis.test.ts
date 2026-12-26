import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayPass } from '../../lib/passingFailure.js';
import { connectRedis } from '../redis.js';

/** Like the client: it refuses to connect while it is at it already. */
class FakeRedis extends EventEmitter {
  constructor(public status: string) {
    super();
  }

  connect = vi.fn(() => {
    if (['connecting', 'connect', 'ready'].includes(this.status)) {
      return Promise.reject(new Error('Redis is already connecting/connected'));
    }
    this.becomeReady();
    return Promise.resolve();
  });

  disconnect = vi.fn((reconnect = false) => {
    this.status = reconnect ? 'reconnecting' : 'end';
  });

  becomeReady(): void {
    this.status = 'ready';
    this.emit('ready');
  }
}

const appWith = (redis: FakeRedis) => ({ redis }) as unknown as FastifyInstance;

describe('connectRedis', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('connects a client that has not been used yet', async () => {
    const redis = new FakeRedis('wait');
    await connectRedis(appWith(redis));
    expect(redis.connect).toHaveBeenCalledTimes(1);
  });

  it.each(['connecting', 'connect', 'reconnecting', 'close'])(
    'waits for one that is getting its connection back by itself (%s)',
    async (status) => {
      const redis = new FakeRedis(status);
      const connected = connectRedis(appWith(redis));
      await vi.advanceTimersByTimeAsync(2_000);
      redis.becomeReady();

      await expect(connected).resolves.toBeUndefined();
      expect(redis.connect).not.toHaveBeenCalled();
      expect(redis.listenerCount('ready')).toBe(0);
    }
  );

  it.each(['wait', 'connect'])(
    'gives up on a connection that never answers, and leaves the next try a new one (%s)',
    async (status) => {
      const redis = new FakeRedis(status);
      redis.connect.mockReturnValue(new Promise(() => undefined));
      const failure = connectRedis(appWith(redis)).then(
        () => null,
        (err: unknown) => err
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await Promise.race([failure, Promise.resolve('still waiting')])).toBeInstanceOf(Error);
      expect(mayPass(await failure)).toBe(true);
      expect(redis.disconnect).toHaveBeenCalledExactlyOnceWith(true);
      expect(redis.listenerCount('ready')).toBe(0);

      const next = connectRedis(appWith(redis));
      redis.becomeReady();
      await expect(next).resolves.toBeUndefined();
    }
  );
});
