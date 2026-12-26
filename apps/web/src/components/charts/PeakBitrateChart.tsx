import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { BandwidthPeakResponse, PeakBitratePoint, SeriesMeta, Server } from '@tracearr/shared';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { dateLabel, parseChartDate } from '@/lib/dateFormat';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  buildPerServerSeries,
  CATEGORICAL_COLORS,
  chartLang,
  HOVER_MARKER,
  LEGEND_MUTED,
  markedZones,
  NO_TITLE,
  rangeTimeAxis,
  seriesBucketHeading,
  tooltipDetail,
  TOOLTIP_SURFACE,
  tooltipRow,
} from './chartUtils';

const COMBINED_COLOR = 'oklch(var(--primary))';

const toPoint = (point: PeakBitratePoint): [number, number] => [
  parseChartDate(point.date),
  point.peakKbps / 1000,
];

interface PeakBitrateChartProps {
  combined: PeakBitratePoint[] | undefined;
  byServer: BandwidthPeakResponse['byServer'] | undefined;
  meta: SeriesMeta | undefined;
  servers: Pick<Server, 'id' | 'name' | 'color'>[];
  isLoading?: boolean;
  height?: number;
}

/**
 * The highest total of the bitrates of streams running at once per bucket, for the selected
 * servers together, with a thinner line per server when more than one had streams.
 */
export function PeakBitrateChart({
  combined,
  byServer,
  meta,
  servers,
  isLoading,
  height = 250,
}: PeakBitrateChartProps) {
  const { t } = useTranslation(['common', 'pages']);

  const options = useMemo<Highcharts.Options | null>(() => {
    if (!combined || !meta || combined.every((point) => point.peakKbps === 0)) return null;

    const data = combined.map(toPoint);
    const xs = data.map(([x]) => x);
    const peakAt = new Map(combined.map((point) => [parseChartDate(point.date), point]));
    const zones = (color: string) => ({
      zoneAxis: 'x' as const,
      zones: markedZones(xs, meta.partial, color),
    });

    const rows = (byServer ?? []).flatMap(({ serverId, points }) =>
      points.map((point) => ({ serverId, point }))
    );
    const drawn = servers
      .map((server, index) => ({
        ...server,
        // The lighter segment is mixed from the line's color, so every line needs one.
        color:
          server.color ??
          CATEGORICAL_COLORS[index % CATEGORICAL_COLORS.length] ??
          CATEGORICAL_COLORS[0],
      }))
      .filter((server) => rows.some((row) => row.serverId === server.id));
    const perServer =
      byServer && byServer.length > 1
        ? buildPerServerSeries(rows, drawn, ({ point }) => toPoint(point), { type: 'line' }).map(
            (series, index) => {
              const color = drawn[index]?.color ?? CATEGORICAL_COLORS[0];
              return { ...series, color, lineWidth: 1, ...zones(color) };
            }
          )
        : [];

    const mbps = (value: number | null | undefined) => `${(value ?? 0).toFixed(1)} Mbps`;
    const detail = (x: number) => {
      const peak = peakAt.get(x);
      if (!peak || peak.streams === 0) return '';
      const streams = t('pages:statsBandwidth.streamsAtPeak', { count: peak.streams });
      return `<br/>${tooltipDetail(dateLabel(peak.peakAt))}<br/>${tooltipDetail(streams)}`;
    };

    return {
      lang: chartLang(),
      ...baseChartOptions({ type: 'line', height }),
      legend: {
        enabled: perServer.length > 0,
        ...LEGEND_MUTED,
      },
      ...rangeTimeAxis(),
      yAxis: {
        title: NO_TITLE,
        labels: { style: AXIS_LABEL_STYLE, format: '{value} Mbps' },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        line: { marker: HOVER_MARKER },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: true,
        formatter: function () {
          const rows = (this.points ?? []).map((point) => {
            const row = tooltipRow(point, mbps(point.y));
            return point.series.index === 0 ? `${row}${detail(point.x)}` : row;
          });
          return `<b>${seriesBucketHeading(this.x, xs, meta, t)}</b><br/>${rows.join('<br/>')}`;
        },
      },
      series: [
        {
          type: 'line',
          name: t('pages:statsBandwidth.peakCombined'),
          color: COMBINED_COLOR,
          lineWidth: 2,
          data,
          ...zones(COMBINED_COLOR),
        },
        ...perServer,
      ],
    };
  }, [combined, byServer, meta, servers, height, t]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!options) {
    return <ChartEmpty height={height} message={t('pages:statsBandwidth.noData')} />;
  }

  return (
    <HighchartsReact
      highcharts={Highcharts}
      options={options}
      containerProps={{ style: { width: '100%', height: '100%' } }}
    />
  );
}
