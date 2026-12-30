import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import {
  formatEpisodeLabel,
  type DuplicateDoubt,
  type DuplicateGroup,
  type DuplicateKind,
  type LibraryDuplicatesQueryInput,
  type Server,
} from '@tracearr/shared';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DUPLICATES_PAGE_SIZE, useLibraryDuplicates } from '@/hooks/queries/useLibrary';
import { formatBytes, formatNumber, formatPercent } from '@/lib/formatters';
import { getMediaDisplay } from '@/lib/utils';
import { copiesOf, distinctCopies, qualityOf, resolutionColor } from './duplicateCopies';
import { DuplicateFiles } from './DuplicateFiles';
import { InlineErrorState } from './ErrorState';
import { TitlesTable } from './TitlesTable';

type SortBy = LibraryDuplicatesQueryInput['sortBy'];

interface ListState {
  page: number;
  sortBy: SortBy;
  sortOrder: SortOrder;
}

const FIRST_PAGE: ListState = { page: 1, sortBy: 'size', sortOrder: 'desc' };

const TAB_KEYS = {
  duplicate: 'library.storage.duplicateTabs.duplicates',
  possible: 'library.storage.duplicateTabs.possible',
  version: 'library.storage.duplicateTabs.versions',
} as const satisfies Record<DuplicateKind, string>;
const KINDS = ['duplicate', 'possible', 'version'] as const satisfies DuplicateKind[];

const DOUBT_KEYS = {
  name: 'library.storage.duplicateDoubt.name',
  year: 'library.storage.duplicateDoubt.year',
  episode: 'library.storage.duplicateDoubt.episode',
  part: 'library.storage.duplicateDoubt.part',
  length: 'library.storage.duplicateDoubt.length',
  unproven: 'library.storage.duplicateDoubt.unproven',
} as const satisfies Record<DuplicateDoubt, string>;

/** The first item speaks for its group. */
function titleOf(group: DuplicateGroup) {
  const first = group.items[0];
  const { title, subtitle } = getMediaDisplay({
    mediaType: first?.mediaType ?? null,
    mediaTitle: first?.title ?? '',
    grandparentTitle: first?.grandparentTitle,
    artistName: first?.grandparentTitle,
    albumName: first?.parentTitle,
  });
  const episode = formatEpisodeLabel(first?.seasonNumber, first?.episodeNumber, {
    mediaType: first?.mediaType,
  });
  return {
    id: group.matchKey,
    title,
    subtitle: [episode, subtitle].filter(Boolean).join(' '),
    // An episode's year is not the year of the show it is listed under
    year: first?.grandparentTitle ? null : first?.year,
    mediaType: first?.mediaType,
  };
}

/** Parts of a size side by side, drawn against `scale`, with a value the text says in full. */
function SizeBar({
  parts,
  scale,
  children,
}: {
  parts: { bytes: number; className?: string; color?: string }[];
  scale: number;
  children: ReactNode;
}) {
  const total = parts.reduce((sum, { bytes }) => sum + bytes, 0);
  const share = (bytes: number, whole: number) => (whole > 0 ? (bytes / whole) * 100 : 0);
  return (
    <div className="flex min-w-20 items-center gap-2 lg:min-w-56">
      <div aria-hidden="true" className="bg-muted h-2 flex-1 overflow-hidden rounded-full">
        <div
          className="flex h-full gap-px overflow-hidden rounded-full"
          style={{ width: `${share(total, scale)}%` }}
        >
          {parts.map(({ bytes, className, color }, index) => (
            <div
              key={index}
              data-slot="size-part"
              className={className}
              style={{ width: `${share(bytes, total)}%`, backgroundColor: color }}
            />
          ))}
        </div>
      </div>
      {children}
    </div>
  );
}

interface DuplicatesTableProps {
  serverIds: string[];
  isMultiServer: boolean;
  selectedServers: Server[];
}

/**
 * Titles stored as more than one file. What only may be one title and what comes in 4K and below
 * have tabs of their own, as long as there is something in them. A row opens to its files.
 */
