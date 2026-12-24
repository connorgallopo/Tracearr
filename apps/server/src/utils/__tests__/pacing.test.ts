import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restAfterAnswer } from '../pacing.js';

describe('restAfterAnswer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** How long the rest lasts when the server took answerMs and our own work since took workMs */
  async function restFor(answerMs: number, workMs: number, minimumMs: number): Promise<number> {
    const requestedAt = Date.now();
    await vi.advanceTimersByTimeAsync(answerMs);
    const answeredAt = Date.now();
    await vi.advanceTimersByTimeAsync(workMs);
    const restingFrom = Date.now();
    const rest = restAfterAnswer(requestedAt, answeredAt, minimumMs).then(
      () => Date.now() - restingFrom
    );
    await vi.runAllTimersAsync();
    return rest;
  }

  it.each([
    { name: 'the minimum after a quick answer', answer: 10, work: 0, minimum: 150, rest: 150 },
    { name: 'as long as a slow answer took', answer: 4000, work: 0, minimum: 150, rest: 4000 },
    { name: 'less the work done since', answer: 4000, work: 1000, minimum: 150, rest: 3000 },
    { name: 'nothing when that work took longer', answer: 200, work: 500, minimum: 150, rest: 0 },
  ])('rests $name', async ({ answer, work, minimum, rest }) => {
    expect(await restFor(answer, work, minimum)).toBe(rest);
  });
});
