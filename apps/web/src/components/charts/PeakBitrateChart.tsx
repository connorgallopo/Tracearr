import { useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Highcharts from 'highcharts';
import { HighchartsReact } from 'highcharts-react-official';
import type { BandwidthPeakResponse, PeakBitratePoint, SeriesMeta, Server } from '@tracearr/shared';
import { SERVER_ROWS_FROM } from '@/components/server';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { dateLabel, parseChartDate } from '@/lib/dateFormat';
import { formatMbps } from '@/lib/formatters';
import { ChartEmpty } from './ChartEmpty';
import {
  AXIS_LABEL_STYLE,
  AXIS_LINE_COLOR,
  baseChartOptions,
  chartLang,
  HOVER_MARKER,
  markedZones,
  mbpsTick,
  namedChartAbove,
  NO_TITLE,
  rangeTimeAxis,
  seriesBucketHeading,
  tooltipDetail,
  tooltipLine,
  TOOLTIP_SURFACE,
} from './chartUtils';
import { lineDash, serverLineColor, UNNAMED_LINE_COLOR } from './serverLines';
import { ServerPickList, type useNamedServer } from './ServerPickList';

const COMBINED_COLOR = 'oklch(var(--primary))';

const formatKbps = (kbps: number | undefined) => formatMbps((kbps ?? 0) / 1000);

const toPoint = (point: PeakBitratePoint): [number, number] => [
  parseChartDate(point.date),
  point.peakKbps / 1000,
];

interface PeakBitrateChartProps {
  combined: PeakBitratePoint[] | undefined;
  byServer: BandwidthPeakResponse['byServer'] | undefined;
  meta: SeriesMeta | undefined;
  servers: Server[];
  /** The one drawn in its own color when there are too many to color them all. */
  named?: Server;
  isLoading?: boolean;
  height?: number;
}

/**
 * The highest total of the bitrates of streams running at once per bucket, for the selected
 * servers together, with a thinner line per server when more than one had streams. From four servers
 * those lines are gray until one is named.
 */
export function PeakBitrateChart({
  combined,
  byServer,
  meta,
  servers,
  named,
  isLoading,
  height = 250,
}: PeakBitrateChartProps) {
  const { t } = useTranslation(['common', 'pages']);
  const chartRef = useRef<HighchartsReact.RefObject>(null);

  const many = servers.length >= SERVER_ROWS_FROM;
  const combinedName = t('pages:statsBandwidth.peakCombined');
  const pointsOf = useMemo(
    () => new Map((byServer ?? []).map(({ serverId, points }) => [serverId, points])),
    [byServer]
  );
  const containerProps = useMemo(() => namedChartAbove(combinedName), [combinedName]);

  const drawn = useMemo(() => {
    if (!combined || !meta || combined.every((point) => point.peakKbps === 0)) return null;

    const data = combined.map(toPoint);
    const xs = data.map(([x]) => x);
    const peakAt = new Map(combined.map((point) => [parseChartDate(point.date), point]));
    const zones = (color: string) => ({
      zoneAxis: 'x' as const,
      zones: markedZones(xs, meta.partial, color),
    });

    /** A server's line. From four servers it is gray until it is the named one. */
    const lineLook = (server: Server, index: number, own: boolean) => {
      const color = own ? serverLineColor(server, index) : UNNAMED_LINE_COLOR;
      return {
        color,
        lineWidth: many ? (own ? 2.5 : 1) : 1.5,
        zIndex: own ? 2 : 1,
        custom: { named: own },
        ...zones(color),
      };
    };

    const perServer = !byServer?.length
      ? []
      : servers.flatMap((server, index): Highcharts.SeriesLineOptions[] => {
          const points = pointsOf.get(server.id);
          if (!points) return [];
          return [
            {
              type: 'line',
              id: server.id,
              name: server.name,
              ...(many ? {} : { dashStyle: lineDash(index) }),
              data: points.map(toPoint),
              ...lineLook(server, index, !many),
            },
          ];
        });

    const detail = (x: number) => {
      const peak = peakAt.get(x);
      if (!peak || peak.streams === 0) return '';
      const streams = t('pages:statsBandwidth.streamsAtPeak', { count: peak.streams });
      return `<br/>${tooltipDetail(dateLabel(peak.peakAt))}<br/>${tooltipDetail(streams)}`;
    };
    const serverRows = (x: number, hovered: Highcharts.Series | undefined) => {
      const namedLine = hovered?.chart.series.find((series) => series.options.custom?.named);
      const ids = [hovered?.options.id, namedLine?.options.id];
      return servers.flatMap((server, index) => {
        const points = pointsOf.get(server.id);
        if (!points || (many && !ids.includes(server.id))) return [];
        const at = points.find((point) => parseChartDate(point.date) === x);
        return [tooltipLine(serverLineColor(server, index), server.name, formatKbps(at?.peakKbps))];
      });
    };

    const options: Highcharts.Options = {
      lang: chartLang(),
      // Half a date of room, or the last one moves left into its neighbor
      ...baseChartOptions({ type: 'line', height, marginRight: 24 }),
      legend: { enabled: false },
      ...rangeTimeAxis(),
      yAxis: {
        title: NO_TITLE,
        labels: { style: AXIS_LABEL_STYLE, formatter: mbpsTick },
        gridLineColor: AXIS_LINE_COLOR,
        min: 0,
      },
      plotOptions: {
        line: { marker: HOVER_MARKER },
        series: { animation: false, states: { inactive: { opacity: 1 } } },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        shared: !many,
        formatter: function () {
          const peakKbps = peakAt.get(this.x)?.peakKbps;
          const total = tooltipLine(COMBINED_COLOR, combinedName, formatKbps(peakKbps));
          return [
            `<b>${seriesBucketHeading(this.x, xs, meta, t)}</b>`,
            `${total}${detail(this.x)}`,
            ...serverRows(this.x, this.series),
          ].join('<br/>');
        },
      },
      series: [
        {
          type: 'line',
          name: combinedName,
          color: COMBINED_COLOR,
          lineWidth: 2,
          zIndex: 3,
          data,
          ...zones(COMBINED_COLOR),
        },
        ...perServer,
      ],
    };
    return { options, lineLook };
  }, [combined, byServer, pointsOf, meta, servers, many, combinedName, height, t]);

  // Naming a server changes its line alone. New options would make the chart redraw every line.
  useLayoutEffect(() => {
    const chart = chartRef.current?.chart;
    if (!chart || !drawn) return;
    const line = named && chart.series.find((series) => series.options.id === named.id);
    if (!line) {
      chart.redraw(false);
      return;
    }
    const restyle = (own: boolean) =>
      line.update({ type: 'line', ...drawn.lineLook(named, servers.indexOf(named), own) }, false);
    restyle(true);
    chart.redraw(false);
    return () => {
      // A chart taken off the page has emptied its series already
      if (line.options) restyle(false);
    };
  }, [drawn, named, servers]);

  if (isLoading) {
    return <ChartSkeleton height={height} />;
  }

  if (!drawn) {
    return <ChartEmpty height={height} message={t('pages:statsBandwidth.noData')} />;
  }

  return (
    <HighchartsReact
      ref={chartRef}
      highcharts={Highcharts}
      options={drawn.options}
      containerProps={containerProps}
    />
  );
}

const highest = (points: PeakBitratePoint[] | undefined) =>
  Math.max(0, ...(points ?? []).map((point) => point.peakKbps));

interface PeakServerListProps
  extends
    Pick<PeakBitrateChartProps, 'combined' | 'byServer' | 'servers'>,
    ReturnType<typeof useNamedServer> {}

/** The highest peak of each server in the chart, the busiest first. */
export function PeakServerList({ combined, byServer, servers, ...choice }: PeakServerListProps) {
  const { t } = useTranslation('pages');
  const pointsOf = new Map((byServer ?? []).map(({ serverId, points }) => [serverId, points]));
  return (
    <ServerPickList
      {...choice}
      label={t('statsBandwidth.serverPeak')}
      total={{
        name: t('statsBandwidth.peakCombined'),
        value: formatKbps(highest(combined)),
        color: COMBINED_COLOR,
      }}
      entries={servers.map((server) => {
        const peak = highest(pointsOf.get(server.id));
        return { server, amount: peak, value: formatKbps(peak) };
      })}
      marker="line"
      bars
    />
  );
}
