import { describe, expect, it } from 'vitest';
import { TIME_MS } from '@tracearr/shared';
import { formatDownFor } from '../serverUp.js';

describe('formatDownFor', () => {
  it.each([
    [45_000, '45s'],
    [11 * TIME_MS.MINUTE + 30_000, '11m'],
    [2 * TIME_MS.HOUR, '2h'],
    [20 * TIME_MS.HOUR + 55 * TIME_MS.MINUTE, '20h 55m'],
    [3 * TIME_MS.DAY + 4 * TIME_MS.HOUR + 5 * TIME_MS.MINUTE, '3d 4h'],
  ])('writes %i ms as %s', (ms, text) => {
    expect(formatDownFor(ms)).toBe(text);
  });
});
