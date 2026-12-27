import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type Highcharts from 'highcharts';
import type { HighchartsReact } from 'highcharts-react-official';
import {
  liveStatsGapSeconds,
  SERVER_STATS_CONFIG,
  type Server,
  type ServerResourceDataPoint,
} from '@tracearr/shared';
import {
  liveStatsLegend,
  liveStatsTimeAxis,
  nearestPointTooltip,
  percentAxisMax,
  useSlidingWindow,
  withGaps,
} from './liveStatsAxis';
import { useIsNarrow } from '@/hooks/useIsNarrow';
import { MissingReading } from './LiveReading';
import { LiveServerList } from './LiveServerList';
import type { LiveServer } from './liveServers';
import {
  LIVE_CHART_HEIGHT,
  LIVE_CHART_HEIGHT_LISTED,
  LiveStatAverage,
  LiveStatCard,
} from './LiveStatCard';
import { lineDash } from './serverLines';
import { Cpu, MemoryStick } from 'lucide-react';
import {
  AXIS_LABEL_STYLE,
  baseChartOptions,
  fadingFill,
  NO_TITLE,
  TOOLTIP_SURFACE,
} from './chartUtils';

const COLORS = {
  process: 'oklch(var(--chart-1))',
  system: 'oklch(var(--chart-2))',
};

type ProcessKey = 'processCpuUtilization' | 'processMemoryUtilization';
type HostKey = 'hostCpuUtilization' | 'hostMemoryUtilization';

interface ServerResourceChartsProps {
  data: ServerResourceDataPoint[] | undefined;
  isLoading?: boolean;
  averages?: {
    hostCpu: number | null;
    processCpu: number | null;
    hostMemory: number | null;
    processMemory: number;
  } | null;
  /** Two or three servers, a line each; host metrics are dropped in this mode */
  servers?: LiveServer[];
  /** The one server the charts are of, to say why they have nothing to draw */
  server?: Pick<Server, 'id' | 'type'>;
  /** Single-view name for the process series */
  processLabel?: string;
  /** Single-view counterpart of a server's gap */
  gapSeconds?: number;
  clockSkewMs?: number;
}

interface ResourceChartProps extends Omit<ServerResourceChartsProps, 'averages'> {
  title: string;
  icon: React.ReactNode;
  processKey: ProcessKey;
  hostKey: HostKey;
  processAvgKey: 'processCpu' | 'processMemory';
  processAvg?: number | null;
  hostAvg?: number | null;
}

const pointsFor = (
  data: ServerResourceDataPoint[],
  key: ProcessKey | HostKey
): [number, number | null][] => data.map((p) => [p.at * 1000, p[key]]);

const percentLabel = (value: number | null | undefined) =>
  value == null ? null : `${Math.round(value)}%`;

function averageLabel(value: number | null | undefined): string {
  return `${value ?? '\u2014'}%`;
}

