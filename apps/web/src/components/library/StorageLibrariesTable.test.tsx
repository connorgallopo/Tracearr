import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeServers } from '@/test/servers';
import { StorageLibrariesTable, type StorageLibraryTableRow } from './StorageLibrariesTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const GB = 1024 ** 3;

function row(overrides: Partial<StorageLibraryTableRow>): StorageLibraryTableRow {
  return {
    serverId: 'srv-1',
    libraryId: '1',
    name: 'Movies',
    mediaType: 'movie',
    itemCount: 812,
    sizeBytes: 500 * GB,
    ...overrides,
  };
}

const ROWS = [
  row({ libraryId: '3', name: 'Music', mediaType: 'artist', itemCount: 456, sizeBytes: 100 * GB }),
  row({}),
  row({ libraryId: '2', name: 'TV Shows', mediaType: 'show', itemCount: 64, sizeBytes: 400 * GB }),
];

function cells(name: string) {
  const tr = screen.getByText(name).closest('tr');
  return tr
    ? within(tr)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    : [];
}

describe('StorageLibrariesTable', () => {
  it('lists libraries largest first with shares of the total that add up to 100', () => {
    render(<StorageLibrariesTable rows={ROWS} servers={makeServers(1)} />);

    const names = screen
      .getAllByRole('row')
      .slice(1)
      .map((tr) => within(tr).getAllByRole('cell')[0]?.textContent);
    expect(names).toEqual([
      'Moviescommon:media.movie_plural',
      'TV Showscommon:media.tvShows',
      'Musiccommon:media.music',
    ]);
    expect(cells('Movies')).toEqual(['Moviescommon:media.movie_plural', '500 GB', '812', '50.0%']);
    expect(cells('TV Shows')).toEqual(['TV Showscommon:media.tvShows', '400 GB', '64', '40.0%']);
    expect(cells('Music')).toEqual(['Musiccommon:media.music', '100 GB', '456', '10.0%']);
    expect(
      screen.queryByRole('columnheader', { name: 'common:labels.server' })
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Server 1')).not.toBeInTheDocument();
  });

  it('brings the libraries of a server together when they come from more than one', async () => {
    render(
      <StorageLibrariesTable
        rows={[
          row({ serverId: 'srv-2', name: 'Films', sizeBytes: 400 * GB }),
          row({ sizeBytes: 300 * GB }),
          row({ serverId: 'srv-2', libraryId: '2', name: 'Shows', sizeBytes: 200 * GB }),
          row({ libraryId: '2', name: 'Series', sizeBytes: 100 * GB }),
        ]}
        servers={makeServers(2)}
      />
    );
    const names = () =>
      screen
        .getAllByRole('row')
        .slice(1)
        .map((tr) => within(tr).getAllByRole('cell')[1]?.textContent);
    expect(names()).toEqual(['Server 2', 'Server 1', 'Server 2', 'Server 1']);

    await userEvent.click(screen.getByRole('button', { name: 'common:labels.server' }));
    expect(names()).toEqual(['Server 1', 'Server 1', 'Server 2', 'Server 2']);
    expect(screen.getByRole('columnheader', { name: 'common:labels.server' })).toHaveAttribute(
      'aria-sort',
      'ascending'
    );
  });

  it('sorts by the column picked', async () => {
    render(<StorageLibrariesTable rows={ROWS} servers={makeServers(1)} />);
    const names = () =>
      screen
        .getAllByRole('row')
        .slice(1)
        .map((tr) => within(tr).getAllByRole('cell')[0]?.textContent?.split('common:')[0]);

    await userEvent.click(screen.getByRole('button', { name: 'common:labels.items' }));
    expect(names()).toEqual(['Movies', 'Music', 'TV Shows']);
    await userEvent.click(
      screen.getByRole('button', { name: 'pages:library.storage.libraries.columns.library' })
    );
    expect(names()).toEqual(['Movies', 'Music', 'TV Shows']);
    await userEvent.click(
      screen.getByRole('button', { name: 'pages:library.storage.libraries.columns.library' })
    );
    expect(names()).toEqual(['TV Shows', 'Music', 'Movies']);
  });

  it('gives the type under a name that does not say it', () => {
    render(
      <StorageLibrariesTable
        rows={[
          row({ name: 'Kids', mediaType: 'movies' }),
          row({ libraryId: '2', name: 'Holidays', mediaType: 'photo' }),
          row({ libraryId: '3', name: 'Photo', mediaType: 'photo' }),
        ]}
        servers={makeServers(1)}
      />
    );

    expect(cells('Kids')[0]).toBe('Kidscommon:media.movie_plural');
    expect(cells('Holidays')[0]).toBe('Holidaysphoto');
    expect(cells('Photo')[0]).toBe('Photo');
  });
});
