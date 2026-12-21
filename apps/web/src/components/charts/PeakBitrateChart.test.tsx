import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type Highcharts from 'highcharts';
import { initI18n } from '@tracearr/translations';
import type { BandwidthPeakResponse, PeakBitratePoint, SeriesMeta } from '@tracearr/shared';
import { PeakBitrateChart } from './PeakBitrateChart';

const { renderedOptions } = vi.hoisted(() => ({ renderedOptions: [] as Highcharts.Options[] }));

vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    renderedOptions.push(options);
    return null;
  },
}));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const BUCKETS = ['2026-10-12 00:00:00', '2026-10-13 00:00:00', '2026-10-14 00:00:00'];

function points(kbps: number[]): PeakBitratePoint[] {
  return BUCKETS.map((date, i) => ({
    date,
    peakKbps: kbps[i] ?? 0,
    peakAt: `2026-10-${12 + i}T21:14:00.000Z`,
    streams: 2,
  }));
}

const SERVERS = [
  { id: 'a', name: 'A', color: '#E5A00D' },
  { id: 'b', name: 'B', color: '#6366F1' },
];

const meta: SeriesMeta = {
  bucket: 'day',
  rangeStart: '2026-10-12T00:00:00.000Z',
  rangeEnd: '2026-10-14T15:00:00.000Z',
  partial: { first: false, last: false },
  inProgress: false,
};

type ChartOptions = Omit<Highcharts.Options, 'series'> & {
  series?: Highcharts.SeriesOptionsType[];
};

function optionsFor({
  combined = points([20_000, 8_000, 12_000]),
  byServer = [],
  servers = SERVERS.slice(0, 1),
  partial = meta.partial,
}: {
  combined?: PeakBitratePoint[];
  byServer?: BandwidthPeakResponse['byServer'];
  servers?: { id: string; name: string; color: string | null }[];
  partial?: SeriesMeta['partial'];
}): ChartOptions {
  render(
    <PeakBitrateChart
      combined={combined}
      byServer={byServer}
      meta={{ ...meta, partial }}
      servers={servers}
    />
  );
  const options = renderedOptions[renderedOptions.length - 1];
  if (!options) throw new Error('the chart did not render');
  return options as ChartOptions;
}

function seriesData(options: ChartOptions, index: number) {
  const series = options.series?.[index];
  return (series && 'data' in series ? series.data : []) as [number, number][];
}

const TWO_SERVERS: BandwidthPeakResponse['byServer'] = [
  { serverId: 'a', points: points([12_000, 8_000, 4_000]) },
  { serverId: 'b', points: points([8_000, 0, 8_000]) },
];

describe('PeakBitrateChart', () => {
  beforeEach(() => {
    renderedOptions.length = 0;
  });

  it('draws the combined total in Mbps', () => {
    const options = optionsFor({});
    expect(options.series?.[0]).toMatchObject({ type: 'line' });
    expect(seriesData(options, 0)[0]?.[1]).toBe(20);
  });

  it('adds a thinner line per server when there is more than one', () => {
    const options = optionsFor({ byServer: TWO_SERVERS, servers: SERVERS });
    expect(options.series).toHaveLength(3);
    expect(options.series?.[0]).toMatchObject({ lineWidth: 2 });
    expect(options.series?.[1]).toMatchObject({ name: 'A', lineWidth: 1 });
    expect(options.series?.[2]).toMatchObject({ name: 'B', lineWidth: 1 });
  });

  it('draws only the combined line for one server', () => {
    expect(optionsFor({}).series).toHaveLength(1);
  });

  it('draws no line and no legend entry for a selected server without points', () => {
    const servers = [
      { id: 'a', name: 'A', color: '#E5A00D' },
      { id: 'c', name: 'C', color: '#10B981' },
      { id: 'b', name: 'B', color: '#6366F1' },
    ];
    const options = optionsFor({ byServer: TWO_SERVERS, servers });
    expect(options.series?.map((series) => series.name)).toEqual([
      'Peak Combined Bitrate',
      'A',
      'B',
    ]);
    expect(options.series?.[2]).toMatchObject({ color: '#6366F1' });
  });

  it('names the moment and the stream count in the tooltip', () => {
    const options = optionsFor({});
    const [x, y] = seriesData(options, 0)[0] ?? [];
    const formatter = options.tooltip?.formatter as (this: unknown) => string;
    const text = formatter.call({
      x,
      points: [{ x, y, color: 'c', series: { name: 'Peak Combined Bitrate', index: 0 } }],
    });
    expect(text).toContain('20.0 Mbps');
    expect(text).toContain('Oct');
    expect(text).toContain('2 streams');
  });

  it('draws the segment into a bucket still in progress lighter', () => {
    const secondLast = new Date(BUCKETS[1]?.replace(' ', 'T') ?? '').getTime();
    const zones = (last: boolean) => {
      const series = optionsFor({ partial: { first: false, last } }).series?.[0];
      return series && 'zones' in series ? series.zones : undefined;
    };
    expect(zones(true)).toEqual([
      { value: secondLast },
      expect.objectContaining({ color: expect.stringContaining('45%') }),
    ]);
    expect(zones(false)).toEqual([]);
  });

  it('gives a server without a color one, so its segment in progress is lighter too', () => {
    const servers = [
      { id: 'a', name: 'A', color: '#E5A00D' },
      { id: 'b', name: 'B', color: null },
    ];
    const options = optionsFor({
      byServer: TWO_SERVERS,
      servers,
      partial: { first: false, last: true },
    });
    for (const series of options.series?.slice(1) ?? []) {
      expect(series).toMatchObject({ color: expect.any(String) });
      expect('zones' in series ? series.zones : []).toEqual([
        expect.objectContaining({ value: expect.any(Number) }),
        expect.objectContaining({ color: expect.stringContaining('45%') }),
      ]);
    }
    expect(options.series?.[2]).toMatchObject({ color: 'oklch(var(--chart-2))' });
  });

  it('shows the empty state when nothing streamed', () => {
    render(
      <PeakBitrateChart combined={points([0, 0, 0])} byServer={[]} meta={meta} servers={SERVERS} />
    );
    expect(screen.getByText(/no bandwidth data/i)).toBeInTheDocument();
  });
});
