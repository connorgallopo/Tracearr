import {
  memo,
  useCallback,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import type { Server } from '@tracearr/shared';
import { RowErrorState } from '@/components/library/ErrorState';
import { Skeleton } from '@/components/ui/skeleton';
import {
  nextSortOrder,
  SortableTableHead,
  type SortOrder,
} from '@/components/ui/sortable-table-head';
import { TableCell, TableHead, TableRow } from '@/components/ui/table';
import { useIsMobile } from '@/hooks/use-mobile';
import { useIsNarrow } from '@/hooks/useIsNarrow';
import { compareText } from '@/lib/collation';
import { cn } from '@/lib/utils';
import { ServerName } from './ServerName';

/** From this many selected servers, per-server cards give way to one row per server. */
export const SERVER_ROWS_FROM = 4;

const NAME_COLUMN = 'server';
const NAME_WIDTH = 12;
/** Pixels to a rem at the browser's default text size. */
const REM = 16;

/** A shade along the right edge while columns continue past it. The card color covers it at the end. */
const SCROLL_CUE: CSSProperties = {
  background: [
    'linear-gradient(to left, oklch(var(--card)) 40%, transparent) right / 3rem 100% no-repeat local',
    'linear-gradient(to left, oklch(var(--foreground) / 0.14), transparent) right / 1.25rem 100% no-repeat scroll',
  ].join(', '),
};

/** The part of a TanStack query a row reads. */
export interface ServerQuery<T> {
  data: T | undefined;
  isError: boolean;
  refetch: () => unknown;
}

export interface ServerColumn<T> {
  id: string;
  header: string;
  /** A second line in the header, such as the scale the cells are drawn on. */
  headerNote?: string;
  /** Narrowest the column gets, in rem, before the table scrolls sideways. */
  width: number;
  /** The same where the values share a line under the name. */
  phoneWidth: number;
  cell: (data: T, server: Server) => ReactNode;
  /** What the column sorts by. A column without it does not sort. */
  sortValue?: (data: T) => number | null | undefined;
  numeric?: boolean;
}

interface Sort {
  column: string;
  order: SortOrder;
}

interface ServerTableProps<T> {
  /** Names the table for screen readers. */
  label: string;
  servers: Server[];
  /** Each server's own query, so one that is slow or failed holds up only its row. */
  queries: ReadonlyMap<string, ServerQuery<T>>;
  columns: ServerColumn<T>[];
  errorMessage: string;
  /** What a row opens to. Without it a row shows the name alone. */
  renderDetail?: (data: T, server: Server) => ReactNode;
  /** For values that keep changing: a sort sets the order once, and rows then stay where they are. */
  holdOrder?: boolean;
  /** Rows as low as their name button. */
  dense?: boolean;
}

/**
 * One row per server that opens in place. Where the columns do not fit beside the name, as on a
 * phone, the name takes a line of its own above the values.
 */
export function ServerTable<T>({
  label,
  servers,
  queries,
  columns,
  errorMessage,
  renderDetail,
  holdOrder = false,
  dense = false,
}: ServerTableProps<T>) {
  const { t } = useTranslation('common');
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const wideWidth = columns.reduce((sum, column) => sum + column.width, NAME_WIDTH);
  const tooNarrow = useIsNarrow(container, wideWidth * REM - 1);
  const stacked = useIsMobile() || tooNarrow;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<Sort | null>(null);
  const [heldOrder, setHeldOrder] = useState<readonly string[]>([]);

  const sortServers = ({ column: sortColumn, order }: Sort) => {
    const direction = order === 'asc' ? 1 : -1;
    const sortValue = columns.find((column) => column.id === sortColumn)?.sortValue;
    const valueOf = (server: Server) => {
      const data = queries.get(server.id)?.data;
      return data === undefined ? null : (sortValue?.(data) ?? null);
    };
    return [...servers].sort((a, b) => {
      if (sortColumn === NAME_COLUMN) return compareText(a.name, b.name) * direction;
      const left = valueOf(a);
      const right = valueOf(b);
      if (left === null || right === null) return Number(left === null) - Number(right === null);
      return (left - right) * direction;
    });
  };
  // A server the held order does not know yet goes last
  const heldPlace = (server: Server) => {
    const place = heldOrder.indexOf(server.id);
    return place === -1 ? heldOrder.length : place;
  };
  const sorted = !sort
    ? servers
    : holdOrder
      ? [...servers].sort((a, b) => heldPlace(a) - heldPlace(b))
      : sortServers(sort);

  const onSort = (column: string) => {
    const next = {
      column,
      order: nextSortOrder(
        column,
        sort?.column ?? '',
        sort?.order ?? 'desc',
        column === NAME_COLUMN ? 'asc' : 'desc'
      ),
    };
    setSort(next);
    if (holdOrder) setHeldOrder(sortServers(next).map((server) => server.id));
  };

  const toggle = useCallback((serverId: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(serverId)) next.add(serverId);
      return next;
    });
  }, []);

  const headerProps = {
    sortBy: sort?.column,
    sortOrder: sort?.order,
    onSort,
  };
  const nameHeader = (
    <SortableTableHead
      {...headerProps}
      field={NAME_COLUMN}
      colSpan={stacked ? columns.length : undefined}
      className={cn(
        '[&_button]:px-0! max-md:[&_button]:h-11',
        stacked ? 'h-auto' : 'bg-card sticky left-0 z-10 align-bottom'
      )}
    >
      {t('labels.server')}
    </SortableTableHead>
  );
  const widthOf = (column: ServerColumn<T>) => (stacked ? column.phoneWidth : column.width);
  const valueHeaders = columns.map((column) => {
    const className = cn(
      // A label too long for its column wraps, or breaks, and is never cut off
      'px-1.5 align-bottom wrap-anywhere whitespace-normal [&_button]:h-auto [&_button]:min-h-8 [&_button]:flex-wrap [&_button>span]:whitespace-normal',
      column.numeric &&
        !stacked &&
        'pr-2.5 text-right [&_button]:justify-end [&_button]:text-right',
      column.headerNote && '[&_button]:justify-start [&_button]:text-left',
      // Room for the label only, so the arrow shows on the column in use
      stacked &&
        'h-auto pb-2 tracking-normal normal-case first:pl-0 aria-[sort=none]:[&_svg]:hidden [&_button]:content-end [&_button]:items-end [&_button]:justify-start [&_button]:py-0 [&_button]:text-left [&_button]:tracking-normal [&_button]:normal-case'
    );
    const header = column.headerNote ? (
      <>
        {column.header}{' '}
        <span className="block font-normal tracking-normal normal-case">{column.headerNote}</span>
      </>
    ) : (
      column.header
    );
    return column.sortValue ? (
      <SortableTableHead
        key={column.id}
        {...headerProps}
        field={column.id}
        className={cn(
          className,
          '[&_button]:px-0! max-md:[&_button]:min-h-11 max-md:[&_button]:w-full'
        )}
      >
        {header}
      </SortableTableHead>
    ) : (
      <TableHead key={column.id} className={className}>
        {/* As high as the button of a head that sorts, so the labels line up */}
        <span className={cn(!stacked && 'flex min-h-8 items-center')}>{header}</span>
      </TableHead>
    );
  });

  const sortedHeader =
    sort?.column === NAME_COLUMN
      ? t('labels.server')
      : columns.find((column) => column.id === sort?.column)?.header;
  const minWidth = stacked
    ? columns.reduce((sum, column) => sum + column.phoneWidth, 0)
    : wideWidth;

  return (
    <div ref={container} className="@container">
      <span role="status" className="sr-only">
        {sort &&
          sortedHeader &&
          t(sort.order === 'asc' ? 'table.sortedAscending' : 'table.sortedDescending', {
            column: sortedHeader,
          })}
      </span>
      <div className="relative scrollbar-thin overflow-x-auto" style={SCROLL_CUE}>
        <table
          aria-label={label}
          className="w-full table-fixed text-sm"
          style={{ minWidth: `${minWidth}rem` }}
        >
          {/* On a phone the first row spans every column, so the widths cannot come from it */}
          <colgroup>
            {!stacked && <col style={{ width: `${NAME_WIDTH}rem` }} />}
            {columns.map((column) => (
              <col key={column.id} style={{ width: `${widthOf(column)}rem` }} />
            ))}
          </colgroup>
          <thead className="border-b">
            {stacked && <tr>{nameHeader}</tr>}
            <tr>
              {!stacked && nameHeader}
              {valueHeaders}
            </tr>
          </thead>
          {sorted.map((server) => {
            const query = queries.get(server.id);
            const data = query?.data;
            const failed = data === undefined && query?.isError === true;
            const loading = data === undefined && !failed;
            const isOpen = open.has(server.id) && !failed;
            const detailId = `${id}-${server.id}`;

            const name = (
              <th
                scope={stacked ? 'rowgroup' : 'row'}
                colSpan={stacked ? columns.length : undefined}
                className={cn(
                  'text-left align-middle font-medium',
                  !stacked && cn('bg-card sticky left-0 z-10 pr-3', !dense && 'py-1')
                )}
              >
                {renderDetail ? (
                  <RowOpener
                    server={server}
                    detailId={detailId}
                    isOpen={isOpen}
                    failed={failed}
                    stacked={stacked}
                    onToggle={toggle}
                  />
                ) : (
                  <div
                    data-retry-focus
                    tabIndex={-1}
                    className={cn(
                      'focus-visible:ring-ring/(--ring-alpha) flex min-h-9 items-center rounded-md px-1 py-1 outline-none focus-visible:ring-[3px] focus-visible:ring-inset',
                      stacked && 'sticky left-0 w-[100cqw]'
                    )}
                  >
                    <ServerName server={server} className="min-w-0" />
                  </div>
                )}
              </th>
            );
            const values = failed ? (
              <TableCell
                colSpan={columns.length}
                className={cn('whitespace-normal', stacked && 'pt-1 pl-0')}
              >
                {/* Kept beside the pinned name, or inside the phone, however wide the table is */}
                <div
                  className="sticky max-w-full"
                  style={
                    stacked
                      ? { left: 0, width: '100cqw' }
                      : { left: `${NAME_WIDTH}rem`, width: `calc(100cqw - ${NAME_WIDTH}rem)` }
                  }
                >
                  <RowErrorState message={errorMessage} onRetry={() => void query.refetch()} />
                </div>
              </TableCell>
            ) : (
              columns.map((column) => (
                <TableCell
                  key={column.id}
                  className={cn(
                    'px-1.5 wrap-break-word whitespace-normal',
                    dense && 'py-0',
                    column.numeric && 'tabular-nums',
                    column.numeric && !stacked && 'pr-2.5 text-right',
                    stacked && 'pt-1 align-top text-xs first:pl-0',
                    stacked && dense && 'pt-0 pb-2'
                  )}
                >
                  {data === undefined ? (
                    <Skeleton className="h-4 w-full" />
                  ) : (
                    column.cell(data, server)
                  )}
                </TableCell>
              ))
            );

            return (
              <tbody key={server.id} data-retry-scope className="border-b last:border-0">
                {stacked && <tr>{name}</tr>}
                <TableRow
                  aria-busy={loading || undefined}
                  className="border-0 hover:bg-transparent"
                >
                  {!stacked && name}
                  {values}
                </TableRow>
                {renderDetail && isOpen && (
                  <tr id={detailId}>
                    <td colSpan={columns.length + (stacked ? 0 : 1)} className="pb-3">
                      <div className="bg-card-raised sticky left-0 w-[100cqw] rounded-lg p-4 max-md:p-3">
                        {data === undefined ? (
                          <Skeleton className="h-32 w-full" />
                        ) : (
                          renderDetail(data, server)
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            );
          })}
        </table>
      </div>
    </div>
  );
}

/** The name that opens a row. Memoized, since values can change every few seconds and it does not. */
const RowOpener = memo(function RowOpener({
  server,
  detailId,
  isOpen,
  failed,
  stacked,
  onToggle,
}: {
  server: Server;
  detailId: string;
  isOpen: boolean;
  failed: boolean;
  stacked: boolean;
  onToggle: (serverId: string) => void;
}) {
  return (
    <button
      type="button"
      data-retry-focus
      aria-expanded={isOpen}
      aria-controls={isOpen ? detailId : undefined}
      aria-disabled={failed || undefined}
      onClick={() => !failed && onToggle(server.id)}
      className={cn(
        'hover:bg-muted/50 focus-visible:ring-ring/(--ring-alpha) flex min-h-9 w-full items-center gap-2 rounded-md px-1 py-1 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-inset max-md:min-h-11',
        stacked && 'sticky left-0 w-[100cqw]'
      )}
    >
      <ChevronRight
        aria-hidden="true"
        className={cn(
          'text-muted-foreground size-4 shrink-0 transition-transform',
          isOpen && 'rotate-90'
        )}
      />
      <ServerName server={server} className="min-w-0" />
    </button>
  );
});
