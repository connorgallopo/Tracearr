/** Waits until pauseMs after startedAt, so work done since then counts toward the pause. */
export function paceAfter(startedAt: number, pauseMs: number): Promise<void> {
  const remainingMs = pauseMs - (Date.now() - startedAt);
  return remainingMs > 0
    ? new Promise((resolve) => setTimeout(resolve, remainingMs))
    : Promise.resolve();
}

/**
 * The rest between two requests to a media server: at least minimumMs, and at least as long as
 * the server took over the last answer, so a busy one gets half the time to itself.
 */
export function restAfterAnswer(
  requestedAt: number,
  answeredAt: number,
  minimumMs: number
): Promise<void> {
  return paceAfter(answeredAt, Math.max(minimumMs, answeredAt - requestedAt));
}
