import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { makeServers } from '@/test/servers';
import { LibraryLayout } from './LibraryLayout';
import { LibraryQuality } from './Quality';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mockUseLibraryQuality = vi.hoisted(() => vi.fn());
const statusState = vi.hoisted(() => ({ data: [] as [string, object | undefined][] }));
vi.mock('@/hooks/queries', () => ({
  useLibraryQuality: mockUseLibraryQuality,
  useLibraryStatus: () => ({
    byServer: new Map(statusState.data.map(([id, data]) => [id, { data, isLoading: false }])),
    isLoading: false,
  }),
}));

const serverState = vi.hoisted(() => ({ count: 1 }));
vi.mock('@/hooks/useServer', () => ({
  useServer: () => {
    const selectedServers = makeServers(serverState.count);
    return {
      selectedServers,
      selectedServerIds: selectedServers.map((server) => server.id),
      isMultiServer: serverState.count > 1,
    };
  },
}));

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { role: 'owner' } }) }));
vi.mock('@/components/ui/time-range-picker', () => ({ TimeRangePicker: () => null }));

vi.mock('@/components/library', () => ({
  ErrorState: () => null,
  LibraryEmptyState: () => <div data-testid="needs-setup" />,
  CodecDistributionSection: () => null,
  ResolutionDistributionSection: () => null,
  QualityEvolutionGrid: () => <div data-testid="small-charts" />,
}));
vi.mock('@/components/charts', () => ({ QualityTimelineChart: () => null }));
vi.mock('@/components/server', () => ({
  PerServerCardGrid: () => <div data-testid="cards" />,
  SERVER_ROWS_FROM: 4,
}));

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="library" element={<LibraryLayout />}>
          <Route path="quality" element={<LibraryQuality />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

describe('LibraryQuality', () => {
  beforeEach(() => {
    serverState.count = 1;
    statusState.data = [];
    mockUseLibraryQuality.mockReturnValue({ data: undefined, isLoading: false, isError: false });
  });

  it('asks for a preset by its period token alone', () => {
    renderAt('/library/quality?period=week');
    expect(mockUseLibraryQuality).toHaveBeenLastCalledWith(
      'srv-1',
      '7d',
      'all',
      true,
      undefined,
      undefined
    );
  });

  it.each([
    [1, null],
    [3, 'cards'],
    [4, 'small-charts'],
  ])('shows the quality evolution of %i servers as %s', (count, layout) => {
    serverState.count = count;
    renderAt('/library/quality');

    expect(screen.queryAllByTestId(/^(cards|small-charts)$/).map((e) => e.dataset.testid)).toEqual(
      layout ? [layout] : []
    );
  });

  it.each([1, 2])(
    'keeps its content when the status of %i servers could not be loaded',
    (count) => {
      serverState.count = count;
      statusState.data = makeServers(count).map((server) => [server.id, undefined]);
      const { unmount } = renderAt('/library/quality');
      expect(screen.queryByTestId('needs-setup')).not.toBeInTheDocument();
      unmount();

      statusState.data = makeServers(count).map((server) => [server.id, { isSynced: false }]);
      renderAt('/library/quality');
      expect(screen.getByTestId('needs-setup')).toBeInTheDocument();
    }
  );

  it('passes a custom range to the query as its start and end', () => {
    renderAt('/library/quality?period=custom&from=2026-03-02&to=2026-03-05');
    expect(mockUseLibraryQuality).toHaveBeenLastCalledWith(
      'srv-1',
      '30d',
      'all',
      true,
      '2026-03-02T00:00:00.000Z',
      '2026-03-06T00:00:00.000Z'
    );
  });

  it('offers All, Movies and TV Shows and asks for movies once Movies is picked', async () => {
    renderAt('/library/quality');
    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
      'pages:library.quality.all',
      'common:media.movie_plural',
      'common:media.tvShows',
    ]);

    await userEvent.click(screen.getByRole('radio', { name: 'common:media.movie_plural' }));

    expect(mockUseLibraryQuality).toHaveBeenLastCalledWith(
      'srv-1',
      '30d',
      'movie',
      true,
      undefined,
      undefined
    );
  });

  it('reads the type from the URL and treats artists as all', () => {
    const show = renderAt('/library/quality?type=show');
    expect(mockUseLibraryQuality).toHaveBeenLastCalledWith(
      'srv-1',
      '30d',
      'show',
      true,
      undefined,
      undefined
    );
    show.unmount();

    renderAt('/library/quality?type=artist');
    expect(mockUseLibraryQuality).toHaveBeenLastCalledWith(
      'srv-1',
      '30d',
      'all',
      true,
      undefined,
      undefined
    );
  });
});
