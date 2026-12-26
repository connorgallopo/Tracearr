import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { RangeSeriesPoint } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { formatBucketDate, parseChartDate } from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  HOVER_MARKER,
  LEGEND_MUTED,
  NO_TITLE,
  rangeTimeAxis,
  sharedTooltipRows,
  TOOLTIP_SURFACE,
} from './chartUtils';

export interface PlaysComparison {
  name: string;
  data: RangeSeriesPoint[];
  color?: string;
  dashStyle?: 'Solid' | 'ShortDash';
}

const NO_COMPARISONS: PlaysComparison[] = [];

/** The prior range laid over the current one bucket by bucket, so the two read side by side. */
export function priorRangeComparison(
  name: string,
  prior: RangeSeriesPoint[],
  current: RangeSeriesPoint[]
): PlaysComparison {
  return {
    name,
    // Equal windows can floor to one extra prior bucket, which has no slot to sit in.
    data: prior.flatMap((point, index) => {
      const slot = current[index];
      return slot ? [{ date: slot.date, count: point.count }] : [];
    }),
    color: 'oklch(var(--muted-foreground))',
    dashStyle: 'ShortDash',
  };
}

interface PlaysChartProps {
  data: RangeSeriesPoint[] | undefined;
  isLoading?: boolean;
  height?: number;
  period?: 'day' | 'week' | 'month' | 'year' | 'all' | 'custom';
  /** Extra line series drawn over the area, e.g. a prior range. */
  comparisons?: PlaysComparison[];
}

export function PlaysChart({
  data,
  isLoading,
  height = 200,
  period = 'month',
  comparisons = NO_COMPARISONS,
}: PlaysChartProps) {
  const { t } = useTranslation(['common', 'pages']);

  const options = useMemo<Highcharts.Options>(() => {
    if (!data || data.length === 0) {
      return {};
    }

    const formatTooltipDate = (x: number): string =>
      formatBucketDate(x, period, (date) => t('labels.weekOf', { date }));

    const yAxisBase: Highcharts.YAxisOptions = {
      title: NO_TITLE,
      labels: {
        style: AXIS_LABEL_STYLE,
      },
      gridLineColor: AXIS_LINE_COLOR,
      min: 0,
    };

    const comparisonSeries = comparisons.map((comparison): Highcharts.SeriesLineOptions => ({
      type: 'line',
      name: comparison.name,
      color: comparison.color,
      dashStyle: comparison.dashStyle ?? 'Solid',
      lineWidth: 1.5,
      marker: { enabled: false },
      data: comparison.data.map((d) => [parseChartDate(d.date), d.count]),
    }));
    const compared = comparisons.length > 0;
    const series: Highcharts.SeriesOptionsType[] = [
      {
        type: 'area',
        name: t('labels.plays'),
        data: data.map((d) => [parseChartDate(d.date), d.count]),
      },
      ...comparisonSeries,
    ];
    const area: Highcharts.PlotAreaOptions = {
      fillColor: {
        linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
        stops: [
          [0, 'oklch(var(--primary) / 0.3)'],
          [1, 'oklch(var(--primary) / 0.05)'],
        ],
      },
      marker: HOVER_MARKER,
      lineWidth: 2,
      lineColor: 'oklch(var(--primary))',
      states: {
        hover: {
          lineWidth: 2,
        },
      },
      threshold: null,
    };
    const tooltip: Pick<Highcharts.TooltipOptions, 'shared' | 'formatter'> = {
      shared: compared,
      formatter: function () {
        const dateStr = formatTooltipDate(this.x);
        if (compared) return `<b>${dateStr}</b><br/>${sharedTooltipRows(this.points ?? [])}`;
        return `<b>${dateStr}</b><br/>${t('labels.plays')}: ${this.y}`;
      },
    };

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'area', height }),
      legend: {
        enabled: compared,
        ...LEGEND_MUTED,
      },
      ...rangeTimeAxis(),
      yAxis: yAxisBase,
      plotOptions: { area },
      tooltip: { ...TOOLTIP_SURFACE, ...tooltip },
      series,
    };
  }, [data, height, period, comparisons, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!data || data.length === 0) {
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
