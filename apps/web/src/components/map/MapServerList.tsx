import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { LocationStats, Server } from '@tracearr/shared';
import { ServerName } from '@/components/server';
import { formatNumber } from '@/lib/formatters';

interface MapServerListProps {
  servers: Server[];
  locations: LocationStats[];
  picked: string | null;
  /** Called with null when the picked server is chosen again. */
  onPick: (serverId: string | null) => void;
}

/** Every selected server with its streams, the busiest first. Choosing one leaves only its circles in color. */
export function MapServerList({ servers, locations, picked, onPick }: MapServerListProps) {
  const { t } = useTranslation('pages');
  const { rows, most } = useMemo(() => {
    const counts = new Map<string, number>();
    for (const location of locations) {
      for (const { serverId, count } of location.servers ?? []) {
        counts.set(serverId, (counts.get(serverId) ?? 0) + count);
      }
    }
    const rows = servers
      .map((server) => ({ server, count: counts.get(server.id) ?? 0 }))
      .sort((a, b) => b.count - a.count);
    return { rows, most: rows[0]?.count ?? 0 };
  }, [servers, locations]);

  return (
    <ul
      aria-label={t('library.watch.binge.columns.servers')}
      className="h-full scrollbar-thin overflow-auto"
    >
      {rows.map(({ server, count }) => (
        <li key={server.id}>
          <button
            type="button"
            aria-pressed={picked === server.id}
            onClick={() => onPick(picked === server.id ? null : server.id)}
            className="hover:bg-muted/60 aria-pressed:bg-muted focus-visible:ring-ring/(--ring-alpha) relative flex min-h-11 w-full items-center justify-between gap-3 px-4 py-2 text-left text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-inset"
          >
            <ServerName server={server} className="min-w-0 font-medium" />
            <span className="shrink-0 font-medium tabular-nums">{formatNumber(count)}</span>
            <span
              aria-hidden="true"
              className="bg-primary/50 absolute bottom-0 left-0 h-0.5"
              style={{ width: `${most > 0 ? (count / most) * 100 : 0}%` }}
            />
          </button>
        </li>
      ))}
    </ul>
  );
}
