import { useMemo, useRef } from 'react';
import type Highcharts from 'highcharts';
import type { HighchartsReact } from 'highcharts-react-official';
import {
  BANDWIDTH_STATS_CONFIG,
  liveStatsGapSeconds,
  liveStatsRetentionSeconds,
  SERVER_STATS_CONFIG,
  type Server,
  type ServerBandwidthDataPoint,
} from '@tracearr/shared';
import {
  formatBitsPerSecond,
  liveStatsLegend,
  liveStatsTimeAxis,
  nearestPoints,
  silentSpells,
  useSlidingWindow,
  zeroFillSeconds,
} from './liveStatsAxis';
import { formatDuration } from '@/lib/dateFormat';
import { useIsNarrow } from '@/hooks/useIsNarrow';
import { MissingReading } from './LiveReading';
import { LiveServerList } from './LiveServerList';
import { averageBitrate, currentBitrate, type LiveServer } from './liveServers';
import {
  LIVE_CHART_HEIGHT,
  LIVE_CHART_HEIGHT_LISTED,
  LiveStatAverage,
  LiveStatCard,
} from './LiveStatCard';
import { lineDash } from './serverLines';
import { ArrowUpDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  AXIS_LABEL_STYLE,
  baseChartOptions,
  fadingFill,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';

const COLORS = {
  local: 'oklch(var(--chart-2))',
  remote: 'oklch(var(--chart-1))',
};

const bitrateLabel = (bps: number | null) => (bps === null ? null : formatBitsPerSecond(bps));

const averageLabel = (bps: number | null) => bitrateLabel(bps) ?? '\u2014';

interface ServerBandwidthChartProps {
  data: ServerBandwidthDataPoint[] | undefined;
  isLoading?: boolean;
  averages?: {
    local: number;
    remote: number;
  } | null;
  /** Two or three servers, one total-throughput line each; replaces the local/remote split */
  servers?: LiveServer[];
  /** The one server the chart is of, to say why it has nothing to draw */
  server?: Pick<Server, 'id' | 'type'>;
  /** The same server's CPU samples: while there are none, a missing second is a gap and not zero */
  samples?: { at: number }[];
  gapSeconds?: number;
  clockSkewMs?: number;
}

export function ServerBandwidthChart({
  data,
  isLoading,
  averages,
  servers,
  server,
  samples,
  gapSeconds = SERVER_STATS_CONFIG.GAP_BREAK_SECONDS,
  clockSkewMs = 0,
}: ServerBandwidthChartProps) {
  const { t } = useTranslation(['pages', 'common']);
  const chartRef = useRef<HighchartsReact.RefObject | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const narrow = useIsNarrow(containerRef);

  useSlidingWindow(chartRef, clockSkewMs);

  const isMulti = !!servers && servers.length > 0;
  const plotted = useMemo(
    () =>
      (servers ?? [])
        .map((live, index) => ({ ...live, index }))
        .filter(({ stats }) => stats.bandwidth.length > 0),
    [servers]
  );
  const hasData = isMulti ? plotted.length > 0 : !!data && data.length > 0;
  const height = isMulti ? LIVE_CHART_HEIGHT_LISTED : LIVE_CHART_HEIGHT;

  const chartOptions = useMemo<Highcharts.Options>(() => {
    if (!hasData) {
      return {};
    }

    // Absent seconds moved no bytes, so they zero-fill rather than gap
    const bpsSeries = (
      points: ServerBandwidthDataPoint[],
      bytesOf: (p: ServerBandwidthDataPoint) => number,
      silent: [number, number][]
    ) =>
      // Retained span, not the visible window: clipping the fill to the window
      // leaves the left wall bare until the next poll moves `newest`
      zeroFillSeconds(
        points.map((p) => [p.at * 1000, (bytesOf(p) * 8) / p.timespan] as [number, number]),
        liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS),
        silent
      );

    let series: Highcharts.SeriesOptionsType[];

    if (isMulti) {
      series = plotted.map(({ server, color, stats, index }) => ({
        type: 'line' as const,
        name: server.name,
        color,
        dashStyle: lineDash(index),
        data: bpsSeries(
          stats.bandwidth,
          (p) => p.lanBytes + p.wanBytes,
          silentSpells(stats.statistics, liveStatsGapSeconds(server.type))
        ),
      }));
    } else {
      if (!data || data.length === 0) return {};
      const silent = silentSpells(samples ?? [], gapSeconds);

      series = [
        {
          type: 'area',
          name: t('common:labels.local'),
          data: bpsSeries(data, (p) => p.lanBytes, silent),
          color: COLORS.local,
          fillColor: fadingFill('--chart-2'),
        },
        {
          type: 'area',
          name: t('history.filters.remote'),
          data: bpsSeries(data, (p) => p.wanBytes, silent),
          color: COLORS.remote,
          fillColor: fadingFill('--chart-1'),
        },
      ];
    }

    return {
      ...baseChartOptions({ type: 'area', height, spacing: [isMulti ? 10 : 0, 10, 15, 10] }),
      legend: liveStatsLegend(!isMulti, narrow),
      xAxis: liveStatsTimeAxis(Date.now() + clockSkewMs, narrow),
      yAxis: {
        title: NO_TITLE,
        labels: {
          style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
          formatter: function () {
            return formatBitsPerSecond(this.value as number);
          },
        },
        gridLineColor: 'oklch(var(--border) / 0.5)',
        min: 0,
        softMax: 1000, // 1 Kbps floor so the axis has labels when traffic is zero
      },
      plotOptions: {
        series: {
          marker: {
            enabled: false,
            states: { hover: { enabled: true, radius: 3 } },
          },
          lineWidth: 1.5,
          states: { hover: { lineWidth: 2 } },
          connectNulls: false,
        },
        area: {
          threshold: null,
        },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        style: { ...TOOLTIP_SURFACE.style, fontSize: '12px' },
        formatter: function () {
          const matched = nearestPoints(this);
          const secsAgo = Math.max(
            0,
            Math.round((Date.now() + clockSkewMs - Number(this.x)) / 1000)
          );
          const timeLabel =
            secsAgo === 0
              ? t('library.charts.storage.now')
              : t('common:time.ago', {
                  age: formatDuration(secsAgo * 1000, { style: 'compact' }),
                });

          const rows = matched
            .map(
              (p) =>
                `<span style="color:${p.color}">\u25CF</span> ${p.name} \u2014 <b>${formatBitsPerSecond(p.y)}</b>`
            )
            .join('<br/>');
          const total = matched.reduce((sum, p) => sum + p.y, 0);

          return (
            `<span style="color:oklch(var(--muted-foreground))">${timeLabel}</span><br/>` +
            `${rows}<br/><br/>${t('dashboard.resources.total')} \u2014 <b>${formatBitsPerSecond(total)}</b>`
          );
        },
      },
      series,
    };
  }, [data, plotted, samples, gapSeconds, isMulti, hasData, clockSkewMs, narrow, height, t]);

  // Convert byte averages to bits per second for display
  const avgLocalBps = averages ? averages.local * 8 : null;
  const avgRemoteBps = averages ? averages.remote * 8 : null;

  return (
    <LiveStatCard
      title={
        <>
          <ArrowUpDown className="h-4 w-4" />
          {t('dashboard.bandwidth')}
        </>
      }
      isLoading={isLoading}
      hasData={hasData}
      emptyMessage={
        server ? (
          <MissingReading server={server} state="noData" answers={!!samples?.length} />
        ) : servers?.some(({ stats }) => stats.currentStatistics) ? (
          t('dashboard.resources.noTraffic')
        ) : (
          t('common:empty.noData')
        )
      }
      chartRef={chartRef}
      containerRef={containerRef}
      narrow={narrow}
      options={chartOptions}
      height={height}
      label={
        isMulti
          ? `${t('dashboard.bandwidth')}, ${servers.map((s) => s.server.name).join(', ')}`
          : t('dashboard.bandwidth')
      }
      averages={
        isMulti ? undefined : (
          <>
            <LiveStatAverage
              color={COLORS.remote}
              name={t('history.filters.remote')}
              value={averageLabel(avgRemoteBps)}
            />
            <LiveStatAverage
              color={COLORS.local}
              name={t('common:labels.local')}
              value={averageLabel(avgLocalBps)}
            />
          </>
        )
      }
      list={
        isMulti && (
          <LiveServerList
            label={t('dashboard.bandwidth')}
            entries={servers.map((live) => ({
              server: live.server,
              color: live.color,
              state: live.states.bandwidth,
              answers: live.stats.currentStatistics !== null,
              value: bitrateLabel(currentBitrate(live)),
              average: bitrateLabel(averageBitrate(live)),
            }))}
          />
        )
      }
    />
  );
}
