import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { PlaybackHoursPoint, SeriesBucket, SeriesMeta } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { useIsNarrow } from '@/hooks/useIsNarrow';
import { formatHoursMinutes, HOUR_MS, parseChartDate } from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  HOURS_Y_AXIS,
  LEGEND_MUTED,
  markedBucket,
  namedChart,
  NO_TITLE,
  PARTIAL_BUCKET_OPACITY,
  PLAYBACK_COLORS,
  rangeTimeAxis,
  seriesBucketHeading,
  TOOLTIP_SURFACE,
  tooltipRow,
} from './chartUtils';

const HEIGHT = 250;
/** On a phone the legend takes more than one line. */
const NARROW_HEIGHT = 300;

/** From the axis up. */
const PARTS = [
  { field: 'videoMs', labelKey: 'pages:devices.hours.video', color: PLAYBACK_COLORS.transcode },
  {
    field: 'audioOnlyMs',
    labelKey: 'pages:devices.hours.audioOnly',
    color: PLAYBACK_COLORS.audioTranscode,
  },
  {
    field: 'eitherMs',
    labelKey: 'pages:devices.hours.either',
    color: PLAYBACK_COLORS.eitherTranscode,
  },
  {
    field: 'otherMs',
    labelKey: 'pages:devices.hours.notTranscoded',
    color: 'oklch(var(--muted-foreground) / 0.28)',
  },
] as const;

const NAME_KEYS = {
  hour: 'pages:devices.hours.short',
  '6hours': 'pages:devices.hours.short',
  day: 'pages:devices.hours.day',
  week: 'pages:devices.hours.week',
  month: 'pages:devices.hours.month',
} as const satisfies Record<SeriesBucket, string>;

/** The chart's name, which says how long a bucket is once that is known. */
export function playbackHoursNameKey(bucket: SeriesBucket | undefined) {
  return bucket ? NAME_KEYS[bucket] : 'pages:devices.hours.short';
}

interface PlaybackHoursChartProps {
  data: PlaybackHoursPoint[] | undefined;
  meta: SeriesMeta | undefined;
  isLoading?: boolean;
}

/** Hours played over a range, stacked by what was transcoded, in the buckets the response names. */
export function PlaybackHoursChart({ data, meta, isLoading }: PlaybackHoursChartProps) {
  const { t } = useTranslation(['common', 'pages']);
  const container = useRef<HTMLDivElement>(null);
  const height = useIsNarrow(container) ? NARROW_HEIGHT : HEIGHT;
  const name = t(playbackHoursNameKey(meta?.bucket));
  const containerProps = useMemo(() => namedChart(name), [name]);

  const options = useMemo<Highcharts.Options | null>(() => {
    if (!data?.length || !meta) return null;

    // Only some imports have such transcodes, and nobody else needs the entry in the legend
    const parts = PARTS.filter(
      ({ field }) => field !== 'eitherMs' || data.some(({ eitherMs }) => eitherMs > 0)
    );
    const xs = data.map(({ date }) => parseChartDate(date));
    const { time, xAxis } = rangeTimeAxis();

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'column', height, spacingBottom: 0 }),
      legend: { ...LEGEND_MUTED, alignColumns: false },
      time,
      xAxis: {
        ...(xAxis as Highcharts.XAxisOptions),
        // One bucket alone leaves the axis no span to choose its labels by
        minTickInterval: HOUR_MS,
        // Every week has its label where there is room, and none is labeled with a month
        ...(meta.bucket === 'week' && { tickPixelInterval: 70, units: [['week', [1, 2, 4, 8]]] }),
      },
      yAxis: {
        title: NO_TITLE,
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
        reversedStacks: false,
        ...HOURS_Y_AXIS,
      },
      plotOptions: {
        column: {
          stacking: 'normal',
          borderWidth: 0,
          borderRadius: 3,
          pointPadding: 0.12,
          groupPadding: 0.05,
          maxPointWidth: 72,
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        formatter: function () {
          const bucket = data[xs.indexOf(this.x)];
          let totalMs = 0;
          const rows = (this.points ?? []).map((point) => {
            const part = parts[point.series.index];
            const ms = (part && bucket?.[part.field]) ?? 0;
            totalMs += ms;
            return tooltipRow(point, formatHoursMinutes(ms));
          });
          return [
            `<b>${seriesBucketHeading(this.x, xs, meta, t)}</b>`,
            ...rows,
            t('pages:activity.totalHours', { value: `<b>${formatHoursMinutes(totalMs)}</b>` }),
          ].join('<br/>');
        },
      },
      series: parts.map(({ field, labelKey, color }) => ({
        type: 'column',
        name: t(labelKey),
        color,
        data: data.map((bucket, index) => ({
          x: xs[index],
          y: bucket[field] / HOUR_MS,
          ...(markedBucket(index, xs.length, meta.partial) && { opacity: PARTIAL_BUCKET_OPACITY }),
        })),
      })),
    };
  }, [data, height, meta, t]);

  return (
    <div ref={container}>
      {isLoading ? (
        <ChartSkeleton height={height} />
      ) : options ? (
        <HighchartsReact
          highcharts={Highcharts}
          options={options}
          containerProps={containerProps}
        />
      ) : (
        <ChartEmpty height={height} message={t('empty.noPlayData')} />
      )}
    </div>
  );
}
