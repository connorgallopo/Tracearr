import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts/highcharts-more';
import { HighchartsReact } from 'highcharts-react-official';
import { TIME_MS, type LibraryStorageResponse } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import { axisDateTimeLabelFormats, formatDate } from '@/lib/dateFormat';
import { TrendingUp } from 'lucide-react';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  fadingFill,
  HOVER_MARKER,
  LEGEND_MUTED,
  namedChart,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';
import { byteUnit, forecastDays, storageForecast, type StoragePeriod } from './storageForecast';

interface StoragePredictionChartProps {
  /** Names the chart for screen readers. */
  label: string;
  data: LibraryStorageResponse | undefined;
  isLoading?: boolean;
  height?: number;
  /** Time period for determining prediction range. 'all' hides predictions. */
  period?: StoragePeriod;
  /** Whether to show predictions. When false, historical takes full chart. */
  showPredictions?: boolean;
}

/**
 * Convert bytes string to a number in the specified unit.
 */
function bytesToUnit(bytes: string, divisor: number): number {
  return Number(BigInt(bytes)) / divisor;
}

export function StoragePredictionChart({
  label,
  data,
  isLoading,
  height = 300,
  period = 'month',
  showPredictions: showPredictionsProp = true,
}: StoragePredictionChartProps) {
  const { t } = useTranslation('pages');
  const options = useMemo<Highcharts.Options>(() => {
    if (!data?.history || data.history.length === 0) {
      return {};
    }

    const showPredictions = showPredictionsProp && forecastDays(period) > 0;

    // Find max value to determine best unit for display
    const maxHistorical = Math.max(...data.history.map((d) => Number(BigInt(d.totalSizeBytes))));

    // Only consider predictions for max if we're showing them
    let maxPrediction = maxHistorical;
    if (showPredictions && data.predictions.day365) {
      maxPrediction = Number(BigInt(data.predictions.day365.max));
    } else if (showPredictions && data.predictions.day90) {
      maxPrediction = Number(BigInt(data.predictions.day90.max));
    } else if (showPredictions && data.predictions.day30) {
      maxPrediction = Number(BigInt(data.predictions.day30.max));
    }

    const maxValue = Math.max(maxHistorical, maxPrediction);
    const { unit: unitLabel, divisor } = byteUnit(maxValue);

    // Convert historical data to chosen unit
    const historicalData = data.history.map((d) => ({
      x: new Date(d.day).getTime(),
      y: bytesToUnit(d.totalSizeBytes, divisor),
    }));

    const lastHistoricalPoint = historicalData[historicalData.length - 1];
    if (!lastHistoricalPoint) {
      return {};
    }
    const lastHistoricalDate = lastHistoricalPoint.x;

    const predictionPoints = (showPredictions ? storageForecast(data, period) : []).map(
      ({ daysOut, bytes, low, high }) => ({
        x: lastHistoricalDate + daysOut * TIME_MS.DAY,
        y: bytes / divisor,
        low: low / divisor,
        high: high / divisor,
      })
    );
    // The prediction line starts from the last historical point
    const predictionLineData: [number, number][] = [
      [lastHistoricalDate, lastHistoricalPoint.y],
      ...predictionPoints.map(({ x, y }): [number, number] => [x, y]),
    ];

    // Build arearange data for confidence bands
    const confidenceBandData: [number, number, number][] = predictionPoints.map((p) => [
      p.x,
      p.low,
      p.high,
    ]);

    // Series array
    const series: Highcharts.SeriesOptionsType[] = [
      {
        type: 'area',
        name: t('library.charts.storage.historical'),
        data: historicalData,
        fillColor: fadingFill('--primary'),
        lineColor: 'oklch(var(--primary))',
        lineWidth: 2,
        marker: HOVER_MARKER,
      },
    ];

    // Add prediction series only if we have predictions
    if (predictionPoints.length > 0) {
      series.push({
        type: 'line',
        name: t('library.charts.storage.prediction'),
        data: predictionLineData,
        color: 'oklch(var(--chart-2))',
        dashStyle: 'ShortDash',
        lineWidth: 2,
        marker: {
          enabled: true,
          radius: 4,
        },
      });

      series.push({
        type: 'arearange',
        name: t('library.storage.confidence'),
        data: confidenceBandData,
        color: 'oklch(var(--chart-2))',
        fillOpacity: 0.15,
        lineWidth: 0,
        linkedTo: ':previous',
        marker: {
          enabled: false,
        },
      });
    }

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'area', height }),
      legend: {
        enabled: predictionPoints.length > 0,
        align: 'right',
        verticalAlign: 'top',
        floating: false,
        itemStyle: { ...LEGEND_MUTED.itemStyle, fontWeight: 'normal', fontSize: '12px' },
        itemHoverStyle: LEGEND_MUTED.itemHoverStyle,
      },
      xAxis: {
        type: 'datetime',
        dateTimeLabelFormats: axisDateTimeLabelFormats(),
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
        plotLines:
          predictionPoints.length > 0
            ? [
                {
                  color: 'oklch(var(--border))',
                  width: 1,
                  value: lastHistoricalDate,
                  dashStyle: 'Dash',
                  label: {
                    text: t('library.charts.storage.now'),
                    style: {
                      color: 'oklch(var(--muted-foreground))',
                      fontSize: '12px',
                    },
                    verticalAlign: 'top',
                    y: 12,
                  },
                },
              ]
            : [],
      },
      yAxis: {
        title: {
          text: t('library.charts.storage.axis', { unit: unitLabel }),
          style: {
            color: 'oklch(var(--muted-foreground))',
          },
        },
        labels: {
          style: AXIS_LABEL_STYLE,
          formatter: function () {
            return `${this.value?.toLocaleString()} ${unitLabel}`;
          },
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        formatter: function () {
          // Every point is the UTC midnight of its day, the predicted ones included
          const dateStr = formatDate(this.x, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            timeZone: 'UTC',
          });

          let html = `<b>${dateStr}</b>`;
          const points = this.points || [];

          for (const point of points) {
            if (point.series.type === 'arearange') {
              // Show range for confidence band - access low/high from the point
              const rangePoint = point as unknown as { low: number; high: number; color: string };
              const range = t('library.charts.storage.range', {
                low: rangePoint.low?.toFixed(1),
                high: rangePoint.high?.toFixed(1),
                unit: unitLabel,
              });
              html += `<br/><span style="color:${point.color}">●</span> ${range}`;
            } else {
              html += `<br/><span style="color:${point.color}">●</span> ${point.series.name}: ${point.y?.toFixed(1)} ${unitLabel}`;
            }
          }
          return html;
        },
      },
      plotOptions: {
        area: {
          threshold: null,
        },
      },
      series,
      responsive: {
        rules: [
          {
            condition: {
              maxWidth: 400,
            },
            chartOptions: {
              legend: {
                floating: false,
                align: 'center',
                verticalAlign: 'bottom',
              },
              yAxis: {
                title: NO_TITLE,
              },
            },
          },
        ],
      },
    };
  }, [data, height, period, showPredictionsProp, t]);

  // Highcharts updates the chart whenever this is a new object
  const containerProps = useMemo(() => namedChart(label), [label]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!data?.history || data.history.length === 0) {
    return (
      <EmptyState
        icon={TrendingUp}
        title={t('library.charts.storage.empty.title')}
        description={t('library.charts.storage.empty.description')}
      />
    );
  }

  return (
    <HighchartsReact highcharts={Highcharts} options={options} containerProps={containerProps} />
  );
}
