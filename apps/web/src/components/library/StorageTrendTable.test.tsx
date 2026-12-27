import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LibraryStorageResponse } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { StorageTrendTable } from './StorageTrendTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({
    containerProps,
    options,
  }: {
    containerProps: { 'aria-label': string };
    options: { series: { name: string }[] };
  }) => (
    <div role="img" aria-label={containerProps['aria-label']}>
      {options.series.map((series) => series.name).join()}
    </div>
  ),
}));

const TB = 1024 ** 4;

function storage(size: number, perMonth: number, fitDays = 30): LibraryStorageResponse {
  const enough = fitDays >= 7;
  const prediction = { predicted: '0', min: '0', max: '0' };
  return {
    current: { totalSizeBytes: String(size), totalItems: 10, lastUpdated: '2026-12-02' },
    history: [
      { day: '2026-12-01', totalSizeBytes: String(size / 2) },
      { day: '2026-12-02', totalSizeBytes: String(size) },
    ],
    growthRate: {
      bytesPerDay: String(Math.round(perMonth / 30)),
      bytesPerWeek: '0',
      bytesPerMonth: String(perMonth),
      fitDays,
    },
    predictions: {
      day30: enough ? prediction : null,
      day90: null,
      day365: null,
      confidence: enough ? 'high' : null,
      minDataDays: 7,
      currentDataDays: fitDays,
    },
    libraries: [],
  };
}

const SIZES = [
  storage(10 * TB, 3 * TB),
  storage(20 * TB, -2 * TB),
  storage(5 * TB, 0),
  storage(TB, TB, 3),
];

function renderTable(count: number, period: 'month' | 'all' = 'month') {
  const servers = makeServers(count);
  render(
    <StorageTrendTable
      servers={servers}
      queries={
        new Map(
          servers.map((server, i) => [
            server.id,
            { data: SIZES[i % SIZES.length], isError: false, refetch: vi.fn() },
          ])
        )
      }
      period={period}
      showPredictions
    />
  );
}

const cells = (name: string) =>
  within(screen.getByRole('row', { name: new RegExp(`^${name} `) }))
    .getAllByRole('cell')
    .slice(1)
    .map((cell) => cell.textContent);

describe('StorageTrendTable', () => {
  it('lists every server', () => {
    renderTable(30);
    expect(screen.getAllByRole('rowheader')).toHaveLength(30);
    expect(screen.getByText('library.charts.ownScale')).toBeInTheDocument();
  });

  it('prints size, growth and prediction with its range', () => {
    renderTable(4);

    expect(cells('Server 1')).toEqual([
      '10 TB',
      'library.storage.growthPerMonth:{"size":"3 TB"}',
      '13 TBlibrary.charts.storage.range:{"low":"11.7","high":"14.3","unit":"TB"}',
    ]);
    expect(cells('Server 2')[1]).toBe('library.storage.shrinkPerMonth:{"size":"2 TB"}');
    expect(cells('Server 3')[1]).toBe('library.storage.zeroGrowth');
    expect(cells('Server 4')).toEqual(['1 TB', 'library.storage.insufficientData', '—']);
  });

  it('has the range of a prediction in the opened row too, for a table without room for it', async () => {
    renderTable(4);
    await userEvent.click(screen.getByRole('button', { name: 'Server 1' }));

    const ranges = screen.getAllByText(/charts\.storage\.range.*"high":"14\.3"/);
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toHaveClass('@max-2xl:hidden');
    expect(ranges[1]).toHaveClass('@2xl:hidden');
  });

  it('leaves the prediction out of a range that has none', () => {
    renderTable(4, 'all');
    expect(cells('Server 1')).toHaveLength(2);
    expect(screen.queryByText('library.charts.storage.prediction')).not.toBeInTheDocument();
  });

  it('sorts by growth with an unknown one last, and opens the chart of a row', async () => {
    renderTable(4);

    await userEvent.click(screen.getByRole('button', { name: 'library.storage.growthRate' }));
    expect(screen.getAllByRole('rowheader').map((cell) => cell.textContent)).toEqual([
      'Server 1',
      'Server 3',
      'Server 2',
      'Server 4',
    ]);

    await userEvent.click(screen.getByRole('button', { name: 'Server 3' }));
    expect(
      screen.getByRole('img', { name: 'library.storage.storageTrend, Server 3' })
    ).toBeInTheDocument();
  });

  it('draws a prediction in an opened row only when the row has one', async () => {
    renderTable(4);
    await userEvent.click(screen.getByRole('button', { name: 'Server 1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Server 4' }));

    expect(screen.getByRole('img', { name: /Server 1$/ })).toHaveTextContent(
      'library.charts.storage.prediction'
    );
    expect(screen.getByRole('img', { name: /Server 4$/ })).toHaveTextContent(
      /^library\.charts\.storage\.historical$/
    );
  });
});
