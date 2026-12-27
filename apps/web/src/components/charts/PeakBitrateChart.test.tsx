import type { ComponentProps } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Highcharts from 'highcharts';
import type * as HighchartsOfficial from 'highcharts-react-official';
import { initI18n } from '@tracearr/translations';
import type { BandwidthPeakResponse, PeakBitratePoint, SeriesMeta, Server } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { PeakBitrateChart, PeakServerList } from './PeakBitrateChart';
import { useNamedServer } from './ServerPickList';
import { UNNAMED_LINE_COLOR } from './serverLines';

const { renderedOptions } = vi.hoisted(() => ({ renderedOptions: [] as Highcharts.Options[] }));

vi.mock('highcharts-react-official', async (importOriginal) => {
  const { HighchartsReact } = await importOriginal<typeof HighchartsOfficial>();
  return {
    HighchartsReact: (props: HighchartsOfficial.HighchartsReact.Props) => {
      if (props.options) renderedOptions.push(props.options);
      return <HighchartsReact {...props} />;
    },
  };
});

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

const server = (id: string, name: string, color: string | null): Server => ({
  ...(makeServers(1)[0] as Server),
  id,
  name,
  color,
});
const SERVERS = [server('a', 'A', '#9D60C4'), server('b', 'B', '#EF4444')];

const meta: SeriesMeta = {
  bucket: 'day',
  rangeStart: '2026-10-12T00:00:00.000Z',
  rangeEnd: '2026-10-14T15:00:00.000Z',
  partial: { first: false, last: false },
  inProgress: false,
};