function ResourceChart({
  title,
  icon,
  data,
  processKey,
  hostKey,
  processAvgKey,
  processAvg,
  hostAvg,
  isLoading,
  servers,
  server,
  processLabel,
  gapSeconds: gap = SERVER_STATS_CONFIG.GAP_BREAK_SECONDS,
  clockSkewMs = 0,
}: ResourceChartProps) {
  const { t } = useTranslation(['pages', 'common']);
  const chartRef = useRef<HighchartsReact.RefObject | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const narrow = useIsNarrow(containerRef);
  const isMulti = !!servers && servers.length > 0;
  // A server that does not report this metric gets no line, not an empty one
  const plotted = useMemo(
    () =>
      (servers ?? [])
        .map((live, index) => ({ ...live, index }))
        .filter(({ stats }) => stats.statistics.some((p) => p[processKey] != null)),
    [servers, processKey]
  );
  const processPlotted = !!data?.some((p) => p[processKey] != null);
  const hasData = isMulti ? plotted.length > 0 : !!data?.length;

  const height = isMulti ? LIVE_CHART_HEIGHT_LISTED : LIVE_CHART_HEIGHT;

  useSlidingWindow(chartRef, clockSkewMs);

  const chartOptions = useMemo<Highcharts.Options>(() => {
    if (!hasData) return {};

    const processSeries: Highcharts.SeriesOptionsType = {
      type: 'area',
      ...(processLabel === undefined ? {} : { name: processLabel }),
      color: COLORS.process,
      data: withGaps(pointsFor(data ?? [], processKey), gap),
      fillColor: fadingFill('--chart-1'),
    };
    const systemSeries: Highcharts.SeriesOptionsType = {
      type: 'area',
      name: t('dashboard.resources.system'),
      color: COLORS.system,
      data: withGaps(pointsFor(data ?? [], hostKey), gap),
      fillColor: fadingFill('--chart-2'),
    };

    // Host metrics belong to the box: N co-hosted servers, N identical lines
    const series: Highcharts.SeriesOptionsType[] = isMulti
      ? plotted.map((s) => ({
          type: 'line' as const,
          name: s.server.name,
          color: s.color,
          dashStyle: lineDash(s.index),
          data: withGaps(
            pointsFor(s.stats.statistics, processKey),
            liveStatsGapSeconds(s.server.type)
          ),
        }))
      : processPlotted
        ? [processSeries, systemSeries]
        : [systemSeries];

    const values = series.flatMap((s) =>
      ((s as { data?: [number, number | null][] }).data ?? [])
        .map(([, y]) => y)
        .filter((v): v is number => v != null)
    );
    const yMax = percentAxisMax(Math.max(...values, 0));

    return {
      ...baseChartOptions({ type: 'area', height, spacing: [isMulti ? 10 : 0, 10, 15, 10] }),
      legend: liveStatsLegend(!isMulti, narrow),
      xAxis: liveStatsTimeAxis(Date.now() + clockSkewMs, narrow),
      yAxis: {
        title: NO_TITLE,
        labels: {
          style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
          format: '{value}%',
        },
        gridLineColor: 'oklch(var(--border) / 0.5)',
        min: 0,
        max: yMax,
        tickInterval: yMax <= 10 ? (isMulti ? 2 : 1) : yMax <= 20 ? 5 : 10,
      },
      plotOptions: {
        series: {
          marker: { enabled: false, states: { hover: { enabled: true, radius: 3 } } },
          lineWidth: 2,
          states: { hover: { lineWidth: 2 } },
          connectNulls: false,
        },
        area: { threshold: null },
      },
      tooltip: {
        ...TOOLTIP_SURFACE,
        style: { ...TOOLTIP_SURFACE.style, fontSize: '12px' },
        formatter: nearestPointTooltip((y) => `${Math.round(y)}%`),
      },
      series,
    };
  }, [
    data,
    processKey,
    hostKey,
    plotted,
    processPlotted,
    isMulti,
    hasData,
    processLabel,
    gap,
    clockSkewMs,
    narrow,
    height,
    t,
  ]);

  return (
    <LiveStatCard
      title={
        <>
          {icon}
          {title}
          {/* Per-process, not per-host: an order of magnitude smaller */}
          {isMulti && (
            <span className="text-muted-foreground font-normal">
              {t('dashboard.resources.perServer')}
            </span>
          )}
        </>
      }
      isLoading={isLoading}
      hasData={hasData}
      emptyMessage={
        server ? <MissingReading server={server} state="noData" /> : t('common:empty.noData')
      }
      chartRef={chartRef}
      containerRef={containerRef}
      narrow={narrow}
      options={chartOptions}
      height={height}
      label={`${title}, ${isMulti ? servers.map((s) => s.server.name).join(', ') : (processLabel ?? '')}`}
      averages={
        isMulti ? undefined : (
          <>
            {processPlotted && (
              <LiveStatAverage
                color={COLORS.process}
                name={processLabel}
                value={averageLabel(processAvg)}
              />
            )}
            <LiveStatAverage
              color={COLORS.system}
              name={t('dashboard.resources.system')}
              value={averageLabel(hostAvg)}
            />
          </>
        )
      }
      list={
        isMulti && (
          <LiveServerList
            label={title}
            entries={servers.map(({ server, color, stats, states, averages }) => ({
              server,
              color,
              state: states.statistics,
              value: percentLabel(stats.currentStatistics?.[processKey]),
              average: percentLabel(averages.statisticsAverages?.[processAvgKey]),
            }))}
          />
        )
      }
    />
  );
}

/** Live CPU and RAM utilization, one card each. */
export function ServerResourceCharts({
  data,
  isLoading,
  averages,
  servers,
  server,
  processLabel,
  gapSeconds,
  clockSkewMs,
}: ServerResourceChartsProps) {
  const shared = { data, isLoading, servers, server, processLabel, gapSeconds, clockSkewMs };

  return (
    <>
      <ResourceChart
        {...shared}
        title="CPU"
        icon={<Cpu className="h-4 w-4" />}
        processKey="processCpuUtilization"
        hostKey="hostCpuUtilization"
        processAvgKey="processCpu"
        processAvg={averages?.processCpu}
        hostAvg={averages?.hostCpu}
      />
      <ResourceChart
        {...shared}
        title="RAM"
        icon={<MemoryStick className="h-4 w-4" />}
        processKey="processMemoryUtilization"
        hostKey="hostMemoryUtilization"
        processAvgKey="processMemory"
        processAvg={averages?.processMemory}
        hostAvg={averages?.hostMemory}
      />
    </>
  );
}
