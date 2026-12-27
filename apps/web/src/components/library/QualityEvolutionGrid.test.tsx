import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ResolutionCounts } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { QualityEvolutionGrid } from './QualityEvolutionGrid';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

const quality = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: { library: { quality } },
}));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ containerProps }: { containerProps: { 'aria-label': string } }) => (
    <div role="img" aria-label={containerProps['aria-label']} />
  ),
}));

const answer = (counts: Partial<ResolutionCounts>) => ({
  period: '30d',
  mediaType: 'all',
  data: [{ day: '2026-12-01', totalItems: 10, counts }],
});

function renderGrid(count: number) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <QualityEvolutionGrid
        servers={makeServers(count)}
        apiParams={{ period: '30d', startDate: undefined, endDate: undefined }}
        mediaType="all"
      />
    </QueryClientProvider>
  );
}

describe('QualityEvolutionGrid', () => {
  beforeEach(() => {
    quality.mockReset();
    quality.mockImplementation((id: string) =>
      Promise.resolve(answer(id === 'srv-2' ? { sd: 4 } : { '4k': 3, '1080p': 7 }))
    );
  });

  it('draws a named chart per server under one legend that says the scales differ', async () => {
    renderGrid(30);
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(30));

    expect(
      screen.getByRole('img', { name: 'library.quality.qualityEvolution, Server 30' })
    ).toBeInTheDocument();
    const [legend] = screen.getAllByRole('list') as [HTMLElement];
    expect(
      within(legend)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['4K', '1080p', 'SD']);
    expect(screen.getByText('library.charts.ownScale')).toBeInTheDocument();
    expect(quality).toHaveBeenCalledTimes(30);
  });

  it('opens one server at full size and gives focus back on close', async () => {
    renderGrid(4);
    const button = await screen.findByRole('button', { name: /openFullSize.*"Server 3"/ });

    await userEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Server 3' });
    expect(within(dialog).getByRole('img')).toBeInTheDocument();
    expect(quality).toHaveBeenCalledTimes(4);

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('says so for a server whose days are all empty', async () => {
    quality.mockImplementation((id: string) =>
      Promise.resolve(answer(id === 'srv-2' ? {} : { sd: 1 }))
    );
    renderGrid(4);

    expect(
      await screen.findByText('library.charts.qualityTimeline.empty.title')
    ).toBeInTheDocument();
    expect(screen.getAllByRole('img')).toHaveLength(3);
  });

  it('keeps a failed server to its own place', async () => {
    quality.mockImplementation((id: string) =>
      id === 'srv-2' ? Promise.reject(new Error('boom')) : Promise.resolve(answer({ sd: 1 }))
    );
    renderGrid(4);

    expect(await screen.findByText('library.quality.failedToLoad')).toBeInTheDocument();
    expect(screen.getAllByRole('img')).toHaveLength(3);
  });

  it("leaves focus on the server's open button after a retry by key", async () => {
    let failing = true;
    quality.mockImplementation((id: string) =>
      id === 'srv-2' && failing
        ? Promise.reject(new Error('boom'))
        : Promise.resolve(answer({ sd: 1 }))
    );
    renderGrid(4);
    const retry = await screen.findByRole('button', { name: 'actions.tryAgain' });

    failing = false;
    retry.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(4));
    expect(screen.getByRole('button', { name: /openFullSize.*"Server 2"/ })).toHaveFocus();
  });
});
