import type Highcharts from 'highcharts';
import type { PlaysMediaGroup, Server } from '@tracearr/shared';
import { axisDateTimeLabelFormats, getFormatLocale } from '@/lib/dateFormat';

/**
 * Dates in the person's formatting locale. Highcharts would format numbers in that locale too,
 * so the browser's separators are pinned to keep numbers matching the rest of the app.
 */
export function chartLang(): Highcharts.LangOptions {
  const parts = new Intl.NumberFormat().formatToParts(1234567.5);
  return {
    locale: getFormatLocale(),
    decimalPoint: parts.find((part) => part.type === 'decimal')?.value,
    thousandsSep: parts.find((part) => part.type === 'group')?.value,
  };
}

/**
 * Build one Highcharts series per server in stable server order.
 * Rows not matching any server in `servers` are silently dropped. With `xs`, each series is
 * aligned to those x positions with null where the server has no row; without it, a series is
 * its sorted [x, y] pairs.
 */
export function buildPerServerSeries<T extends { serverId: string }>(
  rows: T[],
  servers: Pick<Server, 'id' | 'name' | 'color'>[],
  getPoint: (row: T) => [number, number | null],
  opts?: { type?: 'area' | 'column' | 'line'; stacking?: 'normal'; yAxis?: number; xs?: number[] }
): Highcharts.SeriesOptionsType[] {
  const type = opts?.type ?? 'area';
  const stacking = opts?.stacking ?? 'normal';
  const { xs, yAxis } = opts ?? {};

  return servers.map((server) => {
    const points = rows.filter((r) => r.serverId === server.id).map(getPoint);
    const valueAt = new Map(points);
    const data = xs ? xs.map((x) => valueAt.get(x) ?? null) : points.sort((a, b) => a[0] - b[0]);

    return {
      type,
      name: server.name,
      color: server.color ?? undefined,
      stacking,
      ...(yAxis === undefined ? {} : { yAxis }),
      data,
    };
  });
}

export const NO_TITLE = { text: undefined };

/** The chart frame every chart shares; `chart` adds the type, size and anything chart-specific. */
export function baseChartOptions(
  chart: Highcharts.ChartOptions
): Pick<Highcharts.Options, 'chart' | 'title' | 'credits'> {
  return {
    chart: {
      backgroundColor: 'transparent',
      style: { fontFamily: 'inherit' },
      reflow: true,
      ...chart,
    },
    title: NO_TITLE,
    credits: { enabled: false },
  };
}

/** Popover colors for a tooltip; a chart spreads this and adds its own formatter. */
export const TOOLTIP_SURFACE: Highcharts.TooltipOptions = {
  backgroundColor: 'oklch(var(--popover))',
  borderColor: 'oklch(var(--border))',
  style: { color: 'oklch(var(--popover-foreground))' },
};

export const AXIS_LABEL_STYLE: Highcharts.CSSObject = { color: 'oklch(var(--muted-foreground))' };

export const AXIS_LINE_COLOR = 'oklch(var(--border))';

/** The time axis of a series over a range, with hours in its labels for hourly buckets. */
export function rangeXAxis(): Highcharts.XAxisOptions {
  return {
    type: 'datetime',
    tickPixelInterval: 120,
    dateTimeLabelFormats: axisDateTimeLabelFormats(true),
    labels: {
      style: AXIS_LABEL_STYLE,
    },
    lineColor: AXIS_LINE_COLOR,
    tickColor: AXIS_LINE_COLOR,
    startOnTick: false,
    endOnTick: false,
  };
}

/** Line and area points show a marker only while hovered. */
export const HOVER_MARKER: Highcharts.PointMarkerOptionsObject = {
  enabled: false,
  states: {
    hover: {
      enabled: true,
      radius: 4,
    },
  },
};

/** Muted legend text that turns to foreground on hover. */
export const LEGEND_MUTED = {
  itemStyle: { color: 'oklch(var(--muted-foreground))' },
  itemHoverStyle: { color: 'oklch(var(--foreground))' },
} satisfies Pick<Highcharts.LegendOptions, 'itemStyle' | 'itemHoverStyle'>;

/** Foreground legend text that turns to primary on hover. */
export const LEGEND_FOREGROUND = {
  itemStyle: { color: 'oklch(var(--foreground))' },
  itemHoverStyle: { color: 'oklch(var(--primary))' },
} satisfies Pick<Highcharts.LegendOptions, 'itemStyle' | 'itemHoverStyle'>;

