import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type Highcharts from 'highcharts';
import type { Server } from '@tracearr/shared';
import { liveAverages } from '@/hooks/queries/useServers';
import { cpuSample, liveSeries } from '@/test/liveStats';
import { makeServers } from '@/test/servers';
import { ServerBandwidthChart } from './BandwidthChart';
import { ServerResourceCharts } from './ServerResourceCharts';

const { renderedOptions, layout } = vi.hoisted(() => ({
  renderedOptions: [] as Highcharts.Options[],
  layout: { narrow: false },
}));

vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    renderedOptions.push(options);
    return null;
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useSocket', () => ({
  useSocket: () => ({ unhealthyServers: [], serverConnectionStatuses: new Map() }),
}));
vi.mock('@/hooks/useIsNarrow', () => ({ useIsNarrow: () => layout.narrow }));
vi.mock('./liveStatsAxis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./liveStatsAxis')>()),
  useSlidingWindow: () => undefined,
}));

const live = (id: string, name: string, samples: (number | null)[], bandwidthMbps?: number) => {
  const server = { ...makeServers(1)[0], id, name, color: 'orange' } as Server;
  const stats = liveSeries(id, samples, { bandwidthMbps });
  return {
    server,
    stats,
    color: 'orange',
    states: { statistics: stats.statisticsStatus.state, bandwidth: stats.bandwidthStatus.state },
    averages: liveAverages(stats, 1006),
  };
};

const plex = live('plex', 'Plex', [4, 6], 8);
const silo = live('silo', 'Silo', [null, null]);

const seriesNames = (options: Highcharts.Options | undefined) =>
  (options?.series ?? []).map((s) => s.name);

const lastOptions = () => renderedOptions[renderedOptions.length - 1];

function labelStepMs(options: Highcharts.Options | undefined) {
  const xAxis = options?.xAxis as Highcharts.XAxisOptions;
  const positions = xAxis.tickPositioner?.call(
    { min: 0, max: 120_000 } as Highcharts.Axis,
    0,
    120_000
  );
  return (positions?.[1] ?? 0) - (positions?.[0] ?? 0);
}

beforeEach(() => {
  renderedOptions.length = 0;
  layout.narrow = false;
});

