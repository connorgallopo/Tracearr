/** A whole percent that reads 100 only when nothing is left, and 0 only when nothing is done. */
export function wholePercent(percent: number): number {
  if (percent <= 0) return 0;
  if (percent >= 100) return 100;
  return Math.min(99, Math.max(1, Math.round(percent)));
}
