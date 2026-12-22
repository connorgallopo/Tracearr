/**
 * The timer of a held batch is one delayed BullMQ job per batch. Arming it again while it
 * waits pushes it back, and arming it while it sends queues exactly one more send, which
 * rests on BullMQ's reschedule and keepLastIfActive deduplication against real Redis.
 *
 * Run with: pnpm --filter @tracearr/server test:integration mediaAnnounceTimer
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import {
  armMediaAnnounce,
  holdDelayMs,
  initMediaAnnounceQueue,
  shutdownMediaAnnounceQueue,
  startMediaAnnounceWorker,
} from '../../src/jobs/mediaAnnounceQueue.js';
import { until } from '../../src/test/helpers.js';
import type { HoldKey } from '../../src/services/library/mediaHold.js';

// Each send starts with its claim, so the claim records when a send ran and can hold it open.
const claims = vi.hoisted(() => ({
  made: [] as string[],
  pending: Promise.resolve(),
}));

vi.mock('../../src/services/library/mediaHold.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/library/mediaHold.js')>()),
  claimHold: vi.fn(async (key: HoldKey) => {
    claims.made.push(key.automationId);
    await claims.pending;
    return [];
  }),
}));

const newKey = (): HoldKey => ({
  serverId: randomUUID(),
  showKey: 'show-1',
  automationId: randomUUID(),
});

const sendsOf = (key: HoldKey) => claims.made.filter((id) => id === key.automationId);

beforeAll(() => {
  initMediaAnnounceQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
  startMediaAnnounceWorker();
});

beforeEach(() => {
  claims.pending = Promise.resolve();
});

afterAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await shutdownMediaAnnounceQueue();
});

describe('media announce timer', () => {
  it('pushes the timer back when the batch gets more rows', async () => {
    const key = newKey();

    await armMediaAnnounce(key, 1500);
    await sleep(800);
    await armMediaAnnounce(key, 1500);
    await sleep(1000);
    expect(sendsOf(key)).toHaveLength(0);

    await sleep(1200);
    expect(sendsOf(key)).toHaveLength(1);
  });

  it('sends once more, and only once, for rows that arrive during a send', async () => {
    const key = newKey();
    const send = Promise.withResolvers<void>();
    claims.pending = send.promise;

    await armMediaAnnounce(key, 0);
    await until(() => sendsOf(key).length === 1, 3000, 'the first send');
    await armMediaAnnounce(key, 100);
    await armMediaAnnounce(key, 100);
    send.resolve();

    await until(() => sendsOf(key).length === 2, 3000, 'the follow-up send');
    await sleep(1000);
    expect(sendsOf(key)).toHaveLength(2);
  });
});

describe('holdDelayMs', () => {
  it('waits the rule wait, cut short by what is left of the ten minutes', () => {
    const opened = 1_000_000;

    expect(holdDelayMs(120_000, opened, opened)).toBe(120_000);
    expect(holdDelayMs(120_000, opened, opened + 9.5 * 60_000)).toBe(30_000);
    expect(holdDelayMs(120_000, opened, opened + 11 * 60_000)).toBe(0);
  });
});