export function DuplicatesTable({
  serverIds,
  isMultiServer,
  selectedServers,
}: DuplicatesTableProps) {
  const { t } = useTranslation(['pages', 'common']);
  const [kind, setKind] = useState<DuplicateKind>('duplicate');
  const [lists, setLists] = useState<Record<DuplicateKind, ListState>>({
    duplicate: FIRST_PAGE,
    possible: FIRST_PAGE,
    version: FIRST_PAGE,
  });
  const { page, sortBy, sortOrder } = lists[kind];
  const update = (change: Partial<ListState>) =>
    setLists((current) => ({ ...current, [kind]: { ...current[kind], ...change } }));

  // Keeps the counts on the tabs while a page of one of the lists loads
  const first = useLibraryDuplicates(serverIds);
  const list = useLibraryDuplicates(serverIds, kind, page, sortBy, sortOrder);
  const groups = list.data?.duplicates ?? [];

  // Deleted files or fewer servers can leave fewer pages than the one shown
  const pageCount = Math.max(
    1,
    Math.ceil((list.data?.pagination.total ?? 0) / DUPLICATES_PAGE_SIZE)
  );
  if (list.data && page > pageCount) update({ page: pageCount });

  const counts = (list.data ?? first.data)?.summary.groupsByKind;
  const tabs = KINDS.filter(
    (tab) => tab === 'duplicate' || tab === kind || (counts?.[tab] ?? 0) > 0
  );

  const size = {
    id: 'size',
    field: 'size' as const,
    header: t('common:labels.size'),
    cell: (group: DuplicateGroup) => formatBytes(group.totalStorageBytes),
  };
  const copies = {
    id: 'copies',
    header: t('library.storage.colCopies'),
    cell: (group: DuplicateGroup) => formatNumber(group.countedFiles),
  };

  const scale = Math.max(
    0,
    ...groups.map((group) => (kind === 'duplicate' ? group.countedBytes : group.totalStorageBytes))
  );
  const columns = {
    duplicate: [
      {
        ...size,
        header: t('library.storage.colRecoverable'),
        cell: (group: DuplicateGroup) => formatBytes(group.potentialSavingsBytes),
      },
      copies,
      {
        id: 'share',
        header: t('library.storage.libraries.columns.share'),
        cell: ({ potentialSavingsBytes: freed, countedBytes: total }: DuplicateGroup) => (
          <SizeBar
            scale={scale}
            parts={[
              { bytes: total - freed, className: 'bg-muted-foreground/60' },
              { bytes: freed, className: 'bg-primary' },
            ]}
          >
            <span className="text-muted-foreground w-10 text-right text-xs">
              <span className="sr-only">
                {t('library.storage.sizeOfTotal', {
                  size: formatBytes(freed),
                  total: formatBytes(total),
                })}
              </span>{' '}
              {formatPercent(total > 0 ? (freed / total) * 100 : 0, 0)}
            </span>
          </SizeBar>
        ),
      },
    ],
    possible: [
      size,
      copies,
      {
        id: 'doubt',
        header: t('library.storage.colWhyUnsure'),
        cell: ({ doubt }: DuplicateGroup) =>
          doubt && (
            <span className="text-muted-foreground whitespace-normal">{t(DOUBT_KEYS[doubt])}</span>
          ),
      },
    ],
    version: [
      {
        ...size,
        header: t('library.storage.colUhdSize'),
        cell: ({ uhd }: DuplicateGroup) => (uhd ? formatBytes(uhd.bytes) : '—'),
      },
      {
        id: 'plays',
        field: 'plays' as const,
        header: t('library.storage.colUhdPlays'),
        cell: ({ uhd }: DuplicateGroup) => (uhd?.plays == null ? '—' : formatNumber(uhd.plays)),
      },
      {
        id: 'resolutions',
        header: t('library.storage.colSizeByResolution'),
        cell: (group: DuplicateGroup) => {
          const files = distinctCopies(copiesOf(group));
          return (
            <SizeBar
              scale={scale}
              parts={files.map((copy) => ({
                bytes: copy.file.fileSize ?? 0,
                color: resolutionColor(copy),
              }))}
            >
              <span className="text-muted-foreground w-16 text-right text-xs">
                <span className="sr-only">
                  {files
                    .map((copy) => `${qualityOf(copy)} ${formatBytes(copy.file.fileSize)}`)
                    .join(', ')}
                </span>{' '}
                {formatBytes(group.totalStorageBytes)}
              </span>
            </SizeBar>
          );
        },
      },
    ],
  }[kind];

  const table =
    list.isError && !list.data ? (
      <InlineErrorState
        message={t('library.storage.duplicatesFailed')}
        onRetry={() => void list.refetch()}
      />
    ) : (
      <TitlesTable
        key={kind}
        items={groups}
        isLoading={list.isLoading}
        paging={{
          page,
          pagination: list.data?.pagination,
          onPageChange: (next) => update({ page: next }),
        }}
        sort={{
          sortBy,
          sortOrder,
          onSort: (field: SortBy) =>
            update({
              page: 1,
              sortBy: field,
              sortOrder: nextSortOrder(field, sortBy, sortOrder, field === 'size' ? 'desc' : 'asc'),
            }),
        }}
        titleHeader={t('library.storage.colTitle')}
        titleField="title"
        titleOf={titleOf}
        stackedGrid="grid-cols-[minmax(0,10fr)_minmax(0,7fr)_minmax(0,14fr)]"
        columns={columns}
        renderDetail={(group) => (
          <DuplicateFiles group={group} servers={selectedServers} isMultiServer={isMultiServer} />
        )}
        empty={{
          icon: Copy,
          title:
            kind === 'duplicate'
              ? t('library.storage.noDuplicatesTitle')
              : t('common:empty.noResults'),
        }}
      />
    );

  if (tabs.length === 1) return table;

  return (
    <Tabs
      value={kind}
      onValueChange={(value) => setKind(value as DuplicateKind)}
      className="@container gap-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <TabsList className="@max-xl:h-auto! @max-xl:w-full @max-xl:flex-wrap @max-xl:justify-start @max-xl:gap-1">
          {tabs.map((tab) => (
            <TabsTrigger
              key={tab}
              value={tab}
              className="max-md:h-11 @max-xl:rounded-md! @max-xl:border-l!"
            >
              {t(TAB_KEYS[tab], { count: counts?.[tab] ?? 0 })}
            </TabsTrigger>
          ))}
        </TabsList>
        {kind === 'version' && (
          <p className="text-muted-foreground text-xs">{t('library.storage.uhdPlaysNote')}</p>
        )}
      </div>
      <TabsContent value={kind}>{table}</TabsContent>
    </Tabs>
  );
}
