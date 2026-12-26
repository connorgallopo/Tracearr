import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import {
  PLAYBACK_DECISION_LABEL_KEYS,
  type ConcurrentStreamsPoint,
  type SeriesMeta,
} from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { parseChartDate } from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  HOVER_MARKER,
  LEGEND_MUTED,
  markedZones,
  NO_TITLE,
  PLAYBACK_COLORS,
  rangeTimeAxis,
  seriesBucketHeading,
  STACKED_AREA_FILL_OPACITY,
  TOOLTIP_SURFACE,
} from './chartUtils';

interface ConcurrentChartProps {
  data: ConcurrentStreamsPoint[] | undefined;
  meta: SeriesMeta | undefined;
  isLoading?: boolean;
  height?: number;
}

export function ConcurrentChart({ data, meta, isLoading, height = 250 }: ConcurrentChartProps) {
  const { t } = useTranslation(['common', 'pages']);
  const options = useMemo<Highcharts.Options | null>(() => {
    if (!data || !meta || data.every((d) => d.total === 0)) return null;

    const xs = data.map((d) => parseChartDate(d.hour));
    const stack = (
      labelKey: (typeof PLAYBACK_DECISION_LABEL_KEYS)[keyof typeof PLAYBACK_DECISION_LABEL_KEYS],
      color: string,
      value: (d: ConcurrentStreamsPoint) => number
    ): Highcharts.SeriesOptionsType => ({
      type: 'area',
      name: t(labelKey),
      color,
      data: data.map((d) => [parseChartDate(d.hour), value(d)]),
      zoneAxis: 'x',
      zones: markedZones(xs, meta.partial, color),
    });

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'area', height }),
      legend: {
        enabled: true,
        align: 'right',
        verticalAlign: 'top',
        floating: false,
        itemStyle: { ...LEGEND_MUTED.itemStyle, fontWeight: 'normal', fontSize: '12px' },
        itemHoverStyle: LEGEND_MUTED.itemHoverStyle,
      },
      ...rangeTimeAxis(),
      yAxis: {
        title: NO_TITLE,
        labels: {
          style: AXIS_LABEL_STYLE,
        },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
        allowDecimals: false,
      },
      plotOptions: {
        area: {
          stacking: 'normal',
          marker: HOVER_MARKER,
          lineWidth: 2,
          fillOpacity: STACKED_AREA_FILL_OPACITY,
          states: {
            hover: {
              lineWidth: 2,
            },
          },
          threshold: null,
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        formatter: function () {
          const points = this.points || [];
          let html = `<b>${seriesBucketHeading(this.x, xs, meta, t)}</b>`;

          let total = 0;
          points.forEach((point) => {
            total += point.y || 0;
            html += `<br/><span style="color:${point.color}">●</span> ${point.series.name}: ${point.y}`;
          });
          html += `<br/><b>${t('pages:activity.peakConcurrent', { value: total })}</b>`;

          return html;
        },
      },
      series: [
        stack(PLAYBACK_DECISION_LABEL_KEYS.directplay, PLAYBACK_COLORS.directPlay, (d) => d.direct),
        stack(
          PLAYBACK_DECISION_LABEL_KEYS.copy,
          PLAYBACK_COLORS.directStream,
          (d) => d.directStream
        ),
        stack(
          PLAYBACK_DECISION_LABEL_KEYS.audio_transcode,
          PLAYBACK_COLORS.audioTranscode,
          (d) => d.audioTranscode
        ),
        stack(
          PLAYBACK_DECISION_LABEL_KEYS.transcode,
          PLAYBACK_COLORS.transcode,
          (d) => d.transcode - d.audioTranscode
        ),
      ],
      responsive: {
        rules: [
          {
            condition: {
              maxWidth: 400,
            },
            chartOptions: {
              legend: {
                align: 'center',
                verticalAlign: 'bottom',
              },
            },
          },
        ],
      },
    };
  }, [data, meta, height, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!options) {
    return <ChartEmpty height={height} message={t('pages:activity.noConcurrentData')} />;
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
