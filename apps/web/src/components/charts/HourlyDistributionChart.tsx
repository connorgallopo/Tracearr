import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { HourlyDistribution } from '@tracearr/shared';
import { formatHourOfDay } from '@/lib/dateFormat';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { Clock } from 'lucide-react';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';

interface HourlyDistributionChartProps {
  data: HourlyDistribution[] | undefined;
  isLoading?: boolean;
  height?: number;
}

export function HourlyDistributionChart({
  data,
  isLoading,
  height = 250,
}: HourlyDistributionChartProps) {
  const { t } = useTranslation('pages');
  const options = useMemo<Highcharts.Options>(() => {
    if (!data || data.length === 0) {
      return {};
    }

    return {
      ...baseChartOptions({ type: 'column', height }),
      legend: {
        enabled: false,
      },
      xAxis: {
        categories: data.map((d) => formatHourOfDay(d.hour)),
        labels: {
          rotation: -45,
          style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
        },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
      },
      yAxis: {
        title: {
          text: t('library.charts.hourly.watches'),
          style: {
            color: 'oklch(var(--muted-foreground))',
          },
        },
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        column: {
          borderRadius: 2,
          color: 'oklch(var(--primary))',
          pointPadding: 0.1,
          groupPadding: 0.1,
          states: {
            hover: {
              color: 'oklch(var(--primary) / 0.8)',
            },
          },
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        formatter: function () {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const label = (this as any).point?.category || this.x;
          return `<b>${label}</b><br/>${t('library.charts.watchesValue', { count: this.y ?? 0 })}`;
        },
      },
      series: [
        {
          type: 'column',
          name: t('library.charts.hourly.watches'),
          data: data.map((d) => d.watchCount),
        },
      ],
      responsive: {
        rules: [
          {
            condition: {
              maxWidth: 400,
            },
            chartOptions: {
              xAxis: {
                labels: {
                  rotation: -60,
                },
              },
              yAxis: {
                title: NO_TITLE,
              },
            },
          },
        ],
      },
    };
  }, [data, height, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!data || data.length === 0) {
    return (
      <EmptyState
        icon={Clock}
        title={t('library.charts.hourly.empty.title')}
        description={t('library.charts.hourly.empty.description')}
      />
    );
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
