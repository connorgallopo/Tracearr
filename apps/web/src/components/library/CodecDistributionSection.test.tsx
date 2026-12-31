import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import type { LibraryCodecsResponse } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { CodecDistributionSection } from './CodecDistributionSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const codecs = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: { library: { codecs } },
}));

const LIBRARY: LibraryCodecsResponse = {
  video: {
    codecs: [
      { codec: 'H.264', count: 8772, percentage: 51.8, movies: 1000, episodes: 7772 },
      { codec: 'HEVC', count: 6901, percentage: 40.8, movies: 6901, episodes: 0 },
      { codec: 'Other', count: 12, percentage: 0.1, movies: 2, episodes: 10, includes: ['VC-1'] },
    ],
    total: 16921,
  },
  audio: { codecs: [{ codec: 'AAC', count: 7851, percentage: 46.4 }], total: 16921 },
  channels: { codecs: [{ codec: '5.1', count: 9329, percentage: 55.1 }], total: 16921 },
  music: { codecs: [{ codec: 'FLAC', count: 4355, percentage: 100 }], total: 4355 },
};

function renderSection(count: number) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <CodecDistributionSection
          serverId={count === 1 ? 'srv-1' : null}
          selectedServers={makeServers(count)}
          isMultiServer={count > 1}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const cells = (row: HTMLElement) =>
  within(row)
    .getAllByRole('cell')
    .map((cell) => cell.textContent);

describe('CodecDistributionSection', () => {
  beforeEach(() => {
    codecs.mockReset();
    codecs.mockResolvedValue(LIBRARY);
  });

  it.each([1, 3])('names every codec, with its count and share, at %i servers', async (count) => {
    renderSection(count);

    await waitFor(() => expect(screen.getAllByRole('list')).toHaveLength(count * 3));
    expect(
      screen
        .getAllByRole('list')
        .slice(0, 3)
        .map((list) =>
          within(list)
            .getAllByRole('listitem')
            .map((row) => row.textContent)
        )
    ).toEqual([
      ['H.2648,77251.8%', 'HEVC6,90140.8%', 'OtherVC-1120.1%'],
      ['AAC7,85146.4%'],
      ['5.19,32955.1%'],
    ]);
    expect(codecs).toHaveBeenCalledTimes(count);
  });

  it.each([1, 4])('draws every codec bar in one color at %i servers', async (count) => {
    const { container } = renderSection(count);
    await screen.findAllByRole('button', { name: /H\.264.*8,772/ });

    const fills = [...container.querySelectorAll('[data-slot=share-fill]')];
    expect(fills.length).toBeGreaterThan(2);
    for (const fill of fills) {
      expect(fill).toHaveClass('bg-primary');
      expect((fill as HTMLElement).style.backgroundColor).toBe('');
    }
  });

  it('gives focus to the card after a retry by key', async () => {
    codecs.mockRejectedValueOnce(new Error('boom'));
    renderSection(1);
    const retry = await screen.findByRole('button', { name: 'actions.tryAgain' });

    retry.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findAllByRole('list');
    expect(screen.getByRole('group', { name: 'library.quality.codec.title' })).toHaveFocus();
  });

  it('counts titles and tracks on the tabs of one server', async () => {
    renderSection(1);
    await screen.findAllByRole('list');

    expect(screen.getByText('library.quality.codec.title')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /codec\.moviesAndTv ?\(16,921\)/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /common:media\.music ?\(4,355\)/ }));
    expect(screen.getByRole('list')).toHaveTextContent('FLAC4,355100.0%');
  });

  it('gives each of four servers a row, one kind at a time', async () => {
    renderSection(4);

    const table = screen.getByRole('table', { name: 'library.quality.codec.videoCodecs' });
    await within(table).findAllByRole('button', { name: /H\.264.*8,772/ });
    expect(within(table).getAllByRole('rowheader')).toHaveLength(4);
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
    ).toEqual(['labels.server', 'common:labels.items', 'H.264', 'HEVC', 'Other']);
    expect(cells(within(table).getByRole('row', { name: /^Server 1 / }))).toEqual([
      '16,921',
      'H.2648,77251.8%',
      'HEVC6,90140.8%',
      'Other120.1%',
    ]);

    await userEvent.click(within(table).getByRole('button', { name: 'Server 2' }));
    expect(screen.getAllByRole('list')).toHaveLength(3);
    await userEvent.click(screen.getByRole('tab', { name: 'common:media.music' }));
    expect(screen.getAllByRole('list')).toHaveLength(1);
    const music = screen.getByRole('table', { name: 'common:media.music' });
    expect(cells(within(music).getByRole('row', { name: /^Server 1 / }))).toEqual([
      '4,355',
      'FLAC4,355100.0%',
    ]);
    expect(codecs).toHaveBeenCalledTimes(4);
  });

  it.each([1, 4])('opens Browse from a codec at %i servers', async (count) => {
    renderSection(count);

    const [bar] = (await screen.findAllByRole('button', { name: /H\.264.*8,772/ })) as [
      HTMLElement,
    ];
    await userEvent.click(bar);
    const links = screen.getAllByRole('menuitem');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/media/browse?videoCodec=H.264&serverId=srv-1',
      '/media/browse?type=show&videoCodec=H.264&serverId=srv-1',
    ]);
    expect(screen.queryByRole('button', { name: /Other.*12/ })).not.toBeInTheDocument();
  });

  it('says so when a codec that has a column is folded into Other on a server', async () => {
    codecs.mockImplementation((id: string) =>
      Promise.resolve(
        id === 'srv-2'
          ? {
              ...LIBRARY,
              video: { codecs: [{ codec: 'VC-1', count: 5, percentage: 100 }], total: 5 },
            }
          : LIBRARY
      )
    );
    renderSection(4);
    await screen.findAllByRole('button', { name: /VC-1.*5/ });

    const table = screen.getByRole('table');
    expect(cells(within(table).getByRole('row', { name: /^Server 1 / }))).toEqual([
      '16,921',
      'H.2648,77251.8%',
      'HEVC6,90140.8%',
      'library.quality.codec.inOther',
      'Other120.1%',
    ]);
    expect(cells(within(table).getByRole('row', { name: /^Server 2 / }))).toEqual([
      '5',
      '0',
      '0',
      'VC-15100.0%',
      '0',
    ]);
  });

  it('explains an empty library', async () => {
    const empty = { codecs: [], total: 0 };
    codecs.mockResolvedValue({ video: empty, audio: empty, channels: empty, music: empty });
    renderSection(1);

    expect(await screen.findByText('library.quality.codec.noVideo.title')).toBeInTheDocument();
    expect(screen.getByText('library.quality.codec.noVideo.description')).toBeInTheDocument();
  });
});
