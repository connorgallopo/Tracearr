import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type Highcharts from 'highcharts';
import type { ServerResourceDataPoint } from '@tracearr/shared';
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
vi.mock('./liveStatsAxis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./liveStatsAxis')>()),
  useSlidingWindow: () => undefined,
  useIsNarrow: () => layout.narrow,
}));

const point = (at: number, over: Partial<ServerResourceDataPoint>): ServerResourceDataPoint => ({
  at,
  timespan: 5,
  hostCpuUtilization: 10,
  hostMemoryUtilization: 40,
  processCpuUtilization: null,
  processMemoryUtilization: 0,
  ...over,
});

const plex = {
  serverId: 'plex',
  serverName: 'Plex',
  color: 'orange',
  gapSeconds: 15,
  data: [
    point(100, { processCpuUtilization: 4, processMemoryUtilization: 3 }),
    point(105, { processCpuUtilization: 5, processMemoryUtilization: 3 }),
  ],
};

const silo = {
  serverId: 'silo',
  serverName: 'Silo',
  color: 'blue',
  gapSeconds: 15,
  data: [
    point(100, { processMemoryUtilization: 13 }),
    point(105, { processMemoryUtilization: 13 }),
  ],
};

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
    render(<ServerResourceCharts data={undefined} multiSeries={[plex, silo]} />);

    const [cpu, memory] = renderedOptions.slice(-2);
    expect(seriesNames(cpu)).toEqual(['Plex']);
    expect(seriesNames(memory)).toEqual(['Plex', 'Silo']);
  });

  it('shows the empty state when no selected server reports the metric', () => {
    render(
      <ServerResourceCharts
        data={undefined}
        multiSeries={[silo, { ...silo, serverId: 'silo-2', serverName: 'Silo 2' }]}
      />
    );

    expect(screen.getAllByText('common:empty.noData')).toHaveLength(1);
    expect(seriesNames(lastOptions())).toEqual(['Silo', 'Silo 2']);
  });

  it('draws only the system line on one server whose process reports no CPU', () => {
    render(<ServerResourceCharts data={silo.data} processLabel="Silo" />);

    const [cpu, memory] = renderedOptions.slice(-2);
    expect(seriesNames(cpu)).toEqual(['dashboard.resources.system']);
    expect(seriesNames(memory)).toEqual(['Silo', 'dashboard.resources.system']);
  });

  it('sends no responsive rules', () => {
    render(<ServerResourceCharts data={undefined} multiSeries={[plex, silo]} />);

    expect(renderedOptions.slice(-2).map((options) => options.responsive)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('uses the centered legend and wide label step when narrow', () => {
    layout.narrow = true;
    render(<ServerResourceCharts data={undefined} multiSeries={[plex, silo]} />);

    for (const options of renderedOptions.slice(-2)) {
      expect(options.legend).toMatchObject({ align: 'center', layout: 'horizontal' });
      expect(labelStepMs(options)).toBe(40_000);
    }
  });
});

describe('ServerBandwidthChart', () => {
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
});
