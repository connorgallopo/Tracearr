import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { PlayStats, SeriesBucket, SeriesMeta } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import {
  formatHoursMinutes,
  formatKpiHours,
  formatSeriesBucket,
  formatWatchTime,
  parseChartDate,
} from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import type { ChartLink } from './chartLink';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  buildMediaGroupSeries,
  chartLang,
  HOVER_MARKER,
  LEGEND_MUTED,
  NO_TITLE,
  PARTIAL_BUCKET_OPACITY,
  rangeXAxis,
  STACKED_AREA_FILL_OPACITY,
  stackedTooltipRows,
  TOOLTIP_SURFACE,
  tooltipRow,
} from './chartUtils';

const HOUR_MS = 3_600_000;

/** A week or month total is one quantity, so it is a column; finer buckets stay an area. */
const COLUMN_BUCKETS: ReadonlySet<SeriesBucket> = new Set(['week', 'month']);

/**
 * A play paused across a bucket edge is counted in both buckets while its watch time goes to one,
 * so an average over the few plays of an hourly or 6-hour bucket would read short.
 */
const PER_PLAY_BUCKETS: ReadonlySet<SeriesBucket> = new Set(['day', 'week', 'month']);

// Zones take colors and no opacity, so the lighter segment mixes the color with transparent.
function faded(color: string, opacity: number): string {
  return `color-mix(in oklch, ${color} ${Math.round(opacity * 1000) / 10}%, transparent)`;
}

/** Zones along x that draw the segment into a marked first or last bucket lighter. */
function markedZones(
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

interface MediaTypeSeriesChartProps {
  /** Rows per bucket, server and media type; servers are added together inside each type. */
  data: PlayStats[] | undefined;
  meta: SeriesMeta | undefined;
  unit: 'plays' | 'hours';
  isLoading?: boolean;
  height?: number;
  /** Shows the hovered bucket and legend changes on the other charts of the same link. */
  link?: ChartLink;
}

/** Plays or watch hours over a range, stacked by media type, in the buckets the response names. */
export function MediaTypeSeriesChart({
  data,
  meta,
  unit,
  isLoading,
  height = 250,
  link,
}: MediaTypeSeriesChartProps) {
  const { t } = useTranslation(['common', 'pages']);

  const options = useMemo<Highcharts.Options | null>(() => {
    if (!data || !meta) return null;

    const getX = (row: PlayStats) => parseChartDate(row.date);
    const plays = buildMediaGroupSeries(data, getX);
    if (plays.length === 0) return null;
    const watchMs = buildMediaGroupSeries(data, getX, (row) => row.durationMs ?? 0);
    const playsAt = plays.map((group) => new Map(group.data));
    const watchMsAt = watchMs.map((group) => new Map(group.data));

    const xs = plays[0]?.data.map(([x]) => x) ?? [];
    const markedAt = (index: number): 'first' | 'last' | null => {
      if (index === 0 && meta.partial.first) return 'first';
      if (index === xs.length - 1 && meta.partial.last) return 'last';
      return null;
    };
    const bucketHeading = (x: number) => {
      const index = xs.indexOf(x);
      return formatSeriesBucket(x, meta, markedAt(index), xs[index + 1] ?? null, t);
    };

    const columns = COLUMN_BUCKETS.has(meta.bucket);
    const series = (unit === 'plays' ? plays : watchMs).map(
      (group): Highcharts.SeriesOptionsType => {
        const points = group.data.map(([x, y], index): Highcharts.PointOptionsObject => ({
          x,
          y: unit === 'hours' ? y / HOUR_MS : y,
          ...(columns && markedAt(index) !== null && { opacity: PARTIAL_BUCKET_OPACITY }),
        }));
        const common = { name: t(group.labelKey), color: group.color, data: points };
        return columns
          ? { type: 'column', ...common }
          : {
              type: 'area',
              ...common,
              zoneAxis: 'x',
              zones: markedZones(xs, meta.partial, group.color),
            };
      }
    );

    const perPlay = unit === 'hours' && PER_PLAY_BUCKETS.has(meta.bucket);
    const hoursRows = (points: Highcharts.Point[]) => {
      let totalMs = 0;
      const rows = points.map((point) => {
        const ms = watchMsAt[point.series.index]?.get(point.x) ?? 0;
        const count = playsAt[point.series.index]?.get(point.x) ?? 0;
        totalMs += ms;
        const row = tooltipRow(point, formatHoursMinutes(ms));
        if (!perPlay || count === 0) return row;
        const average = t('pages:activity.perPlay', { value: formatWatchTime(ms / count) });
        return `${row}<br/><span style="color:oklch(var(--muted-foreground))">\u00a0\u00a0\u00a0\u00a0${average}</span>`;
      });
      const total = t('pages:activity.totalHours', {
        value: `<b>${formatHoursMinutes(totalMs)}</b>`,
      });
      return `${rows.join('<br/>')}<br/>${total}`;
    };

    return {
      lang: chartLang(),
      ...baseChartOptions({
        type: columns ? 'column' : 'area',
        height,
        ...(link && {
          events: {
            load() {
              Highcharts.addEvent(this, 'destroy', link.register(this));
            },
          },
        }),
      }),
      legend: {
        enabled: plays.length >= 2,
        ...LEGEND_MUTED,
        ...(link && {
          events: {
            // Fires before the click toggles the series, so the new visibility is the opposite.
            itemClick({ legendItem }) {
              if ('name' in legendItem) {
                link.toggle(this.chart, legendItem.name, !legendItem.visible);
              }
            },
          },
        }),
      },
      xAxis: rangeXAxis(),
      yAxis: {
        title: NO_TITLE,
        labels: {
          style: AXIS_LABEL_STYLE,
          ...(unit === 'hours' && {
            formatter() {
              return formatKpiHours(Number(this.value) * HOUR_MS);
            },
          }),
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
        // Labels print whole hours, so a half-hour tick would repeat its neighbor's label.
        ...(unit === 'hours' && { allowDecimals: false }),
      },
      plotOptions: {
        series: {
          stacking: 'normal',
          ...(link && {
            point: {
              events: {
                mouseOver() {
                  link.hover(this.series.chart, this.x);
                },
                mouseOut() {
                  // Highcharts also fires this when the pointer crosses into another series
                  // at the same bucket, and then hovers that series; only a pointer that left
                  // the plot leaves no series hovered once the event has run.
                  const { chart } = this.series;
                  queueMicrotask(() => {
                    if (!chart.hoverSeries) link.hover(chart, null);
                  });
                },
              },
            },
          }),
        },
        area: {
          marker: HOVER_MARKER,
          lineWidth: 2,
          fillOpacity: STACKED_AREA_FILL_OPACITY,
        },
        column: {
          borderRadius: 4,
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        formatter: function () {
          const points = this.points ?? [];
          const rows =
            unit === 'plays'
              ? stackedTooltipRows(points, t('pages:history.totalPlays'))
              : hoursRows(points);
          return `<b>${bucketHeading(this.x)}</b><br/>${rows}`;
        },
      },
      series,
    };
  }, [data, meta, unit, height, link, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!options) {
    return <ChartEmpty height={height} message={t('empty.noPlayData')} />;
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
