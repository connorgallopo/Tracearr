import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import type { LibraryResolutionResponse, ResolutionCounts } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { ResolutionDistributionSection } from './ResolutionDistributionSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const resolution = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: { library: { resolution } },
}));

const counts = (some: Partial<ResolutionCounts>) => some as ResolutionCounts;
const LIBRARY: LibraryResolutionResponse = {
  movies: { counts: counts({ '4k': 1245, '1080p': 1351, sd: 6 }), total: 2841 },
  tv: { counts: counts({ '1080p': 8932, '720p': 2267 }), total: 14080 },
};
const NOTHING = { counts: counts({}), total: 0 };

function renderSection(count: number) {
  const servers = makeServers(count);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <ResolutionDistributionSection
          serverId={count === 1 ? 'srv-1' : null}
          selectedServers={servers}
          isMultiServer={count > 1}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const browseLinks = () =>
  screen
    .queryAllByRole('link')
    .map((link) => link.getAttribute('href'))
    .filter((href) => href?.includes('srv-1&') || href?.endsWith('srv-1'));

const SERVER_1_LINKS = [
  '/media/browse?resolution=4K&serverId=srv-1',
  '/media/browse?resolution=1080p&serverId=srv-1',
  '/media/browse?resolution=SD&serverId=srv-1',
  '/media/browse?type=show&resolution=1080p&serverId=srv-1',
  '/media/browse?type=show&resolution=720p&serverId=srv-1',
];

describe('ResolutionDistributionSection', () => {
  beforeEach(() => {
    resolution.mockReset();
    resolution.mockResolvedValue(LIBRARY);
  });

  it.each([1, 3])('names every bar, with its count and share, at %i servers', async (count) => {
    renderSection(count);

    await waitFor(() => expect(screen.getAllByRole('list')).toHaveLength(count * 2));
    const lists = screen.getAllByRole('list');
    const rows = lists.slice(0, 2).map((list) =>
      within(list)
        .getAllByRole('listitem')
        .map((row) => row.textContent)
    );
    expect(rows).toEqual([
      ['4K1,24543.8%', '1080p1,35147.6%', 'SD60.2%'],
      ['1080p8,93263.4%', '720p2,26716.1%'],
    ]);
    expect(screen.getAllByText('library.quality.resolution.itemCount')).toHaveLength(count * 2);
    expect(resolution).toHaveBeenCalledTimes(count);
  });

  it('gives each of four servers a row for movies above one for TV', async () => {
    renderSection(4);

    const tables = screen.getAllByRole('table');
    expect(tables).toHaveLength(2);
    const [movies, tv] = [
      screen.getByRole('table', { name: 'common:media.movie_plural' }),
      screen.getByRole('table', { name: 'common:media.episode_plural' }),
    ];
    expect(tables).toEqual([movies, tv]);
    await within(movies).findAllByRole('link');

    expect(within(movies).getAllByRole('rowheader')).toHaveLength(4);
    expect(within(tv).getAllByRole('rowheader')).toHaveLength(4);
    const headers = within(movies)
      .getAllByRole('columnheader')
      .map((header) => header.textContent);
    expect(headers).toEqual(['labels.server', 'common:labels.items', '4K', '1080p', '720p', 'SD']);
    const row = await within(movies).findByRole('row', { name: /^Server 1 .*1,245/ });
    expect(
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    ).toEqual(['2,841', '4K1,24543.8%', '1080p1,35147.6%', '0', 'SD60.2%']);
    expect(resolution).toHaveBeenCalledTimes(4);
  });

  it.each([1, 4])('opens Browse from each bar at %i servers', async (count) => {
    renderSection(count);
    await waitFor(() => expect(browseLinks()).toEqual(SERVER_1_LINKS));
  });

  it('opens a row to both lists of that server', async () => {
    renderSection(4);
    const tv = screen.getByRole('table', { name: 'common:media.episode_plural' });
    await within(tv).findAllByRole('link');

    await userEvent.click(within(tv).getByRole('button', { name: 'Server 2' }));
    expect(screen.getAllByRole('list')).toHaveLength(2);
    expect(resolution).toHaveBeenCalledTimes(4);
  });

  it('explains a type with no resolution data', async () => {
    resolution.mockResolvedValue({ movies: NOTHING, tv: NOTHING });
    renderSection(1);

    expect(await screen.findAllByText('common:empty.noData')).toHaveLength(2);
    expect(screen.getAllByText('common:empty.noData')).toHaveLength(2);
  });

  it('keeps a failed server from hiding the others', async () => {
    resolution.mockImplementation((id: string) =>
      id === 'srv-2' ? Promise.reject(new Error('boom')) : Promise.resolve(LIBRARY)
    );
    renderSection(3);

    expect(await screen.findByText('library.quality.failedToLoad')).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('list')).toHaveLength(4));

    resolution.mockResolvedValue(LIBRARY);
    screen.getByRole('button', { name: 'actions.tryAgain' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.getAllByRole('list')).toHaveLength(6));
    expect(screen.getByRole('group', { name: 'Server 2' })).toHaveFocus();
  });
});
