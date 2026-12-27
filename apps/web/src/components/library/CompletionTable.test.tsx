import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { makeServers } from '@/test/servers';
import type { ApiLibraryParams } from '@/hooks/useTimeRange';
import { CompletionTable } from './CompletionTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const watch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: { library: { watch } },
}));
const NONE = { completed: 0, inProgress: 0, notStarted: 0 };

function renderTable(count: number, period: ApiLibraryParams['period'] = '30d') {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CompletionTable
        servers={makeServers(count)}
        range={{ period, startDate: undefined, endDate: undefined }}
      />
    </QueryClientProvider>
  );
}

const names = () => screen.getAllByRole('rowheader').map((cell) => cell.textContent);

describe('CompletionTable', () => {
  beforeEach(() => {
    watch.mockReset();
    watch.mockImplementation(([id]: string[]) => {
      const n = Number(id?.replace('srv-', ''));
      const movie = { completed: n * 100, inProgress: 50, notStarted: 1250 - n * 100 };
      return Promise.resolve({
        summary: { completion: { movie, episode: n === 1 ? NONE : movie } },
      });
    });
  });

  it('lists every server with the share it sorts by and exact counts', async () => {
    renderTable(12);
    await waitFor(() => expect(screen.getAllByText(/%$/)).toHaveLength(23));

    expect(names()).toHaveLength(12);
    const cells = within(screen.getByRole('row', { name: /^Server 11 / })).getAllByRole('cell');
    expect(cells[0]).toHaveTextContent(
      '84.6%library.watch.completed 1,100library.charts.completion.inProgress 50library.charts.completion.notPlayedInRange 150'
    );
    expect(watch).toHaveBeenCalledTimes(12);
  });

  it('says never played only for all time', async () => {
    renderTable(2, 'all');
    await waitFor(() => expect(screen.getAllByText(/%$/)).toHaveLength(3));

    expect(screen.queryAllByText('requests.page.kpi.neverPlayed')).not.toHaveLength(0);
    expect(screen.queryByText('library.charts.completion.notPlayedInRange')).toBeNull();
  });

  it('gives one server its counts by name, without a table', async () => {
    renderTable(1);
    expect(await screen.findByText('7.7%')).toBeInTheDocument();

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText('Server 1')).not.toBeInTheDocument();
    const movies = screen.getByRole('region', { name: 'common:media.movie_plural' });
    expect(
      within(movies)
        .getAllByRole('definition')
        .map((count) => count.textContent)
    ).toEqual(['100', '50', '1,150']);
    const episodes = screen.getByRole('region', { name: 'common:media.episode_plural' });
    expect(episodes).toHaveTextContent('library.charts.completion.empty.title');
  });

  it('sorts by the completed share with a server that has no titles last', async () => {
    renderTable(4);
    await waitFor(() => expect(screen.getAllByText(/%$/)).toHaveLength(7));

    await userEvent.click(screen.getByRole('button', { name: 'common:media.episode_plural' }));
    expect(names()).toEqual(['Server 4', 'Server 3', 'Server 2', 'Server 1']);
    expect(screen.getByText('library.charts.completion.empty.title')).toBeInTheDocument();
  });
});
