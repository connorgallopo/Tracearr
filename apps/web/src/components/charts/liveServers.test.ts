import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { LiveStatsState } from '@tracearr/shared';
import { liveSeries } from '@/test/liveStats';
import { makeServers } from '@/test/servers';
import { averageBitrate, toLiveServers, useSteadyStates } from './liveServers';

function shownStates(replies: LiveStatsState[]) {
  const { result, rerender } = renderHook(({ series }) => useSteadyStates(series), {
    initialProps: { series: [liveSeries('a', [5], { state: replies[0] })] },
  });
  const shown = [result.current.get('a')?.statistics];
  for (const state of replies.slice(1)) {
    rerender({ series: [liveSeries('a', [5], { state })] });
    shown.push(result.current.get('a')?.statistics);
  }
  return shown;
}

describe('useSteadyStates', () => {
  it('shows a value as old at once and as current again only after two live replies', () => {
    expect(shownStates(['live', 'stale', 'live', 'live'])).toEqual([
      'live',
      'stale',
      'stale',
      'live',
    ]);
  });

  it('does not flicker while a slow connection moves between live and stale', () => {
    expect(shownStates(['live', 'stale', 'live', 'stale', 'live', 'stale']).slice(1)).toEqual([
      'stale',
      'stale',
      'stale',
      'stale',
      'stale',
    ]);
  });

  it('passes the other states on as they are', () => {
    expect(shownStates(['pending', 'live', 'noData', 'live'])).toEqual([
      'pending',
      'live',
      'noData',
      'live',
    ]);
  });
});

describe('averageBitrate', () => {
  function average(series: ReturnType<typeof liveSeries>) {
    const states = new Map([['srv-1', { statistics: 'live', bandwidth: 'live' } as const]]);
    const [live] = toLiveServers(makeServers(1), [series], states, 1006);
    return live && averageBitrate(live);
  }

  it('is zero for a server that answers and sent nothing', () => {
    expect(average({ ...liveSeries('srv-1', [5], { bandwidthMbps: 0 }), bandwidth: [] })).toBe(0);
  });

  it('is unknown for a server that never reports bandwidth', () => {
    expect(average(liveSeries('srv-1', [5]))).toBeNull();
  });
});
