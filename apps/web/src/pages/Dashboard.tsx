import { Suspense, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Play,
  Clock,
  AlertTriangle,
  MapPin,
  Calendar,
  Users,
  ArrowRight,
  Server as ServerIcon,
} from 'lucide-react';
import { useInView } from 'react-intersection-observer';
import { Link, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { StatCard } from '@/components/ui/stat-card';
import { ServerResourcesSection } from '@/components/charts/ServerResourcesSection';
import { ErrorState } from '@/components/library/ErrorState';
import { NowPlayingSection } from '@/components/dashboard/NowPlayingSection';
import { SectionHeading } from '@/components/dashboard/SectionHeading';
import { PersonalDashboard } from '@/components/dashboard/PersonalDashboard';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useDashboardStats, useActiveSessions } from '@/hooks/queries';
import { useServers } from '@/hooks/queries/useServers';
import { useAuth } from '@/hooks/useAuth';
import { useServer } from '@/hooks/useServer';
import { useServerColorMap } from '@/hooks/useServerColorMap';
import { useSocket } from '@/hooks/useSocket';
import { formatWatchTime } from '@/lib/dateFormat';
import { lazyPage } from '@/lib/lazyPage';
import { cn } from '@/lib/utils';

const StreamCard = lazyPage(() => import('@/components/map/StreamCard').then((m) => m.StreamCard));
const MAP_HEIGHT = 320;

/** The map library is the largest file of the page, so it waits until the map is nearly on screen. */
function StreamLocations(props: Omit<ComponentProps<typeof StreamCard>, 'height'>) {
  const { ref, inView } = useInView({
    rootMargin: '200px',
    triggerOnce: true,
    fallbackInView: true,
  });
  const placeholder = (
    <div className="bg-muted/30 w-full animate-pulse" style={{ height: MAP_HEIGHT }} />
  );
  return (
    <div ref={ref}>
      {inView ? (
        <Suspense fallback={placeholder}>
          <StreamCard {...props} height={MAP_HEIGHT} />
        </Suspense>
      ) : (
        placeholder
      )}
    </div>
  );
}

function ServerDashboard({ actions }: { actions?: ReactNode }) {
  const { t } = useTranslation(['pages', 'common']);
  const { selectedServerIds, selectedServers, isMultiServer } = useServer();
  const { isConnected } = useSocket();
  const {
    data: stats,
    isLoading: statsLoading,
    isError: statsError,
    error: statsErrorObj,
    refetch: refetchStats,
  } = useDashboardStats(selectedServerIds);
  const {
    data: sessions,
    isError: sessionsError,
    error: sessionsErrorObj,
    refetch: refetchSessions,
  } = useActiveSessions(selectedServerIds, isConnected);

  const serverColorMap = useServerColorMap();

  // Sort sessions by server display order so cards group by server
  const sortedSessions = useMemo(() => {
    if (!sessions) return undefined;
    const orderMap = new Map(selectedServers.map((s) => [s.id, s.displayOrder ?? 0]));
    return [...sessions].sort(
      (a, b) => (orderMap.get(a.serverId) ?? 0) - (orderMap.get(b.serverId) ?? 0)
    );
  }, [sessions, selectedServers]);

  const hasActiveStreams = (sessions?.length ?? 0) > 0;
  // Stays set when another choice of servers loads, as the page is in use then
  const [isStreamCountKnown, setIsStreamCountKnown] = useState(false);
  if (sessions && !isStreamCountKnown) setIsStreamCountKnown(true);

  if (statsError || sessionsError) {
    return (
      <ErrorState
        title={t('common:errors.somethingWentWrong')}
        message={
          statsErrorObj?.message ?? sessionsErrorObj?.message ?? t('common:errors.unexpectedError')
        }
        onRetry={() => {
          void refetchStats();
          void refetchSessions();
        }}
      />
    );
  }

  return (
    <div className="space-y-6">
      {/* Today Stats Section */}
      <section>
        <SectionHeading icon={Calendar} title={t('common:time.today')} actions={actions} />
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <StatCard
            icon={AlertTriangle}
            label={t('dashboard.alerts')}
            value={stats?.alertsLast24h ?? 0}
            isLoading={statsLoading}
            href="/violations"
          />
          <StatCard
            icon={Play}
            label={t('dashboard.plays')}
            value={stats?.todayPlays ?? 0}
            isLoading={statsLoading}
            href="/history"
            subValue={
              stats?.todaySessions && stats.todaySessions > stats.todayPlays
                ? t('common:count.session', { count: stats.todaySessions })
                : undefined
            }
          />
          <StatCard
            icon={Clock}
            label={t('dashboard.watchTime')}
            value={formatWatchTime(stats?.watchTimeMs ?? 0)}
            subValue={
              stats?.listenTimeMs
                ? `${t('common:labels.listenTime')} ${formatWatchTime(stats.listenTimeMs)}`
                : undefined
            }
            isLoading={statsLoading}
            href="/stats/activity"
          />
          <StatCard
            icon={Users}
            label={t('dashboard.activeUsers')}
            value={stats?.activeUsersToday ?? 0}
            isLoading={statsLoading}
            href="/stats/people"
          />
        </div>
      </section>

      <NowPlayingSection sessions={sortedSessions} />

      {/* How far down these stand depends on the streams above, so they wait unseen for those */}
      <div className={cn('space-y-6 empty:hidden', !isStreamCountKnown && 'invisible')}>
        {/* Stream Map - only show when there are active streams */}
        {hasActiveStreams && (
          <section>
            <SectionHeading icon={MapPin} title={t('dashboard.streamLocations')} />
            <Card className="overflow-hidden py-0">
              <StreamLocations
                sessions={sessions}
                isMultiServer={isMultiServer}
                serverColorMap={serverColorMap}
              />
            </Card>
          </section>
        )}

        <ServerResourcesSection />
      </div>
    </div>
  );
}

