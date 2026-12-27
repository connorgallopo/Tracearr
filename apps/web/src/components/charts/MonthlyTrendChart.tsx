import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { PatternsResponse, TrendBucket } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { TrendingUp } from 'lucide-react';
import {
  axisDateTimeLabelFormats,
  formatTrendDate,
  parseChartDate,
  toIsoDate,
} from '@/lib/dateFormat';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  markedBucket,
  markedZones,
  NO_TITLE,
  numberTick,
  TOOLTIP_SURFACE,
} from './chartUtils';

const DAY_MS = 86_400_000;
const COLOR = 'oklch(var(--primary))';
const MIN_TICK_INTERVAL: Record<TrendBucket, number> = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 28 * DAY_MS,
};

const isEmpty = (trend: PatternsResponse['trend'] | undefined) =>
  !trend || trend.points.every((p) => p.watchCount === 0);

interface MonthlyTrendChartProps {
  trend: PatternsResponse['trend'] | undefined;
  isLoading?: boolean;
  height?: number;
}

export function MonthlyTrendChart({ trend, isLoading, height = 250 }: MonthlyTrendChartProps) {
  const { t } = useTranslation(['pages', 'common']);
  const options = useMemo<Highcharts.Options>(() => {
    if (!trend || isEmpty(trend)) {
      return {};
    }
    const { bucket, points, partial } = trend;
    const xs = points.map((point) => parseChartDate(point.start));
    const isUnfinished = (index: number) => markedBucket(index, xs.length, partial) === 'last';

    return {
      ...baseChartOptions({ type: 'line', height }),
      lang: chartLang(),
      legend: {
        enabled: false,
      },
      xAxis: {
        type: 'datetime',
        tickPixelInterval: 100,
        minTickInterval: MIN_TICK_INTERVAL[bucket],
        dateTimeLabelFormats: axisDateTimeLabelFormats(),
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
        startOnTick: false,
        endOnTick: false,
      },
      yAxis: {
        title: {
          text: t('library.charts.monthly.watchCount'),
          style: {
            color: 'oklch(var(--muted-foreground))',
          },
        },
        labels: {
          style: AXIS_LABEL_STYLE,
          formatter: numberTick,
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        line: {
          marker: {
            enabled: true,
            radius: 3,
          },
          states: {
            hover: {
              lineWidth: 3,
            },
          },
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        formatter: function () {
          const watches = t('library.charts.watchesValue', { count: this.y ?? 0 });
          const day = formatTrendDate(toIsoDate(new Date(this.x)), bucket);
          const heading = isUnfinished(this.index) ? `${day} ${t('common:labels.soFar')}` : day;
          return `<b>${heading}</b><br/>${watches}`;
        },
      },
      series: [
        {
          type: 'line',
          name: t('library.charts.monthly.watchCount'),
          color: COLOR,
          zoneAxis: 'x',
          zones: markedZones(xs, partial, COLOR),
          data: points.map((point, index) => ({
            x: xs[index],
            y: point.watchCount,
            // The lighter line starts at this point, which is a whole one itself
            ...(isUnfinished(index + 1) && { marker: { fillColor: COLOR } }),
          })),
        },
      ],
      responsive: {
        rules: [
          {
            condition: {
              maxWidth: 400,
            },
            chartOptions: {
              yAxis: {
                title: NO_TITLE,
              },
            },
          },
        ],
      },
    };
  }, [trend, height, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (isEmpty(trend)) {
    return <EmptyState icon={TrendingUp} title={t('common:empty.nothingPlayedInRange')} />;
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
