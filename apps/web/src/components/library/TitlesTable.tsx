import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, type LucideIcon } from 'lucide-react';
import type { Server } from '@tracearr/shared';
import { ServerNames } from '@/components/server';
import { DataTablePager } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { SortableTableHead, type SortOrder } from '@/components/ui/sortable-table-head';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { usePagerLabels } from '@/components/users/detail/usePagerLabels';
import { useElementWidth } from '@/hooks/useElementWidth';
import { cn } from '@/lib/utils';
import { MediaTypeBadge } from './badges';

/** What a value and the title need in px to sit side by side. */
const VALUE_WIDTH = 96;
const TITLE_WIDTH = 200;
const TITLE_AND_SERVERS_WIDTH = 400;

const HEAD =
  'px-2 whitespace-normal [&_button]:h-auto [&_button]:min-h-8 [&_button]:px-0! [&_button]:text-left [&_button>span]:whitespace-normal';
// Room for the label only, so the arrow shows on the column in use
const STACKED_HEAD =
  'flex h-auto min-h-9 items-center px-1 tracking-normal wrap-anywhere normal-case aria-[sort=none]:[&_svg]:hidden max-md:[&_button]:min-h-11 [&_button]:w-full [&_button]:flex-wrap [&_button]:justify-start [&_button]:gap-x-1 [&_button]:tracking-normal [&_button]:normal-case';
// Heads on two lines: their labels meet between the 44 px targets of a phone
const UPPER_HEAD = 'max-md:[&_button]:items-end max-md:[&_button]:pb-1';
const LOWER_HEAD = 'max-md:items-start max-md:[&_button]:items-start';

interface TitleRow {
  id: string;
  title: string;
  year?: number | null;
  /** A second line, such as the episode of a show. */
  subtitle?: string | null;
  /** Shown as a badge, where the list holds more than one type. */
  mediaType?: string;
  serverIds?: string[];
}

