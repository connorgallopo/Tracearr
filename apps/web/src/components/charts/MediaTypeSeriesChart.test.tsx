import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type Highcharts from 'highcharts';
import { initI18n } from '@tracearr/translations';
import type { PlayStats, SeriesBucket, SeriesMeta } from '@tracearr/shared';
import { MediaTypeSeriesChart } from './MediaTypeSeriesChart';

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

const FIRST_BUCKET = '2026-10-12 00:00:00';
const SECOND_BUCKET = '2026-10-13 00:00:00';
const BUCKETS = [FIRST_BUCKET, SECOND_BUCKET, '2026-10-14 00:00:00'];

const ROWS: PlayStats[] = BUCKETS.flatMap((date, i) => [
  { date, serverId: 'a', mediaType: 'movie', count: i + 1, durationMs: (i + 1) * 6_000_000 },
  { date, serverId: 'a', mediaType: 'show', count: 2, durationMs: 5_400_000 },
]);

type ChartOptions = Omit<Highcharts.Options, 'series'> & {
  series?: Highcharts.SeriesOptionsType[];
};

const meta: SeriesMeta = {
  bucket: 'day',
  rangeStart: '2026-10-12T00:00:00.000Z',
  rangeEnd: '2026-10-15T00:00:00.000Z',
  partial: { first: false, last: false },
  inProgress: false,
};

function optionsFor({
  bucket = 'day',
  unit = 'plays',
  partial = meta.partial,
  data = ROWS,
}: {
  bucket?: SeriesBucket;
  unit?: 'plays' | 'hours';
  partial?: SeriesMeta['partial'];
  data?: PlayStats[];
}): ChartOptions {
  render(<MediaTypeSeriesChart data={data} meta={{ ...meta, bucket, partial }} unit={unit} />);
  const options = renderedOptions[renderedOptions.length - 1];
  if (!options) throw new Error('the chart did not render');
  return options as ChartOptions;
}

function seriesData(options: Highcharts.Options, index: number) {
  const series = options.series?.[index];
  return (series && 'data' in series ? series.data : []) as Highcharts.PointOptionsObject[];
}

function firstPointY(options: Highcharts.Options) {
  return seriesData(options, 0)[0]?.y;
}

function pointOpacities(options: Highcharts.Options) {
  return seriesData(options, 0).map((point) => point.opacity);
}

function tooltipText({
  unit,
  bucket,
  zeroRow = false,
}: {
  unit: 'plays' | 'hours';
  bucket: SeriesBucket;
  zeroRow?: boolean;
}): string {
  const data: PlayStats[] = zeroRow
    ? [
        ...ROWS,
        { date: FIRST_BUCKET, serverId: 'a', mediaType: 'music', count: 0, durationMs: 0 },
        { date: SECOND_BUCKET, serverId: 'a', mediaType: 'music', count: 1, durationMs: 180_000 },
      ]
    : ROWS;
  const options = optionsFor({ unit, bucket, data });
  const x = seriesData(options, 0)[0]?.x;
  const points = (options.series ?? []).map((series, index) => ({
    x,
    y: seriesData(options, index)[0]?.y,
    color: 'c',
    series: { name: series.name, index },
  }));
  const formatter = options.tooltip?.formatter as (this: unknown) => string;
  return formatter.call({ x, points });
}

