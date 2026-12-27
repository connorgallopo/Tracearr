import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { HoursByBitrate } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { formatHoursMinutes } from '@/lib/dateFormat';
import { formatNumber } from '@/lib/formatters';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  HOURS_Y_AXIS,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';

interface HoursByBitrateChartProps {
  hoursByBitrate: HoursByBitrate | undefined;
  isLoading?: boolean;
}

const HEIGHT = 250;
const FILL = { style: { position: 'absolute', inset: 0 } } as const;

/**
 * Hours the combined bitrate sat in each Mbps band over the range. As high as the card it is in.
 * Memoized, since pointing at a server in the list beside it does not change it.
 */
export const HoursByBitrateChart = memo(function HoursByBitrateChart({
  hoursByBitrate,
  isLoading,
}: HoursByBitrateChartProps) {
  const { t } = useTranslation(['common', 'pages']);

  const options = useMemo<Highcharts.Options | null>(() => {
    if (!hoursByBitrate || hoursByBitrate.bands.length === 0) return null;

    const { stepKbps, bands, streamingSeconds } = hoursByBitrate;
    const categories = bands.map(({ fromKbps }) =>
      t('pages:statsBandwidth.bandRange', {
        from: formatNumber(fromKbps / 1000),
        to: formatNumber((fromKbps + stepKbps) / 1000),
      })
    );

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'column' }),
      legend: { enabled: false },
      xAxis: {
        categories,
        title: { text: 'Mbps', style: AXIS_LABEL_STYLE },
        labels: { style: AXIS_LABEL_STYLE },
        lineColor: AXIS_LINE_COLOR,
        tickColor: AXIS_LINE_COLOR,
      },
      yAxis: {
        title: NO_TITLE,
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
        ...HOURS_Y_AXIS,
      },
      plotOptions: {
        column: { borderRadius: 4 },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        formatter: function () {
          const seconds = bands[this.index]?.seconds ?? 0;
          const share = streamingSeconds > 0 ? Math.round((seconds / streamingSeconds) * 100) : 0;
          return [
            `<b>${this.category} Mbps</b>`,
            formatHoursMinutes(seconds * 1000),
            t('pages:statsBandwidth.shareOfStreaming', { value: share }),
          ].join('<br/>');
        },
      },
      series: [
        {
          type: 'column',
          name: t('pages:statsBandwidth.hoursByBitrate'),
          color: 'oklch(var(--primary))',
          data: bands.map(({ seconds }) => seconds / 3600),
        },
      ],
    };
  }, [hoursByBitrate, t]);

  if (isLoading) {
    return <ChartSkeleton height={HEIGHT} />;
  }

  if (!options) {
    return <ChartEmpty height={HEIGHT} message={t('pages:statsBandwidth.noData')} />;
  }

  return (
    <div className="relative h-full" style={{ minHeight: HEIGHT }}>
      <HighchartsReact highcharts={Highcharts} options={options} containerProps={FILL} />
    </div>
  );
});