interface TitlesTableProps<Item, SortBy extends string> {
  items: Item[] | undefined;
  isLoading?: boolean;
  /** Left out where the list is short enough to show whole. */
  paging?: {
    page: number;
    pagination: { pageSize: number; total: number } | undefined;
    onPageChange: (page: number) => void;
  };
  /** Left out where the order is fixed. */
  sort?: { sortBy: SortBy; sortOrder: SortOrder; onSort: (field: SortBy) => void };
  titleHeader: string;
  /** Set where the list can be sorted by title. */
  titleField?: SortBy;
  titleOf: (item: Item) => TitleRow;
  columns: { id: string; field?: SortBy; header: string; cell: (item: Item) => ReactNode }[];
  /** Grid columns of the values while they sit under the title. */
  stackedGrid: string;
  /** Puts the first value on the title's line there, in the last grid column. */
  stackedBesideTitle?: boolean;
  /** What the title needs in px, where the values are known to fit beside less or more of it. */
  titleWidth?: number;
  /** What a row opens to. */
  renderDetail?: (item: Item) => ReactNode;
  empty: { icon: LucideIcon; title: string; description?: string };
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

/**
 * Titles with a few values each. With several servers it names the ones that own a title. Where the
 * values do not fit beside the title they sit under it.
 */
export function TitlesTable<Item, SortBy extends string>({
  items,
  isLoading,
  paging,
  sort,
  titleHeader,
  titleField,
  titleOf,
  columns,
  stackedGrid,
  stackedBesideTitle = false,
  titleWidth,
  renderDetail,
  empty,
  selectedServers = [],
  isMultiServer = false,
}: TitlesTableProps<Item, SortBy>) {
  const { t } = useTranslation(['pages', 'common']);
  const { ref, width } = useElementWidth();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const neededWidth =
    columns.length * VALUE_WIDTH +
    (titleWidth ?? (isMultiServer ? TITLE_AND_SERVERS_WIDTH : TITLE_WIDTH));
  const stacked = width > 0 && width < neededWidth;

  if (isLoading) {
    return (
      <div className="flex h-48 items-center justify-center">
        <div className="text-muted-foreground">{t('common:states.loading')}</div>
      </div>
    );
  }

  if (!items?.length) return <EmptyState {...empty} />;

  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const row = stacked ? cn('grid', stackedGrid) : undefined;
  const block = stacked ? 'block' : undefined;
  const titleSpan = stackedBesideTitle ? 'col-start-1 -col-end-2' : 'col-span-full';
  const head = (key: string, header: string, field: SortBy | undefined, className?: string) =>
    !sort || field === undefined ? (
      <TableHead key={key} className={cn(HEAD, stacked && STACKED_HEAD, className)}>
        {header}
      </TableHead>
    ) : (
      <SortableTableHead
        key={key}
        field={field}
        {...sort}
        className={cn(HEAD, stacked && STACKED_HEAD, className)}
      >
        {header}
      </SortableTableHead>
    );

  return (
    <div ref={ref} className="space-y-4">
      <Table className={block}>
        <TableHeader className={block}>
          <TableRow className={row}>
            {head(
              'title',
              titleHeader,
              titleField,
              !stacked ? 'w-1/2' : titleField === undefined ? 'sr-only' : cn(titleSpan, UPPER_HEAD)
            )}
            {columns.map(({ id, field, header }, index) =>
              head(
                id,
                header,
                field,
                cn(
                  stacked &&
                    titleField !== undefined &&
                    (stackedBesideTitle && index === 0 ? UPPER_HEAD : LOWER_HEAD)
                )
              )
            )}
          </TableRow>
        </TableHeader>
        <TableBody className={block}>
          {items.map((item) => {
            const { id, title, year, subtitle, mediaType, serverIds = [] } = titleOf(item);
            const isOpen = open.has(id);
            return (
              <Fragment key={id}>
                <TableRow
                  className={cn(row, renderDetail && 'cursor-pointer', isOpen && 'border-0')}
                  onClick={renderDetail && (() => toggle(id))}
                >
                  <TableCell
                    className={cn('whitespace-normal', stacked && ['px-1 pb-0', titleSpan])}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <Title
                        className="flex min-w-0 items-center gap-2 text-left"
                        {...(renderDetail && { isOpen })}
                      >
                        {mediaType && <MediaTypeBadge mediaType={mediaType} />}
                        <span>
                          <span className="font-medium">{title}</span>
                          {year && <span className="text-muted-foreground ml-1">({year})</span>}
                          {subtitle && (
                            <span className="text-muted-foreground block text-xs">{subtitle}</span>
                          )}
                        </span>
                      </Title>
                      {isMultiServer && (
                        <ServerNames
                          servers={selectedServers.filter((server) =>
                            serverIds.includes(server.id)
                          )}
                        />
                      )}
                    </div>
                  </TableCell>
                  {columns.map(({ id: columnId, field, cell }) => (
                    <TableCell
                      key={columnId}
                      className={cn(
                        'tabular-nums',
                        field !== undefined && field === sort?.sortBy && 'font-medium',
                        stacked && 'px-1 whitespace-normal'
                      )}
                    >
                      {cell(item)}
                    </TableCell>
                  ))}
                </TableRow>
                {renderDetail && isOpen && (
                  <tr className={cn('border-b', block)}>
                    <td colSpan={columns.length + 1} className={cn('bg-muted/30 px-4 py-3', block)}>
                      {renderDetail(item)}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>

      {paging?.pagination && <Pager {...paging} pagination={paging.pagination} />}
    </div>
  );
}

/** The title of a row. In a row that opens it is a button, and its click reaches the row. */
function Title({
  isOpen,
  className,
  children,
}: {
  isOpen?: boolean;
  className: string;
  children: ReactNode;
}) {
  if (isOpen === undefined) return <span className={className}>{children}</span>;
  return (
    <button
      type="button"
      aria-expanded={isOpen}
      className={cn(
        'focus-visible:ring-ring/(--ring-alpha) cursor-pointer rounded-md outline-none focus-visible:ring-[3px] max-md:min-h-11',
        className
      )}
    >
      <ChevronRight
        aria-hidden="true"
        className={cn('size-4 shrink-0 transition-transform', isOpen && 'rotate-90')}
      />
      {children}
    </button>
  );
}

function Pager({
  page,
  pagination,
  onPageChange,
}: {
  page: number;
  pagination: { pageSize: number; total: number };
  onPageChange: (page: number) => void;
}) {
  const pageCount = Math.ceil(pagination.total / pagination.pageSize);
  return (
    <DataTablePager
      page={page}
      pageCount={pageCount}
      canPrevious={page > 1}
      canNext={page < pageCount}
      onPrevious={() => onPageChange(page - 1)}
      onNext={() => onPageChange(page + 1)}
      onPage={onPageChange}
      labels={usePagerLabels(page, pageCount)}
      className="px-2"
    />
  );
}
