// Engagement is ordered, so it reads on the sequential ramp: rewatched brightest.
export const TIER_COLORS: Record<string, string> = {
  abandoned: 'oklch(var(--seq-7))',
  sampled: 'oklch(var(--seq-6))',
  engaged: 'oklch(var(--seq-4))',
  watched: 'oklch(var(--seq-3))',
  rewatched: 'oklch(var(--seq-1))',
  unknown: 'oklch(var(--muted-foreground))',
};
