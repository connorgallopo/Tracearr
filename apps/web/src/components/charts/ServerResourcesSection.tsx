import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity } from 'lucide-react';
import { SERVER_PROFILES, type Server } from '@tracearr/shared';
import { SectionHeading } from '@/components/dashboard/SectionHeading';
import { SERVER_ROWS_FROM } from '@/components/server';
import { Card, CardContent } from '@/components/ui/card';
import { useMultiServerLiveStats, useServerLiveStats } from '@/hooks/queries/useServers';
import { useServer } from '@/hooks/useServer';
import { ServerBandwidthChart } from './BandwidthChart';
import { toLiveServers, useSteadyStates } from './liveServers';
import { LiveServerTable } from './LiveServerTable';
import { LiveChartGrid } from './LiveStatCard';
import { OneServerCharts } from './OneServerCharts';
import { ServerResourceCharts } from './ServerResourceCharts';

/**
 * Live CPU, RAM and bandwidth of the selected servers. A component of its own so that a new
 * reading every few seconds redraws this part of the page only.
 */
export function ServerResourcesSection() {
  const { selectedServers, isMultiServer } = useServer();
  const liveServers = useMemo(
    () => selectedServers.filter((server) => !server.historicalAt),
    [selectedServers]
  );
  const [first] = liveServers;
  if (!first) return null;
  return isMultiServer ? (
    <ServersLive servers={liveServers} asRows={selectedServers.length >= SERVER_ROWS_FROM} />
  ) : (
    <OneServerLive server={first} />
  );
}

function Section({ note, children }: { note?: string; children: ReactNode }) {
  const { t } = useTranslation('pages');
  return (
    <section>
      <SectionHeading icon={Activity} title={t('dashboard.serverResources')} />
      {note && <p className="text-muted-foreground -mt-3 mb-4 text-sm">{note}</p>}
      {children}
    </section>
  );
}

function OneServerLive({ server }: { server: Server }) {
  const live = useServerLiveStats(server.id);

  // Plex always shows the section; the others once their samples start arriving
  if (SERVER_PROFILES[server.type].hostStats !== 'plexStatistics' && !live.statistics?.length) {
    return null;
  }

  return (
    <Section>
      <OneServerCharts server={server} {...live} />
    </Section>
  );
}

function ServersLive({ servers, asRows }: { servers: Server[]; asRows: boolean }) {
  const { t } = useTranslation('pages');
  const ids = useMemo(() => servers.map((server) => server.id), [servers]);
  const { series, clockSkewMs, serverNowSeconds, isLoading } = useMultiServerLiveStats(ids);

  const hasAnyData = series.some((s) => s.statistics.length > 0 || s.bandwidth.length > 0);
  if (
    !hasAnyData &&
    !servers.some((server) => SERVER_PROFILES[server.type].hostStats === 'plexStatistics')
  ) {
    return null;
  }

  return (
    <Section note={t('dashboard.resources.programOnly')}>
      {asRows ? (
        <Card className="py-4">
          <CardContent>
            <LiveServerTable
              servers={servers}
              series={series}
              serverNowSeconds={serverNowSeconds}
              clockSkewMs={clockSkewMs}
            />
          </CardContent>
        </Card>
      ) : (
        <LiveServerLines
          servers={servers}
          series={series}
          serverNowSeconds={serverNowSeconds}
          clockSkewMs={clockSkewMs}
          isLoading={isLoading && !hasAnyData}
        />
      )}
    </Section>
  );
}

function LiveServerLines({
  servers,
  series,
  serverNowSeconds,
  clockSkewMs,
  isLoading,
}: {
  servers: Server[];
  series: ReturnType<typeof useMultiServerLiveStats>['series'];
  serverNowSeconds: number;
  clockSkewMs: number;
  isLoading: boolean;
}) {
  const states = useSteadyStates(series);
  const live = useMemo(
    () => toLiveServers(servers, series, states, serverNowSeconds),
    [servers, series, states, serverNowSeconds]
  );
  const bandwidth = servers.some((server) => SERVER_PROFILES[server.type].reportsBandwidth);

  return (
    <LiveChartGrid bandwidth={bandwidth}>
      <ServerResourceCharts
        data={undefined}
        isLoading={isLoading}
        servers={live}
        clockSkewMs={clockSkewMs}
      />
      {bandwidth && (
        <ServerBandwidthChart
          data={undefined}
          isLoading={isLoading}
          servers={live}
          clockSkewMs={clockSkewMs}
        />
      )}
    </LiveChartGrid>
  );
}
