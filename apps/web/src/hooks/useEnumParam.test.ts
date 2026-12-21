import { createElement, type ReactNode } from 'react';
import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { useEnumParam } from './useEnumParam';

const STREAMS = ['remote', 'all'] as const;

function setup(url: string) {
  return renderHook(
    () => ({
      streams: useEnumParam('streams', STREAMS, 'remote', { omitFallback: true }),
      location: useLocation(),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(MemoryRouter, { initialEntries: [url] }, children),
    }
  ).result;
}

describe('useEnumParam', () => {
  it('reads a missing or unknown value as the fallback', () => {
    expect(setup('/stats/bandwidth').current.streams.value).toBe('remote');
    expect(setup('/stats/bandwidth?streams=lan').current.streams.value).toBe('remote');
  });

  it('leaves the parameter out at the fallback when asked to', () => {
    const result = setup('/stats/bandwidth?period=week');

    act(() => result.current.streams.setValue('all'));
    expect(result.current.location.search).toBe('?period=week&streams=all');

    act(() => result.current.streams.setValue('remote'));
    expect(result.current.location.search).toBe('?period=week');
    expect(result.current.streams.value).toBe('remote');
  });
});
