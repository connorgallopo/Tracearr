import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BANDWIDTH_STATS_CONFIG,
  liveStatsGapSeconds,
  liveStatsRetentionSeconds,
  SERVER_PROFILES,
  type LiveStatsState,
  type Server,
  type ServerResourceDataPoint,
} from '@tracearr/shared';
import { ServerTable, type ServerColumn, type ServerQuery } from '@/components/server';
import type { ServerLiveStatsSeries } from '@/hooks/queries/useServers';
import { isMissingReading, LiveValue, MissingReading } from './LiveReading';
import { averageBitrate, currentBitrate, toLiveServers, useSteadyStates } from './liveServers';
import type { LiveServer } from './liveServers';
import {
  bitrateAxisMax,
  formatBitsPerSecond,
  percentAxisMax,
  silentSpells,
  sparkPoints,
  zeroFillSeconds,
} from './liveStatsAxis';
import { OneServerCharts } from './OneServerCharts';
import { Sparkline } from './Sparkline';

type Trend = ReturnType<typeof sparkPoints>;

/** One object for every cell without a line, so those are left alone when a reply comes in. */
const NO_TREND: Trend = { values: [], xs: [] };

const LiveCell = memo(function LiveCell({
  server,
  answers,
  state,
  value,
  average,
  trend,
  scaleMax,
}: {
  server: Server;
  /** Whether the server's CPU has a reading. */
  answers?: boolean;
  state: LiveStatsState;
  value: string | null;
  average: string | null;
  trend: Trend;
  scaleMax: number;
}) {
  const { t } = useTranslation('pages');
  if (isMissingReading(state, value)) {
    return (
      <span className="text-muted-foreground text-xs">
        <MissingReading server={server} state={state} answers={answers} />
      </span>
    );
  }
  return (
    <div className="flex flex-col items-stretch gap-0.5 @2xl:flex-row @2xl:items-center @2xl:gap-2">
      <div className="order-last flex shrink-0 flex-col items-start text-xs @2xl:w-[6.25rem] @2xl:items-end">
        <span className="h-4 text-sm leading-4">
          <LiveValue state={state} value={value} />
        </span>
        <span className="text-muted-foreground h-3.5 pr-4 leading-3.5 whitespace-nowrap tabular-nums">
          {average && `${t('dashboard.resources.average')} ${average}`}
        </span>
      </div>
      <Sparkline
        values={trend.values}
        xs={trend.xs}
        max={scaleMax}
        width={160}
        height={26}
        className="w-full min-w-0 shrink"
      />
    </div>
  );
});

const PERCENT_COLUMNS = [
  {
    id: 'cpu',
    header: 'CPU',
    valueOf: (point: ServerResourceDataPoint) => point.processCpuUtilization,
    averageOf: ({ averages }: LiveServer) => averages.statisticsAverages?.processCpu ?? null,
  },
  {
    id: 'ram',
    header: 'RAM',
    valueOf: (point: ServerResourceDataPoint) => point.processMemoryUtilization,
    averageOf: ({ averages }: LiveServer) => averages.statisticsAverages?.processMemory ?? null,
  },
] as const;

const percent = (value: number | null) => (value === null ? null : `${Math.round(value)}%`);
const bitrate = (value: number | null) => (value === null ? null : formatBitsPerSecond(value));
const largestOf = (trends: Iterable<Trend>) =>
  Math.max(0, ...[...trends].flatMap(({ values }) => values.map((value) => value ?? 0)));

function bandwidthTrend({ server, stats }: LiveServer, nowSeconds: number): Trend {
  if (stats.bandwidth.length === 0) return NO_TREND;
  const filled = zeroFillSeconds(
    stats.bandwidth.map((p) => [p.at * 1000, ((p.lanBytes + p.wanBytes) * 8) / p.timespan]),
    liveStatsRetentionSeconds(BANDWIDTH_STATS_CONFIG.WINDOW_SECONDS),
    silentSpells(stats.statistics, liveStatsGapSeconds(server.type))
  );
  return sparkPoints(
    filled.map(([x, y]) => ({ at: x / 1000, y })),
    (point) => point.y,
    nowSeconds,
    1
  );
}

interface LiveServerTableProps {
  servers: Server[];
  series: ServerLiveStatsSeries[];
  /** Tracearr's clock at the last reply, where the trends end */
  serverNowSeconds: number;
  clockSkewMs: number;
}

/** Live CPU, RAM and bandwidth as one row per server. A row opens to that server's own charts. */
export function LiveServerTable({
  servers,
  series,
  serverNowSeconds,
  clockSkewMs,
}: LiveServerTableProps) {
  const { t } = useTranslation('pages');
  const states = useSteadyStates(series);
  const live = toLiveServers(servers, series, states, serverNowSeconds);
  const queries = new Map(
    live.map((data): [string, ServerQuery<LiveServer>] => [
      data.server.id,
      { data, isError: false, refetch: () => undefined },
    ])
  );
  const scaleNote = (max: string) => t('statsBandwidth.bandRange', { from: '0', to: max });

  const columns = PERCENT_COLUMNS.map((column): ServerColumn<LiveServer> => {
    const { id, header, valueOf, averageOf } = column;
    const trends = new Map(
      live.map(({ server, stats }) => [
        server.id,
        sparkPoints(stats.statistics, valueOf, serverNowSeconds, liveStatsGapSeconds(server.type)),
      ])
    );
    const scaleMax = percentAxisMax(largestOf(trends.values()));
    const currentOf = ({ stats }: LiveServer) =>
      stats.currentStatistics && valueOf(stats.currentStatistics);
    return {
      id,
      header,
      headerNote: scaleNote(`${scaleMax}%`),
      width: 12,
      phoneWidth: 5.5,
      sortValue: currentOf,
      cell: (data) => (
        <LiveCell
          server={data.server}
          state={data.states.statistics}
          value={percent(currentOf(data))}
          average={percent(averageOf(data))}
          trend={trends.get(data.server.id) ?? NO_TREND}
          scaleMax={scaleMax}
        />
      ),
    };
  });

  if (servers.some((server) => SERVER_PROFILES[server.type].reportsBandwidth)) {
    const trends = new Map(
      live.map((data) => [data.server.id, bandwidthTrend(data, serverNowSeconds)])
    );
    const scaleMax = bitrateAxisMax(largestOf(trends.values()));
    columns.push({
      id: 'bandwidth',
      header: t('dashboard.bandwidth'),
      headerNote: scaleNote(formatBitsPerSecond(scaleMax).replace('.0', '')),
      width: 13,
      phoneWidth: 7,
      sortValue: currentBitrate,
      cell: (data) => (
        <LiveCell
          server={data.server}
          answers={data.stats.currentStatistics !== null}
          state={data.states.bandwidth}
          value={bitrate(currentBitrate(data))}
          average={bitrate(averageBitrate(data))}
          trend={trends.get(data.server.id) ?? NO_TREND}
          scaleMax={scaleMax}
        />
      ),
    });
  }

  return (
    <ServerTable
      holdOrder
      dense
      label={t('dashboard.serverResources')}
      servers={servers}
      queries={queries}
      columns={columns}
      errorMessage=""
      renderDetail={({ stats, averages }, server) => (
        <OneServerCharts
          server={server}
          statistics={stats.statistics}
          bandwidth={stats.bandwidth}
          {...averages}
          clockSkewMs={clockSkewMs}
        />
      )}
    />
  );
}