describe('MediaTypeSeriesChart', () => {
  beforeEach(() => {
    renderedOptions.length = 0;
  });

  it('draws columns for month buckets and areas for day buckets', () => {
    expect(optionsFor({ bucket: 'month' }).series?.every((s) => s.type === 'column')).toBe(true);
    expect(optionsFor({ bucket: 'day' }).series?.every((s) => s.type === 'area')).toBe(true);
  });

  it('gives plays and hours the same fixed left margin so their plots are one width', () => {
    const plays = optionsFor({ unit: 'plays', bucket: 'month' }).chart?.marginLeft;
    const hours = optionsFor({ unit: 'hours', bucket: 'month' }).chart?.marginLeft;
    expect(plays).toEqual(expect.any(Number));
    expect(hours).toBe(plays);
  });

  it('plots hours from watch time', () => {
    const data: PlayStats[] = [
      { date: FIRST_BUCKET, serverId: 'a', mediaType: 'show', count: 1, durationMs: 5_400_000 },
    ];
    expect(firstPointY(optionsFor({ unit: 'hours', data }))).toBe(1.5);
  });

  it('draws a bucket the range covers part of lighter', () => {
    const options = optionsFor({ bucket: 'month', partial: { first: true, last: true } });
    expect(pointOpacities(options)).toEqual([0.45, undefined, 0.45]);
  });

  it('draws the area segment into a marked bucket lighter through zones on x', () => {
    const x1 = new Date(SECOND_BUCKET.replace(' ', 'T')).getTime();
    const light = {
      color: 'color-mix(in oklch, oklch(var(--media-movie)) 45%, transparent)',
      fillColor: 'color-mix(in oklch, oklch(var(--media-movie)) 11.3%, transparent)',
    };
    const zones = (partial: SeriesMeta['partial'], data = ROWS) => {
      const series = optionsFor({ bucket: 'day', partial, data }).series?.[0];
      return series && 'zones' in series ? series.zones : undefined;
    };
    const twoBuckets = ROWS.filter((row) => row.date !== BUCKETS[2]);

    expect(zones({ first: true, last: false })).toEqual([{ value: x1, ...light }, {}]);
    expect(zones({ first: false, last: true })).toEqual([{ value: x1 }, light]);
    expect(zones({ first: true, last: true })).toEqual([
      { value: x1, ...light },
      { value: x1 },
      light,
    ]);
    expect(zones({ first: true, last: true }, twoBuckets)).toEqual([light]);
  });

  it('prints time per play at day buckets and coarser, and not at hourly ones', () => {
    expect(tooltipText({ unit: 'hours', bucket: 'day' })).toContain('per play');
    expect(tooltipText({ unit: 'hours', bucket: 'hour' })).not.toContain('per play');
  });

  it('prints no NaN when a type has hours of zero and plays of zero', () => {
    const text = tooltipText({ unit: 'hours', bucket: 'day', zeroRow: true });
    expect(text).not.toContain('NaN');
    expect(text).toContain('Music');
    expect(text.match(/per play/g)).toHaveLength(2);
  });

  it('reports hovered buckets, a pointer that left and legend clicks to the link', async () => {
    const link = { register: vi.fn(), hover: vi.fn(), toggle: vi.fn() };
    render(<MediaTypeSeriesChart data={ROWS} meta={meta} unit="plays" link={link} />);
    const options = renderedOptions[renderedOptions.length - 1];
    const handler = (fn: unknown) => {
      if (typeof fn !== 'function') throw new Error('handler missing');
      return fn as (this: unknown, event?: unknown) => void;
    };
    const mouseOver = handler(options?.plotOptions?.series?.point?.events?.mouseOver);
    const mouseOut = handler(options?.plotOptions?.series?.point?.events?.mouseOut);
    const itemClick = handler(options?.legend?.events?.itemClick);
    const chart = { hoverSeries: null as object | null };

    mouseOver.call({ x: 7, series: { chart } });
    chart.hoverSeries = {};
    mouseOut.call({ x: 7, series: { chart } });
    await Promise.resolve();
    chart.hoverSeries = null;
    mouseOut.call({ x: 7, series: { chart } });
    await Promise.resolve();
    itemClick.call({ chart }, { legendItem: { name: 'Music', visible: true } });

    expect(link.hover.mock.calls).toEqual([
      [chart, 7],
      [chart, null],
    ]);
    expect(link.toggle).toHaveBeenCalledWith(chart, 'Music', false);
  });

  it('shows the empty state for a range without plays', () => {
    render(<MediaTypeSeriesChart data={[]} meta={meta} unit="hours" />);
    expect(screen.getByText(/no play data/i)).toBeInTheDocument();
  });
});