/** The chart and its list as a page holds them, with the choice they share. */
function ChartAndList(props: ComponentProps<typeof PeakBitrateChart>) {
  const choice = useNamedServer(props.servers);
  return (
    <>
      <PeakBitrateChart {...props} named={choice.named} />
      <PeakServerList {...props} {...choice} />
    </>
  );
}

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
  servers?: Server[];
  partial?: SeriesMeta['partial'];
}): ChartOptions {
  render(
    <ChartAndList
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

/** A line as it stands in the chart on the page. */
function line(id: string | undefined) {
  const chart = Highcharts.charts.filter((c) => c).pop();
  return chart?.series.find((series) => series.options.id === id);
}

/** The tooltip over the bucket at `index`, without its markup. */
function textAt(options: ChartOptions, index: number, hoveredId?: string): string {
  const x = seriesData(options, 0)[index]?.[0];
  const formatter = options.tooltip?.formatter as (this: unknown) => string;
  return formatter
    .call({ x, series: line(hoveredId ?? options.series?.[0]?.id) })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ :/g, ':');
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
    expect(options.series?.[1]).toMatchObject({ name: 'A', lineWidth: 1.5 });
    expect(options.series?.[2]).toMatchObject({ name: 'B', lineWidth: 1.5 });
  });

  it('draws only the combined line for one server', () => {
    expect(optionsFor({}).series).toHaveLength(1);
  });

  it('draws no line for a selected server without points, and still lists it', () => {
    const servers = [
      server('a', 'A', '#9D60C4'),
      server('c', 'C', '#3B82F6'),
      server('b', 'B', '#EF4444'),
    ];
    const options = optionsFor({ byServer: TWO_SERVERS, servers });
    expect(options.series?.map((series) => series.name)).toEqual([
      'Peak Combined Bitrate',
      'A',
      'B',
    ]);
    expect(options.series?.[2]).toMatchObject({ color: '#EF4444' });
    const items = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Peak Combined Bitrate20.0 Mbps',
      'A12.0 Mbps',
      'B8.0 Mbps',
      'C0.0 Mbps',
    ]);
  });

  it('tells two servers apart by dash and names both in the tooltip', () => {
    const options = optionsFor({ byServer: TWO_SERVERS, servers: SERVERS });
    expect(options.series?.slice(1).map((s) => 'dashStyle' in s && s.dashStyle)).toEqual([
      'Solid',
      'ShortDash',
    ]);
    expect(textAt(options, 1)).toMatch(/Peak Combined Bitrate: 8\.0 Mbps.*A: 8\.0 Mbps.*B: 0\.0/);
  });

  describe('from 4 servers', () => {
    const servers = makeServers(4);
    const byServer = servers.map((s, i) => ({
      serverId: s.id,
      points: points([1000 * (i + 1), 0, 2000]),
    }));
    const colorOf = (options: ChartOptions, name: string) =>
      (options.series as Highcharts.SeriesLineOptions[]).find((s) => s.name === name)?.color;

    const lookOf = (id: string) => {
      const { color, lineWidth } = (line(id)?.options ?? {}) as Highcharts.SeriesLineOptions;
      return { color, width: lineWidth };
    };

    it('keeps the server lines gray and only the combined line in color', () => {
      const options = optionsFor({ byServer, servers });
      const grays = servers.map((s) => colorOf(options, s.name));
      expect(new Set(grays).size).toBe(1);
      expect(grays[0]).not.toBe('#9D60C4');
      expect(textAt(options, 0)).not.toContain('Server 1');
    });

    it('colors the picked server and adds it to the tooltip', async () => {
      optionsFor({ byServer, servers });
      await userEvent.click(screen.getByRole('button', { name: /Server 3/ }));

      const options = renderedOptions[renderedOptions.length - 1] as ChartOptions;
      expect(lookOf('srv-3')).toEqual({ color: '#9D60C4', width: 2.5 });
      expect(lookOf('srv-1')).toEqual({ color: UNNAMED_LINE_COLOR, width: 1 });
      expect(textAt(options, 0)).toContain('Server 3: 3.0 Mbps');
      expect(textAt(options, 0)).toContain('Peak Combined Bitrate: 20.0 Mbps');
      expect(textAt(options, 0)).not.toContain('Server 1');
    });

    it('redraws only the line that gets a name and the one that loses it', async () => {
      optionsFor({ byServer, servers });
      const updated: string[] = [];
      const off = Highcharts.addEvent(Highcharts.Series, 'update', function () {
        updated.push(this.name);
      });
      const button = (name: string) => screen.getByRole('button', { name: new RegExp(name) });

      await userEvent.hover(button('Server 2'));
      expect(updated).toEqual(['Server 2']);
      await userEvent.hover(button('Server 3'));
      off();

      expect(new Set(updated)).toEqual(new Set(['Server 2', 'Server 3']));
      expect(lookOf('srv-2')).toEqual({ color: UNNAMED_LINE_COLOR, width: 1 });
      expect(lookOf('srv-3')).toEqual({ color: '#9D60C4', width: 2.5 });
    });

    it('keeps the picked server in color when new numbers arrive', async () => {
      const chart = (last: number) => (
        <ChartAndList
          combined={points([20_000, 8_000, last])}
          byServer={byServer}
          meta={meta}
          servers={servers}
        />
      );
      const { rerender } = render(chart(12_000));
      await userEvent.click(screen.getByRole('button', { name: /Server 3/ }));

      rerender(chart(30_000));

      expect(lookOf('srv-3')).toEqual({ color: '#9D60C4', width: 2.5 });
    });

    it('names only the server whose line is under the pointer when names repeat', () => {
      const same = servers.map((s) => ({ ...s, name: 'Plex' }));
      const options = optionsFor({ byServer, servers: same });
      expect(textAt(options, 0, 'srv-3').match(/Plex/g)).toHaveLength(1);
      expect(textAt(options, 0, 'srv-3')).toContain('Plex: 3.0 Mbps');
    });
  });

  it('names the moment and the stream count in the tooltip', () => {
    const options = optionsFor({});
    const text = textAt(options, 0);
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
    const servers = [server('a', 'A', '#9D60C4'), server('b', 'B', null)];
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
      <ChartAndList combined={points([0, 0, 0])} byServer={[]} meta={meta} servers={SERVERS} />
    );
    expect(screen.getByText(/no bandwidth data/i)).toBeInTheDocument();
  });
});
