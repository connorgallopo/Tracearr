import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { DayOfWeekStats } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { orderedWeekdays, weekdayName } from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  buildMediaGroupSeries,
  LEGEND_MUTED,
  NO_TITLE,
  stackedTooltipRows,
  TOOLTIP_SURFACE,
} from './chartUtils';

interface DayOfWeekChartProps {
  /** Rows carrying a mediaType stack movies, shows and music per day. */
  data: DayOfWeekStats[] | undefined;
  isLoading?: boolean;
  height?: number;
}

export function DayOfWeekChart({ data, isLoading, height = 250 }: DayOfWeekChartProps) {
  const { t } = useTranslation(['common', 'pages']);

  const options = useMemo<Highcharts.Options | null>(() => {
    if (!data || data.length === 0) {
      return {};
    }

    const days = orderedWeekdays();
    const dayIndex = new Map(days.map((day, index) => [day, index]));
    const stacked = data.some((d) => d.mediaType !== undefined);
    const groups = stacked ? buildMediaGroupSeries(data, (d) => dayIndex.get(d.day) ?? d.day) : [];
    if (stacked && groups.length === 0) return null;

    return {
      ...baseChartOptions({ type: 'column', height }),
      legend: {
        enabled: groups.length >= 2,
        ...LEGEND_MUTED,
      },
      xAxis: {
        categories: days.map((day) => weekdayName(day, 'short')),
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
      },
      yAxis: {
        title: NO_TITLE,
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        column: stacked
          ? { borderRadius: 4, stacking: 'normal' }
          : {
              borderRadius: 4,
              color: 'oklch(var(--primary))',
              states: {
                hover: {
                  color: 'oklch(var(--primary) / 0.8)',
                },
              },
            },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: stacked,
        formatter: function () {
          if (stacked) {
            const rows = stackedTooltipRows(this.points ?? [], t('pages:history.totalPlays'));
            return `<b>${this.category}</b><br/>${rows}`;
          }
          return `<b>${this.category}</b><br/>${t('labels.plays')}: ${this.y}`;
        },
      },
      series: stacked
        ? groups.map((group): Highcharts.SeriesColumnOptions => ({
            type: 'column',
            name: t(group.labelKey),
            color: group.color,
            stacking: 'normal',
            data: group.data,
          }))
        : [
            {
              type: 'column',
              name: t('labels.plays'),
              data: days.map((day) => data.find((d) => d.day === day)?.count ?? 0),
            },
          ],
    };
  }, [data, height, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!data || data.length === 0 || !options) {
    return <ChartEmpty height={height} message={t('empty.noData')} />;
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