const VIEW_KEY = 'tracearr_dashboard_view';

type DashboardView = 'admin' | 'me';

function isView(value: unknown): value is DashboardView {
  return value === 'admin' || value === 'me';
}

function storedView(): DashboardView | null {
  try {
    const stored = localStorage.getItem(VIEW_KEY);
    return isView(stored) ? stored : null;
  } catch {
    return null;
  }
}

function ViewToggle({
  value,
  onChange,
}: {
  value: DashboardView;
  onChange: (next: DashboardView) => void;
}) {
  const { t } = useTranslation('pages');

  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => isView(next) && onChange(next)}
      variant="outline"
      size="sm"
      aria-label={t('dashboard.view.label')}
      className="w-full sm:w-auto"
    >
      <ToggleGroupItem value="admin" className="flex-1 sm:flex-none">
        {t('dashboard.view.admin')}
      </ToggleGroupItem>
      <ToggleGroupItem value="me" className="flex-1 sm:flex-none">
        {t('dashboard.view.me')}
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

function DashboardPage({ children }: { children: ReactNode }) {
  const { t } = useTranslation('nav');

  return (
    <>
      <h1 className="sr-only">{t('dashboard')}</h1>
      {children}
    </>
  );
}

function NoServers() {
  const { t } = useTranslation(['pages', 'settings']);

  return (
    <EmptyState
      icon={ServerIcon}
      title={t('settings:servers.noServersConnected')}
      description={t('dashboard.noServers')}
    >
      <Button asChild>
        <Link to="/settings/servers/connections">
          {t('settings:nav.sections.connections')}
          <ArrowRight />
        </Link>
      </Button>
    </EmptyState>
  );
}

export function Dashboard() {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: servers, isSuccess: serversLoaded } = useServers();

  if (user?.role === 'member') {
    return (
      <DashboardPage>
        <PersonalDashboard />
      </DashboardPage>
    );
  }
  if (user?.role === 'owner' && serversLoaded && servers.length === 0) {
    return (
      <DashboardPage>
        <NoServers />
      </DashboardPage>
    );
  }
  // Viewing as an admin shows what that admin lands on, with no toggle and no stored choice
  if (user?.impersonatedBy) {
    return (
      <DashboardPage>
        <ServerDashboard />
      </DashboardPage>
    );
  }

  const param = searchParams.get('view');
  const view = isView(param) ? param : (storedView() ?? 'admin');

  const select = (next: DashboardView) => {
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // storage is unavailable; the URL still carries the choice
    }
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.set('view', next);
        return params;
      },
      { replace: true }
    );
  };

  const toggle = <ViewToggle value={view} onChange={select} />;
  return (
    <DashboardPage>
      {view === 'me' ? (
        <PersonalDashboard actions={toggle} />
      ) : (
        <ServerDashboard actions={toggle} />
      )}
    </DashboardPage>
  );
}
