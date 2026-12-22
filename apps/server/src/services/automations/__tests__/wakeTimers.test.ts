import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWakeTimers } from '../wakes/wakeTimers.js';

const t0 = Date.UTC(2026, 7, 16, 12, 0, 0);
const MAX_TIMER_MS = 2 ** 31 - 1;

describe('createWakeTimers', () => {
  const onFire = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    onFire.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces an earlier timer for the same id', async () => {
    const timers = createWakeTimers<string>(onFire);
    timers.arm('s1', t0 + 10_000, 'first');
    timers.arm('s1', t0 + 5_000, 'second');
    expect(timers.size()).toBe(1);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(onFire).toHaveBeenCalledTimes(1);
    const [id, gen] = onFire.mock.calls[0] as [string, number];
    expect(id).toBe('s1');
    expect(timers.owned('s1', gen)?.data).toBe('second');
  });

  it('does not hand a stale generation its entry', () => {
    const timers = createWakeTimers<string>(onFire);
    timers.arm('s1', t0 + 10_000, 'first');
    timers.arm('s1', t0 + 10_000, 'second');
    expect(timers.owned('s1', 1)).toBeNull();
    expect(timers.owned('s1', 2)).toMatchObject({ fireAt: t0 + 10_000, gen: 2, data: 'second' });
  });

  it('caps a delay past the longest a timer takes and fires at the moment asked for', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const timers = createWakeTimers<null>(onFire);
    const fireAt = t0 + MAX_TIMER_MS + 60_000;
    timers.arm('s1', fireAt, null);
    expect(spy.mock.calls.at(-1)?.[1]).toBe(MAX_TIMER_MS);

    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS);
    expect(onFire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFire).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('stops the callback on cancel and on clear', async () => {
    const timers = createWakeTimers<null>(onFire);
    timers.arm('s1', t0 + 1_000, null);
    timers.arm('s2', t0 + 1_000, null);
    timers.arm('s3', t0 + 1_000, null);
    timers.cancel('s1');
    expect(timers.size()).toBe(2);
    timers.clear();
    expect(timers.size()).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(onFire).not.toHaveBeenCalled();
  });
});
