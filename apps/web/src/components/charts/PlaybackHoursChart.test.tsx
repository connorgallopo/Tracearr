import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import Highcharts from 'highcharts';
import { initI18n } from '@tracearr/translations';
import type { PlaybackHoursPoint, SeriesBucket, SeriesMeta } from '@tracearr/shared';
import { PlaybackHoursChart } from './PlaybackHoursChart';

const layout = vi.hoisted(() => ({ narrow: false }));
vi.mock('@/hooks/useIsNarrow', () => ({ useIsNarrow: () => layout.narrow }));

beforeEach(() => {
  layout.narrow = false;
});

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const HOUR = 3_600_000;
const DATA: PlaybackHoursPoint[] = [
  {
    date: '2026-12-14 00:00:00',
    videoMs: 3 * HOUR,
    audioOnlyMs: 1.5 * HOUR,
    eitherMs: 0,
    otherMs: 6 * HOUR,
  },
  { date: '2026-12-21 00:00:00', videoMs: 0, audioOnlyMs: HOUR, eitherMs: 0, otherMs: 2 * HOUR },
  { date: '2026-12-28 00:00:00', videoMs: HOUR, audioOnlyMs: 0, eitherMs: 0, otherMs: HOUR },
];
const WITH_EITHER = DATA.map((bucket, index) => ({ ...bucket, eitherMs: index * HOUR }));

const meta: SeriesMeta = {
  bucket: 'week',
  rangeStart: '2026-12-14T00:00:00.000Z',
  rangeEnd: '2026-12-29T15:00:00.000Z',
  partial: { first: false, last: false },
  inProgress: true,
};

function drawnChart(overrides: Partial<SeriesMeta> = {}, data = DATA): Highcharts.Chart {
  render(<PlaybackHoursChart data={data} meta={{ ...meta, ...overrides }} />);
  const chart = Highcharts.charts[Highcharts.charts.length - 1];
  if (!chart) throw new Error('the chart did not render');
  return chart;
}

describe('PlaybackHoursChart', () => {
  it('draws hours of video, audio only and not transcoded', () => {
    const { series } = drawnChart();

    expect(series.map(({ name, points }) => [name, points.map(({ y }) => y)])).toEqual([
      ['Video transcoded', [3, 0, 1]],
      ['Audio only', [1.5, 1, 0]],
      ['Not transcoded', [6, 2, 1]],
    ]);
    expect(series.map(({ color }) => color)).toEqual([
      'oklch(var(--playback-transcode))',
      'oklch(var(--playback-audio))',
      'oklch(var(--muted-foreground) / 0.28)',
    ]);
  });

  it('draws transcodes that name neither between audio only and not transcoded', () => {
    const chart = drawnChart({}, WITH_EITHER);
    const formatter = chart.options.tooltip?.formatter as (this: unknown) => string;
    const points = chart.series.map((series) => series.points[2]);
    const text = formatter.call({ x: points[0]?.x, points });

    expect(chart.series.map(({ name }) => name)).toEqual([
      'Video transcoded',
      'Audio only',
      'Video or audio',
      'Not transcoded',
    ]);
    expect(chart.series[2]).toMatchObject({ color: 'oklch(var(--chart-4))' });
    expect(chart.series[2]?.points.map(({ y }) => y)).toEqual([0, 1, 2]);
    expect(text).toContain('Video or audio: <b>2h 0m</b>');
    expect(text).toContain('Not transcoded: <b>1h 0m</b>');
    expect(text).toContain('<b>4h 0m</b> total');
  });

  it('stacks from the axis up, video first', () => {
    const { series } = drawnChart();

    [3, 4.5, 10.5].forEach((stackY, index) =>
      expect(series[index]?.points[0]).toMatchObject({ stackY })
    );
  });

  it('draws the last bucket lighter when the range covers only part of it', () => {
    const opacities = (chart: Highcharts.Chart) =>
      chart.series.map(({ points }) => points.map(({ options }) => options.opacity));

    expect(opacities(drawnChart({ partial: { first: false, last: true } }))).toEqual(
      Array(3).fill([undefined, undefined, 0.45])
    );
    expect(opacities(drawnChart())).toEqual(Array(3).fill([undefined, undefined, undefined]));
  });

  it('labels a range of one bucket with its date', () => {
    render(<PlaybackHoursChart data={DATA.slice(0, 1)} meta={{ ...meta, bucket: 'hour' }} />);

    expect(screen.getByText('Dec 14')).toBeInTheDocument();
  });

  it('labels weeks by their first day, not by month, over a long range', () => {
    const weeks = Array.from({ length: 13 }, (_, week) => ({
      ...DATA[0]!,
      date: `${new Date(Date.UTC(2026, 9, 5 + 7 * week)).toISOString().slice(0, 10)} 00:00:00`,
    }));
    render(<PlaybackHoursChart data={weeks} meta={meta} />);

    expect(screen.getByText('Oct 19')).toBeInTheDocument();
    expect(screen.queryByText(/2026/)).not.toBeInTheDocument();
  });

  it('is higher in a narrow card, where the legend takes more of it', () => {
    expect(drawnChart().chartHeight).toBe(250);
    layout.narrow = true;
    expect(drawnChart().chartHeight).toBe(300);
  });

  it('lists the hours of each part and their total in the tooltip', () => {
    const chart = drawnChart();
    const formatter = chart.options.tooltip?.formatter as (this: unknown) => string;
    const points = chart.series.map((series) => series.points[0]);

    const text = formatter.call({ x: points[0]?.x, points });

    expect(text).toContain('Video transcoded: <b>3h 0m</b>');
    expect(text).toContain('Audio only: <b>1h 30m</b>');
    expect(text).toContain('Not transcoded: <b>6h 0m</b>');
    expect(text).toContain('<b>10h 30m</b> total');
  });

  it.each<[SeriesBucket, string]>([
    ['hour', 'Hours played'],
    ['6hours', 'Hours played'],
    ['day', 'Hours played per day'],
    ['week', 'Hours played per week'],
    ['month', 'Hours played per month'],
  ])('is named for screen readers in %s buckets', (bucket, name) => {
    drawnChart({ bucket });

    expect(screen.getByRole('img', { name })).toBeInTheDocument();
  });

  it('shows the empty state for a range without plays', () => {
    render(<PlaybackHoursChart data={[]} meta={meta} />);

    expect(screen.getByText('No play data available')).toBeInTheDocument();
  });
});
