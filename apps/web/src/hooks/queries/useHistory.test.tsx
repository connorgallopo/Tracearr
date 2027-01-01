import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { SessionWithDetails } from '@tracearr/shared';

vi.mock('@/lib/api', () => ({ api: { sessions: { history: vi.fn() } } }));

import { api } from '@/lib/api';
import { refreshHistoryAfterStop, useHistorySessions, type HistoryFilters } from './useHistory';

const history = vi.mocked(api.sessions.history);

const PAGE_SIZE = 2;

/** What the server holds, newest first */
let plays: SessionWithDetails[] = [];

function play(id: string, state: 'playing' | 'stopped' = 'stopped'): SessionWithDetails {
  const startedAt = `2026-12-31T00:${id.slice(1)}:00.000Z`;
  return { id, state, startedAt, lastStartedAt: startedAt } as unknown as SessionWithDetails;
}

function finish(id: string) {
  plays = plays.map((row) => (row.id === id ? { ...row, state: 'stopped' } : row));
}

function remove(id: string) {
  plays = plays.filter((row) => row.id !== id);
}

const rows = (list: SessionWithDetails[]) => list.map(({ id, state }) => `${id} ${state}`);

/** A history list scrolled down to its third page */
async function renderThreePages(filters: HistoryFilters = {}) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useHistorySessions(filters, PAGE_SIZE), { wrapper });
  for (let pages = 1; pages <= 3; pages++) {
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(pages));
    if (pages < 3) act(() => void result.current.fetchNextPage());
  }
  history.mockClear();
  return {
    refresh: () => act(() => refreshHistoryAfterStop(client)),
    shown: () => rows(result.current.data?.pages.flatMap((page) => page.data) ?? []),
  };
}

beforeEach(() => {
  plays = ['p18', 'p17', 'p16', 'p15', 'p14', 'p13', 'p12', 'p11'].map((id) => play(id));
  history.mockImplementation(({ cursor, pageSize = 0, state }) => {
    const matching = plays.filter((row) => !state || row.state === state);
    const from = cursor ? matching.filter((row) => row.id < cursor) : matching;
    const data = from.slice(0, pageSize);
    const hasMore = from.length > pageSize;
    return Promise.resolve({
      data,
      hasMore,
      nextCursor: hasMore ? data[pageSize - 1]?.id : undefined,
    });
  });
});

describe('history after a play finished', () => {
  it('reads only the first page for a play that is on it, and keeps the plays below', async () => {
    plays = plays.map((row) => (row.id === 'p18' ? play('p18', 'playing') : row));
    const { refresh, shown } = await renderThreePages();

    finish('p18');
    plays = [play('p19'), ...plays];
    refresh();

    await waitFor(() => expect(shown()).toEqual(rows(plays.slice(0, 7))));
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('also reads the third page for a play that is on that one', async () => {
    plays = plays.map((row) => (row.id === 'p13' ? play('p13', 'playing') : row));
    const { refresh, shown } = await renderThreePages();

    finish('p13');
    refresh();

    await waitFor(() => expect(shown()).toEqual(rows(plays.slice(0, 6))));
    expect(history.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'p15']);
  });

  it('drops a play the filter no longer matches', async () => {
    plays = plays.map((row) => play(row.id, 'playing'));
    const { refresh, shown } = await renderThreePages({ state: 'playing' });

    finish('p14');
    refresh();

    await waitFor(() => expect(shown()).not.toContain('p14 playing'));
    expect(shown()).toEqual(rows(plays.filter((row) => row.state === 'playing').slice(0, 6)));
  });

  it('drops plays deleted from the first page or while they ran', async () => {
    plays = plays.map((row) => (row.id === 'p14' ? play('p14', 'playing') : row));
    const { refresh, shown } = await renderThreePages();

    remove('p17');
    remove('p14');
    refresh();

    await waitFor(() => expect(shown()).toEqual(rows(plays.slice(0, 5))));
  });

  it('loads every page again when the list has another order', async () => {
    const { refresh } = await renderThreePages({ orderBy: 'durationMs' });

    refresh();

    await waitFor(() => expect(history).toHaveBeenCalledTimes(3));
  });
});