/** Unordered categories (platforms, top lists) cycle these in order. */
export const CATEGORICAL_COLORS = [
  'oklch(var(--chart-1))',
  'oklch(var(--chart-2))',
  'oklch(var(--chart-3))',
  'oklch(var(--chart-4))',
  'oklch(var(--chart-5))',
  'oklch(var(--chart-6))',
  'oklch(var(--chart-7))',
  'oklch(var(--chart-8))',
] as const;

export const MEDIA_TYPE_COLORS = {
  movie: 'oklch(var(--media-movie))',
  show: 'oklch(var(--media-show))',
  music: 'oklch(var(--media-music))',
} as const;

export const PLAYBACK_COLORS = {
  directPlay: 'oklch(var(--playback-direct))',
  directStream: 'oklch(var(--playback-copy))',
  audioTranscode: 'oklch(var(--playback-audio))',
  transcode: 'oklch(var(--playback-transcode))',
} as const;

/** Fill for stacked areas: light enough that the series below and the grid show through. */
export const STACKED_AREA_FILL_OPACITY = 0.25;

/** A bucket the range covers only part of is drawn at this opacity, so it does not read as a drop. */
export const PARTIAL_BUCKET_OPACITY = 0.45;

declare module 'highcharts' {
  interface PointOptionsObject {
    /** Column points draw at this opacity (ColumnSeries.pointAttribs); the typings leave it out. */
    opacity?: number;
  }
}

/** Donut segments separated by the card color, so adjacent ramp steps stay apart. */
export const PIE_SEGMENT_BORDER = { borderWidth: 2, borderColor: 'oklch(var(--card))' } as const;

const MEDIA_GROUP_SERIES = [
  { group: 'movie', labelKey: 'common:media.movie_plural', color: MEDIA_TYPE_COLORS.movie },
  { group: 'show', labelKey: 'common:media.tvShows', color: MEDIA_TYPE_COLORS.show },
  { group: 'music', labelKey: 'common:media.music', color: MEDIA_TYPE_COLORS.music },
] as const satisfies readonly { group: PlaysMediaGroup; labelKey: string; color: string }[];

export interface MediaGroupSeries {
  labelKey: (typeof MEDIA_GROUP_SERIES)[number]['labelKey'];
  color: string;
  data: [number, number][];
}

/**
 * One series per media group in movie, show, music order, summed across servers at each x and
 * zero-filled over every x the rows carry. `getY` picks the value summed, plays by default. A group
 * with no plays at any x is left out whatever is summed, so a count and a watch time series built
 * from the same rows hold the same groups.
 */
export function buildMediaGroupSeries<T extends { mediaType?: PlaysMediaGroup; count: number }>(
  rows: T[],
  getX: (row: T) => number,
  getY: (row: T) => number = (row) => row.count
): MediaGroupSeries[] {
  const xs = [...new Set(rows.map(getX))].sort((a, b) => a - b);
  return MEDIA_GROUP_SERIES.flatMap(({ group, labelKey, color }) => {
    const sums = new Map<number, number>();
    let played = false;
    for (const row of rows) {
      if (row.mediaType !== group) continue;
      const x = getX(row);
      sums.set(x, (sums.get(x) ?? 0) + getY(row));
      played ||= row.count > 0;
    }
    if (!played) return [];
    return [{ labelKey, color, data: xs.map((x): [number, number] => [x, sums.get(x) ?? 0]) }];
  });
}

/** One tooltip line: the series color, its name and the value. */
export function tooltipRow(point: Highcharts.Point, value: string | number | undefined = point.y) {
  return `<span style="color:${point.color}">●</span> ${point.series.name}: <b>${value}</b>`;
}

/** Shared-tooltip body: one colored line per series. */
export function sharedTooltipRows(points: Highcharts.Point[]): string {
  return points.map((p) => tooltipRow(p)).join('<br/>');
}

/** Shared-tooltip body for stacked series, closed by the stack total. */
export function stackedTooltipRows(points: Highcharts.Point[], totalLabel: string): string {
  const total = points.find((p) => p.total !== undefined)?.total ?? 0;
  return `${sharedTooltipRows(points)}<br/>${totalLabel}: <b>${total}</b>`;
}
