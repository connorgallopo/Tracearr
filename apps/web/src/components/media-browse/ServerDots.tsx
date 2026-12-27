import { useTranslation } from 'react-i18next';
import type { ServerType } from '@tracearr/shared';
import { ShortName } from '@/components/server';
import { formatList } from '@/lib/listFormat';
import { serverColor } from '@/lib/serverColors';
import { cn } from '@/lib/utils';
import { dedupeServersById } from './dedupeServersById';

export interface ServerDotEntry {
  serverId: string;
  name: string;
  type: ServerType;
  color?: string | null;
  /** True when there are several servers to tell apart; a dot alone does not say which one it is. */
  named?: boolean;
}

interface ServerDotsProps {
  servers: ServerDotEntry[];
  className?: string;
}

/**
 * Calm per-card server indicator carrying one combined aria-label ("On Plex and Jellyfin"). With
 * one server it is a dot. With several it names the title's server, or counts them.
 */
export function ServerDots({ servers: rawServers, className }: ServerDotsProps) {
  const { t, i18n } = useTranslation(['pages', 'common']);
  const servers = dedupeServersById(rawServers);
  const [first] = servers;

  if (!first) return null;

  const names = servers.map((server) => server.name);
  const label = t('media.posterCard.onServers', { servers: formatList(i18n.language, names) });
  const named = servers.some((server) => server.named);
  const counted = named && servers.length > 1;

  return (
    <span
      className={cn('inline-flex max-w-full items-center gap-1', className)}
      role="img"
      aria-label={label}
      title={named ? label : undefined}
    >
      {!counted &&
        servers.map((server) => (
          <span
            key={server.serverId}
            aria-hidden="true"
            className="bg-muted-foreground h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: serverColor(server.color) }}
          />
        ))}
      {named && (
        <span className="min-w-0 text-xs">
          {counted ? (
            t('common:count.server', { count: servers.length })
          ) : (
            <ShortName name={first.name} />
          )}
        </span>
      )}
    </span>
  );
}
