import type Highcharts from 'highcharts';
import type { TFunction } from 'i18next';
import type { PlaysMediaGroup, SeriesMeta, Server } from '@tracearr/shared';
import {
  axisDateTimeLabelFormats,
  browserTimeZone,
  formatKpiHours,
  formatSeriesBucket,
  getFormatLocale,
  HOUR_MS,
} from '@/lib/dateFormat';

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
  // Lines per server are drawn over each other, never stacked into a total.
  const stacking = opts?.stacking ?? (type === 'line' ? undefined : 'normal');
  const { xs, yAxis } = opts ?? {};

  return servers.map((server) => {
    const points = rows.filter((r) => r.serverId === server.id).map(getPoint);
    const valueAt = new Map(points);
    const data = xs ? xs.map((x) => valueAt.get(x) ?? null) : points.sort((a, b) => a[0] - b[0]);

    return {
      type,
      name: server.name,
      color: server.color ?? undefined,
      ...(stacking && { stacking }),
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

/** Container props that name a chart for screen readers, which cannot read the drawing itself. */
export function namedChart(label: string) {
  return { role: 'img', 'aria-label': label, style: { width: '100%', height: '100%' } };
}

/** The same for a chart that shares its box with something below it, which 100% would push out. */
export function namedChartAbove(label: string) {
  return { ...namedChart(label), style: { width: '100%' } };
}

/** Popover colors for a tooltip; a chart spreads this and adds its own formatter. */
export const TOOLTIP_SURFACE: Highcharts.TooltipOptions = {
  backgroundColor: 'oklch(var(--popover))',
  borderColor: 'oklch(var(--border))',
  style: { color: 'oklch(var(--popover-foreground))' },
};

export const AXIS_LABEL_STYLE: Highcharts.CSSObject = { color: 'oklch(var(--muted-foreground))' };

export const AXIS_LINE_COLOR = 'oklch(var(--border))';

/**
 * The time axis of a series over a range, with hours in its labels for hourly buckets. Its zone
 * is the one requests send, so ticks fall on the midnights and hours the buckets start at.
 */
export function rangeTimeAxis(): Pick<Highcharts.Options, 'time' | 'xAxis'> {
  return {
    time: { timezone: browserTimeZone() },
    xAxis: {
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
    },
  };
}

/** Labels an axis with separators at any size: 2,000. */
export const numberTick: Highcharts.AxisLabelsFormatterCallbackFunction = function () {
  return Number(this.value).toLocaleString();
};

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

/** Unordered categories, such as platforms, cycle these in order. */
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

/** Fill under a line that fades toward the axis. `token` is the color's variable, such as --primary. */
export function fadingFill(token: string): Highcharts.GradientColorObject {
  return {
    linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
    stops: [
      [0, `oklch(var(${token}) / 0.3)`],
      [1, `oklch(var(${token}) / 0.05)`],
    ],
  };
}

/** Fill for stacked areas: light enough that the series below and the grid show through. */
export const STACKED_AREA_FILL_OPACITY = 0.25;

/** A bucket the range covers only part of is drawn at this opacity, so it does not read as a drop. */
export const PARTIAL_BUCKET_OPACITY = 0.45;

// Zones take colors and no opacity, so the lighter segment mixes the color with transparent.
function faded(color: string, opacity: number): string {
  return `color-mix(in oklch, ${color} ${Math.round(opacity * 1000) / 10}%, transparent)`;
}

/**
 * Zones along x that draw the segment into a marked first or last bucket of a line or area
 * lighter; point opacity only reaches columns. The series needs `zoneAxis: 'x'`.
 */
export function markedZones(
  xs: number[],
  partial: SeriesMeta['partial'],
  color: string
): Highcharts.SeriesZonesOptionsObject[] {
  const second = xs[1];
  const secondLast = xs[xs.length - 2];
  if ((!partial.first && !partial.last) || second === undefined || secondLast === undefined) {
    return [];
  }
  const light = {
    color: faded(color, PARTIAL_BUCKET_OPACITY),
    // A zone's fillColor is drawn opaque, so it carries the area's own fill opacity too.
    fillColor: faded(color, PARTIAL_BUCKET_OPACITY * STACKED_AREA_FILL_OPACITY),
  };
  if (partial.first && partial.last && secondLast < second) return [light];
  return [
    ...(partial.first ? [{ value: second, ...light }] : []),
    ...(partial.last ? [{ value: secondLast }, light] : [{}]),
  ];
}

/** A y-axis of hours, labeled in whole hours. */
export const HOURS_Y_AXIS = {
  labels: {
    style: AXIS_LABEL_STYLE,
    formatter() {
      return formatKpiHours(Number(this.value) * HOUR_MS);
    },
  },
  // Labels print whole hours, so a half-hour tick would repeat its neighbor's label.
  allowDecimals: false,
} satisfies Highcharts.YAxisOptions;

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

/** One tooltip line: a dot in the color, the name and the value. */
export function tooltipLine(
  color: Highcharts.Point['color'],
  name: string,
  value: string | number | undefined
): string {
  return `<span style="color:${color}">●</span> ${name}: <b>${value}</b>`;
}

export function tooltipRow(point: Highcharts.Point, value: string | number | undefined = point.y) {
  return tooltipLine(point.color, point.series.name, value);
}

/** A muted, indented line under a tooltip row, for detail about that row. */
export function tooltipDetail(text: string): string {
  return `<span style="color:oklch(var(--muted-foreground))">\u00a0\u00a0\u00a0\u00a0${text}</span>`;
}

/** Whether the bucket at `index` of `count` is the first or last one the range covers only part of. */
export function markedBucket(
  index: number,
  count: number,
  partial: SeriesMeta['partial']
): 'first' | 'last' | null {
  if (index === 0 && partial.first) return 'first';
  if (index === count - 1 && partial.last) return 'last';
  return null;
}

/** Tooltip heading for the bucket at `x` of a range series whose buckets start at `xs`. */
export function seriesBucketHeading(
  x: number,
  xs: number[],
  meta: SeriesMeta,
  t: TFunction<['common', 'pages']>
): string {
  const index = xs.indexOf(x);
  return formatSeriesBucket(
    x,
    meta,
    markedBucket(index, xs.length, meta.partial),
    xs[index + 1] ?? null,
    t
  );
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