describe('ServerResourceCharts', () => {
  it('leaves a server that reports no CPU for its process off the CPU chart and keeps its memory', () => {
    render(<ServerResourceCharts data={undefined} servers={[plex, silo]} />);

    const [cpu, memory] = renderedOptions.slice(-2);
    expect(seriesNames(cpu)).toEqual(['Plex']);
    expect(seriesNames(memory)).toEqual(['Plex', 'Silo']);
  });

  it('shows the empty state when no selected server reports the metric', () => {
    render(
      <ServerResourceCharts data={undefined} servers={[silo, live('silo-2', 'Silo 2', [null])]} />
    );

    expect(screen.getAllByText('common:empty.noData')).toHaveLength(1);
    expect(seriesNames(lastOptions())).toEqual(['Silo', 'Silo 2']);
  });

  it("breaks a line by its own server's sampling, so a slower sampler keeps its line", () => {
    const gapped = (type: Server['type']) => {
      const entry = live(type, type, [5, 5]);
      const statistics = [cpuSample(960, 5), cpuSample(990, 5)];
      return { ...entry, server: { ...entry.server, type }, stats: { ...entry.stats, statistics } };
    };
    render(<ServerResourceCharts data={undefined} servers={[gapped('plex'), gapped('tofa')]} />);

    const lengths = lastOptions()?.series?.map((s) => 'data' in s && s.data?.length);
    expect(lengths).toEqual([3, 2]);
  });

  it('draws only the system line on one server whose process reports no CPU', () => {
    render(<ServerResourceCharts data={silo.stats.statistics} processLabel="Silo" />);

    const [cpu, memory] = renderedOptions.slice(-2);
    expect(seriesNames(cpu)).toEqual(['dashboard.resources.system']);
    expect(seriesNames(memory)).toEqual(['Silo', 'dashboard.resources.system']);
  });

  it('sends no responsive rules', () => {
    render(<ServerResourceCharts data={undefined} servers={[plex, silo]} />);

    expect(renderedOptions.slice(-2).map((options) => options.responsive)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('lists every server below the lines with its current value and average, whatever it reports', () => {
    render(<ServerResourceCharts data={undefined} servers={[plex, silo]} />);

    const [cpu, memory] = screen.getAllByRole('table');
    const row = (table: HTMLElement | undefined, name: string) =>
      within(table as HTMLElement).getByRole('row', { name: new RegExp(name) });
    expect(row(cpu, 'Plex')).toHaveTextContent(/6%.*5%/);
    expect(row(cpu, 'Silo')).toHaveTextContent('dashboard.resources.notReported');
    expect(row(memory, 'Silo')).toHaveTextContent(/10%.*10%/);
  });

  it('tells the servers apart by dash as well as color, the same in every chart', () => {
    render(<ServerResourceCharts data={undefined} servers={[silo, plex]} />);

    const dashes = renderedOptions
      .slice(-2)
      .map((options) =>
        (options.series ?? []).map((s) => [s.name, 'dashStyle' in s ? s.dashStyle : undefined])
      );
    expect(dashes).toEqual([
      [['Plex', 'ShortDash']],
      [
        ['Silo', 'Solid'],
        ['Plex', 'ShortDash'],
      ],
    ]);
    expect(lastOptions()?.legend).toMatchObject({ enabled: false });
  });

  it('names the averages of one server', () => {
    const { averages, stats } = plex;
    render(
      <ServerResourceCharts
        data={stats.statistics}
        averages={averages.statisticsAverages}
        processLabel="Plex"
      />
    );

    expect(screen.getAllByText(/^Plex/)[0]).toHaveTextContent(
      'Plex dashboard.resources.average 5%'
    );
    expect(screen.getAllByText(/^dashboard.resources.system/)[0]).toHaveTextContent('30%');
  });

  it('uses the centered legend and wide label step when narrow', () => {
    layout.narrow = true;
    render(<ServerResourceCharts data={plex.stats.statistics} processLabel="Plex" />);

    for (const options of renderedOptions.slice(-2)) {
      expect(options.legend).toMatchObject({ align: 'center', layout: 'horizontal' });
      expect(labelStepMs(options)).toBe(40_000);
    }
  });
});

describe('ServerBandwidthChart', () => {
  it('says that nothing moves instead of that data is missing, for one server and for several', () => {
    const idle = { data: [], samples: [{ at: 1000 }] };
    const { rerender } = render(<ServerBandwidthChart {...idle} server={plex.server} />);
    expect(screen.getByText('dashboard.resources.noTraffic')).toBeInTheDocument();

    rerender(<ServerBandwidthChart {...idle} samples={[]} server={plex.server} />);
    expect(screen.getByText('common:empty.noData')).toBeInTheDocument();

    const quiet = live('plex', 'Plex', [4, 6]);
    rerender(<ServerBandwidthChart data={undefined} servers={[quiet, silo]} />);
    expect(screen.getAllByText('dashboard.resources.noTraffic').length).toBeGreaterThan(0);
  });

  const traffic = [
    { at: 100, timespan: 1, lanBytes: 1000, wanBytes: 2000 },
    { at: 101, timespan: 1, lanBytes: 1500, wanBytes: 2500 },
  ];

  it('sends no responsive rules', () => {
    render(<ServerBandwidthChart data={traffic} />);

    expect(lastOptions()?.responsive).toBeUndefined();
  });

  it('uses the centered legend and wide label step when narrow', () => {
    layout.narrow = true;
    render(<ServerBandwidthChart data={traffic} />);

    expect(lastOptions()?.legend).toMatchObject({ align: 'center', layout: 'horizontal' });
    expect(labelStepMs(lastOptions())).toBe(40_000);
  });

  it('breaks the line where the server was silent instead of drawing no traffic', () => {
    render(
      <ServerBandwidthChart
        data={[traffic[0], { at: 160, timespan: 1, lanBytes: 1, wanBytes: 1 }] as typeof traffic}
        samples={[{ at: 100 }, { at: 160 }]}
        gapSeconds={15}
      />
    );

    const [local] = lastOptions()?.series ?? [];
    const points = (local && 'data' in local ? local.data : []) as [number, number | null][];
    expect(points[30]?.[1]).toBeNull();
  });

  it('lists each server with what it moves now and on average', () => {
    render(<ServerBandwidthChart data={undefined} servers={[plex, silo]} />);

    expect(screen.getByRole('row', { name: /Plex/ })).toHaveTextContent('8.0 Mbps');
    expect(screen.getByRole('row', { name: /Silo/ })).toHaveTextContent(
      'dashboard.resources.notReported'
    );
  });
});
