import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';
import { Link } from 'react-router';
import { SERVER_PROFILES, type LiveStatsState, type Server } from '@tracearr/shared';
import { Skeleton } from '@/components/ui/skeleton';
import { useSocket } from '@/hooks/useSocket';
import { isPluginFault } from '@/lib/serverType';
import { cn } from '@/lib/utils';

export const isMissingReading = (state: LiveStatsState, value: string | null) =>
  state === 'noData' || state === 'notSupported' || (value === null && state !== 'pending');

/** Says why a server has no value to print. */
export function MissingReading({
  server,
  state,
  answers = false,
}: {
  server: Pick<Server, 'id' | 'type'>;
  state: LiveStatsState;
  /** The server sends its other numbers, so this one is missing because nothing happens. */
  answers?: boolean;
}) {
  const { t } = useTranslation(['pages', 'common']);
  const { unhealthyServers, serverConnectionStatuses } = useSocket();

  if (state !== 'noData') return t('dashboard.resources.notReported');
  const down = unhealthyServers.find(({ serverId }) => serverId === server.id);
  if (down) {
    return down.reason === 'unauthorized'
      ? t('dashboard.resources.tokenRejected')
      : t('common:states.unreachable');
  }
  if (answers) return t('dashboard.resources.noTraffic');

  // Members have no connection statuses, and no access to the page that fixes this
  const connection = serverConnectionStatuses.get(server.id);
  const needsPlugin =
    SERVER_PROFILES[server.type].hostStats === 'ssePlugin' && connection?.mode === 'polling';
  if (!needsPlugin) return t('common:empty.noData');
  return (
    <Link
      to="/settings/servers/connections"
      className="hover:text-foreground focus-visible:ring-ring/(--ring-alpha) inline-flex items-center rounded-sm underline underline-offset-2 outline-none focus-visible:ring-[3px] max-md:min-h-11"
    >
      {t(
        isPluginFault(connection.pluginIssue)
          ? 'dashboard.resources.pluginProblem'
          : 'dashboard.resources.needsPlugin'
      )}
    </Link>
  );
}

/** A server's current value. An old one is dimmed and carries a clock; nothing around it moves. */
export function LiveValue({ state, value }: { state: LiveStatsState; value: string | null }) {
  const { t } = useTranslation(['pages', 'common']);
  if (value === null) {
    return (
      <>
        <Skeleton className="inline-block h-3.5 w-9 align-middle" />
        <span className="sr-only">{t('common:states.loading')}</span>
      </>
    );
  }
  const old = state === 'stale';
  const label = t('dashboard.resources.lastReading');
  return (
    <span
      title={old ? label : undefined}
      className={cn(
        // Room for the clock at all times, so the value stays put when it appears
        'relative pr-4 whitespace-nowrap tabular-nums',
        old ? 'text-muted-foreground' : 'font-medium'
      )}
    >
      {value}
      {old && (
        <>
          <Clock aria-hidden="true" className="absolute top-1/2 right-0 size-3 -translate-y-1/2" />
          <span className="sr-only">{label}</span>
        </>
      )}
    </span>
  );
}
