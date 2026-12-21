import { useMemo, useRef } from 'react';
import type Highcharts from 'highcharts';
import type { HighchartsReact } from 'highcharts-react-official';
import {
  BANDWIDTH_STATS_CONFIG,
  liveStatsRetentionSeconds,
  type ServerBandwidthDataPoint,
} from '@tracearr/shared';
import {
  LIVE_STATS_NARROW_LEGEND,
  liveStatsTimeAxis,
  nearestPoints,
  useIsNarrow,
  useSlidingWindow,
  zeroFillSeconds,
} from './liveStatsAxis';
import { formatDuration } from '@/lib/dateFormat';
import { LiveStatCard } from './LiveStatCard';
import { ArrowUpDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const COLORS = {
  local: 'oklch(var(--chart-2))',
  remote: 'oklch(var(--chart-1))',
  localGradientStart: 'oklch(var(--chart-2) / 0.3)',
  localGradientEnd: 'oklch(var(--chart-2) / 0.05)',
  remoteGradientStart: 'oklch(var(--chart-1) / 0.3)',
  remoteGradientEnd: 'oklch(var(--chart-1) / 0.05)',
};

/**
 * Format bits per second matching Plex's style (bps, Kbps, Mbps, Gbps)
 */
function formatBitsPerSecond(bps: number): string {
  if (bps === 0) return '0 bps';
  const k = 1000;
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
  const i = Math.min(Math.floor(Math.log(bps) / Math.log(k)), units.length - 1);
  const value = bps / Math.pow(k, i);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

function BandwidthAverage({ color, bps }: { color: string; bps: number | null }) {
  return (
    <span>
      <span style={{ color }}>{'\u25CF'}</span> Avg:{' '}
      <span className="text-foreground font-medium">
        {bps !== null ? formatBitsPerSecond(bps) : '\u2014'}
      </span>
    </span>
  );
}

export interface BandwidthMultiSeries {
  serverId: string;
  serverName: string;
  color: string;
  data: ServerBandwidthDataPoint[];
}

interface ServerBandwidthChartProps {
  data: ServerBandwidthDataPoint[] | undefined;
  isLoading?: boolean;
  averages?: {
    local: number;
    remote: number;
  } | null;
  /** One total-throughput line per server; replaces the local/remote split */
  multiSeries?: BandwidthMultiSeries[];
  clockSkewMs?: number;
}

export function ServerBandwidthChart({
  data,
  isLoading,
  averages,
  multiSeries,
  clockSkewMs = 0,
}: ServerBandwidthChartProps) {
  const { t } = useTranslation(['pages']);
  const chartRef = useRef<HighchartsReact.RefObject | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const narrow = useIsNarrow(containerRef);

  useSlidingWindow(chartRef, clockSkewMs);

  const isMulti = !!multiSeries && multiSeries.length > 0;
  const hasData = isMulti ? multiSeries.some((s) => s.data.length > 0) : !!data && data.length > 0;

  const chartOptions = useMemo<Highcharts.Options>(() => {
    if (!hasData) {
      return {};
    }

    // Absent seconds moved no bytes, so they zero-fill rather than gap
    const bpsSeries = (
      points: ServerBandwidthDataPoint[],
      bytesOf: (p: ServerBandwidthDataPoint) => number
    ) =>
      // Retained span, not the visible window: clipping the fill to the window
      // leaves the left wall bare until the next poll moves `newest`
      zeroFillSeconds(
        points.map((p) => [p.at * 1000, (bytesOf(p) * 8) / p.timespan] as [number, number]),
        liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS)
      );

    let series: Highcharts.SeriesOptionsType[];

    if (isMulti) {
      series = multiSeries.map((s) => ({
        type: 'line' as const,
        name: s.serverName,
        color: s.color,
        data: bpsSeries(s.data, (p) => p.lanBytes + p.wanBytes),
      }));
    } else {
      if (!data || data.length === 0) return {};

      series = [
        {
          type: 'area',
          name: 'Local',
          data: bpsSeries(data, (p) => p.lanBytes),
          color: COLORS.local,
          fillColor: {
            linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
            stops: [
              [0, COLORS.localGradientStart],
              [1, COLORS.localGradientEnd],
            ],
          },
        },
        {
          type: 'area',
          name: 'Remote',
          data: bpsSeries(data, (p) => p.wanBytes),
          color: COLORS.remote,
          fillColor: {
            linearGradient: { x1: 0, y1: 0, x2: 0, y2: 1 },
            stops: [
              [0, COLORS.remoteGradientStart],
              [1, COLORS.remoteGradientEnd],
            ],
          },
        },
      ];
    }

    return {
      chart: {
        type: 'area',
        height: 180,
        backgroundColor: 'transparent',
        style: { fontFamily: 'inherit' },
        spacing: [0, 10, 15, 10],
        reflow: true,
      },
      title: { text: undefined },
      credits: { enabled: false },
      legend: {
        enabled: true,
        align: 'left',
        verticalAlign: 'top',
        floating: false,
        itemStyle: {
          color: 'oklch(var(--muted-foreground))',
          fontWeight: 'normal',
          fontSize: '12px',
        },
        itemHoverStyle: { color: 'oklch(var(--foreground))' },
        ...(narrow ? LIVE_STATS_NARROW_LEGEND : {}),
      },
      xAxis: liveStatsTimeAxis(Date.now() + clockSkewMs, narrow),
      yAxis: {
        title: { text: undefined },
        labels: {
          style: { color: 'oklch(var(--muted-foreground))', fontSize: '12px' },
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
        backgroundColor: 'oklch(var(--popover))',
        borderColor: 'oklch(var(--border))',
        style: { color: 'oklch(var(--popover-foreground))', fontSize: '12px' },
        formatter: function () {
          const matched = nearestPoints(this);
          const secsAgo = Math.max(
            0,
            Math.round((Date.now() + clockSkewMs - Number(this.x)) / 1000)
          );
          const timeLabel =
            secsAgo === 0 ? 'Now' : `${formatDuration(secsAgo * 1000, { style: 'compact' })} ago`;

          const rows = matched
            .map(
              (p) =>
                `<span style="color:${p.color}">\u25CF</span> ${p.name} \u2014 <b>${formatBitsPerSecond(p.y)}</b>`
            )
            .join('<br/>');
          const total = matched.reduce((sum, p) => sum + p.y, 0);

          return (
            `<span style="color:oklch(var(--muted-foreground))">${timeLabel}</span><br/>` +
            `${rows}<br/><br/>Total \u2014 <b>${formatBitsPerSecond(total)}</b>`
          );
        },
      },
      series,
    };
  }, [data, multiSeries, isMulti, hasData, clockSkewMs, narrow]);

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
      emptyMessage="No data available"
      chartRef={chartRef}
      containerRef={containerRef}
      narrow={narrow}
      options={chartOptions}
      averages={
        isMulti ? (
          multiSeries.map((s) => (
            <BandwidthAverage
              key={s.serverId}
              color={s.color}
              bps={
                s.data.length > 0
                  ? s.data.reduce(
                      (sum, p) => sum + ((p.lanBytes + p.wanBytes) * 8) / p.timespan,
                      0
                    ) / s.data.length
                  : null
              }
            />
          ))
        ) : (
          <>
            <BandwidthAverage color={COLORS.remote} bps={avgRemoteBps} />
            <BandwidthAverage color={COLORS.local} bps={avgLocalBps} />
          </>
        )
      }
    />
  );
}
