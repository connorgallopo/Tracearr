import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Server } from '@tracearr/shared';
import { ShareTrack } from '@/components/library/ShareList';
import { SERVER_ROWS_FROM, ServerDot } from '@/components/server';
import { cn } from '@/lib/utils';
import { LineKey, serverLineColor, UNNAMED_LINE_COLOR } from './serverLines';

export interface ServerPickEntry {
  server: Server;
  /** What the list is sorted by, largest first. Null goes last. */
  amount: number | null;
  value: string;
}

/**
 * The server a chart shows in its own color: the one under the pointer, else the chosen one. Only
 * from four servers, as fewer all have their color.
 */
export function useNamedServer(servers: Server[]) {
  const [pickedId, setPicked] = useState<string | null>(null);
  const [pointedId, setPointed] = useState<string | null>(null);
  const many = servers.length >= SERVER_ROWS_FROM;
  const serverOf = (id: string | null) =>
    many ? servers.find((server) => server.id === id) : undefined;
  const picked = serverOf(pickedId);
  return {
    picked,
    named: serverOf(pointedId) ?? picked,
    onPick: many ? setPicked : undefined,
    onPoint: setPointed,
  };
}

interface ServerPickListProps {
  /** Names the list for screen readers. */
  label: string;
  total: { name: string; value: string; color?: string };
  entries: ServerPickEntry[];
  /** What the servers are drawn as in the chart. */
  marker: 'dot' | 'line';
  /** Draws a bar per server, measured against the largest. For values that start at zero. */
  bars?: boolean;
  /** The server chosen in the list. */
  picked?: Server;
  /** The server the chart shows in color. The keys of the others are gray, like their lines. */
  named?: Server;
  /** Makes the rows buttons. Called with null when the picked server is chosen again. */
  onPick?: (serverId: string | null) => void;
  /** The server under the pointer or focus, null when it leaves. */
  onPoint?: (serverId: string | null) => void;
}

const ROW =
  'col-span-full -mx-2 grid min-h-7 grid-cols-subgrid items-center gap-y-1 rounded-md px-2 py-1 text-left';

/** The servers behind a chart with the number each contributes, largest first, under the total. */
export function ServerPickList({
  label,
  total,
  entries,
  marker,
  bars = false,
  picked,
  named,
  onPick,
  onPoint,
}: ServerPickListProps) {
  const { t } = useTranslation('pages');
  const many = entries.length >= SERVER_ROWS_FROM;
  const largest = Math.max(0, ...entries.map(({ amount }) => amount ?? 0));
  // The key keeps the place its server has in the chart, wherever the row goes
  const rows = entries
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => (b.amount ?? -1) - (a.amount ?? -1));
  const perColumn = Math.ceil(rows.length / 2);
  const cells = (key: ReactNode, name: string, value: string, percent?: number) => (
    <>
      <span className="flex justify-center">{key}</span>
      <span className="min-w-0 wrap-anywhere">{name}</span>
      {percent !== undefined && (
        // Below the name where the two do not fit beside each other
        <ShareTrack
          percent={percent}
          className="col-span-2 col-start-2 row-start-2 @md:col-span-1 @md:col-start-3 @md:row-start-1"
        />
      )}
      <span
        className={cn(
          'text-right font-medium whitespace-nowrap tabular-nums',
          bars && '@md:col-start-4'
        )}
      >
        {value}
      </span>
    </>
  );

  return (
    <div className="@container">
      {onPick && (
        <p className="text-muted-foreground mb-1 text-xs">{t('statsBandwidth.chooseServer')}</p>
      )}
      <ul
        aria-label={label}
        className={cn(
          'grid gap-x-2 text-xs',
          'grid-cols-[1.125rem_minmax(0,1fr)_auto]',
          bars && '@md:grid-cols-[1.125rem_minmax(0,1fr)_minmax(2rem,1fr)_auto]',
          many &&
            (bars
              ? '@4xl:grid-cols-[1.125rem_minmax(0,1fr)_minmax(2rem,1fr)_auto_1rem_1.125rem_minmax(0,1fr)_minmax(2rem,1fr)_auto]'
              : '@2xl:grid-cols-[1.125rem_minmax(0,1fr)_auto_1rem_1.125rem_minmax(0,1fr)_auto]')
        )}
      >
        <li className="col-span-full mb-1 grid grid-cols-subgrid border-b pb-1">
          <div className={cn(ROW, 'font-medium')}>
            {cells(total.color && <LineKey color={total.color} />, total.name, total.value)}
          </div>
        </li>
        {rows.map(({ server, amount, value, index }, place) => {
          const color =
            many && server.id !== named?.id ? UNNAMED_LINE_COLOR : serverLineColor(server, index);
          const content = cells(
            marker === 'line' ? (
              <LineKey color={color} index={many ? 0 : index} />
            ) : (
              <ServerDot color={color} />
            ),
            server.name,
            value,
            bars ? (largest > 0 ? ((amount ?? 0) / largest) * 100 : 0) : undefined
          );
          return (
            <li
              key={server.id}
              // Two columns read down the first, then down the second, below the row of the total
              style={{ '--row': (place % perColumn) + 2 } as CSSProperties}
              className={cn(
                'col-span-3 grid grid-cols-subgrid',
                bars && '@md:col-span-4',
                many && (bars ? '@4xl:row-(--row)' : '@2xl:row-(--row)'),
                many && place >= perColumn && (bars ? '@4xl:col-start-6' : '@2xl:col-start-5')
              )}
            >
              {onPick ? (
                <button
                  type="button"
                  aria-pressed={picked?.id === server.id}
                  onClick={() => onPick(picked?.id === server.id ? null : server.id)}
                  onPointerEnter={(event) => event.pointerType !== 'touch' && onPoint?.(server.id)}
                  onPointerLeave={() => onPoint?.(null)}
                  onFocus={() => onPoint?.(server.id)}
                  onBlur={() => onPoint?.(null)}
                  className={cn(
                    ROW,
                    'hover:bg-muted/50 aria-pressed:bg-muted focus-visible:ring-ring/(--ring-alpha) outline-none focus-visible:ring-[3px] max-md:min-h-11'
                  )}
                >
                  {content}
                </button>
              ) : (
                <div className={ROW}>{content}</div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
