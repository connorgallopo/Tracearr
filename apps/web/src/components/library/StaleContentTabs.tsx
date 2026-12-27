import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { formatMediaTech, type Server, type StaleItem } from '@tracearr/shared';
import { Badge } from '@/components/ui/badge';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useLibraryStale } from '@/hooks/queries/useLibrary';
import { formatStaleTime } from '@/lib/dateFormat';
import { formatBytes } from '@/lib/formatters';
import { TitlesTable } from './TitlesTable';

type MediaTypeFilter = 'all' | 'movie' | 'show' | 'artist';
type SortBy = 'size' | 'title' | 'days_stale' | 'added_at';

/** Neutral under a year, warning to two years, danger past that. */
function StaleBadge({ daysStale }: { daysStale: number }) {
  const { t } = useTranslation('pages');
  const variant = daysStale > 730 ? 'danger' : daysStale > 365 ? 'warning' : 'secondary';

  return <Badge variant={variant}>{formatStaleTime(daysStale, t)}</Badge>;
}

interface StaleContentTabsProps {
  serverIds: string[];
  libraryId?: string | null;
  isMultiServer: boolean;
  selectedServers: Server[];
}

/**
 * Tabbed component for displaying never-watched and stale content.
 * Includes a threshold selector for the "stale" category (3m/6m/1y/2y).
 */
export function StaleContentTabs({
  serverIds,
  libraryId,
  isMultiServer,
  selectedServers,
}: StaleContentTabsProps) {
  const { t } = useTranslation(['pages', 'common']);

  const [activeTab, setActiveTab] = useState<'never-watched' | 'stale'>('never-watched');
  const [staleDays, setStaleDays] = useState('90');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaTypeFilter>('all');
  const [neverWatchedPage, setNeverWatchedPage] = useState(1);
  const [stalePage, setStalePage] = useState(1);
  const [sortBy, setSortBy] = useState<SortBy>('size');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  const resetPages = () => {
    setNeverWatchedPage(1);
    setStalePage(1);
  };

  // Convert filter value to API param
  const mediaTypeParam = mediaTypeFilter === 'all' ? undefined : mediaTypeFilter;

  // Handle sort click
  const handleSort = (column: SortBy) => {
    resetPages();
    setSortBy(column);
    setSortOrder(nextSortOrder(column, sortBy, sortOrder, column === 'title' ? 'asc' : 'desc'));
  };

  // Fetch both to avoid flicker on tab switch
  const neverWatched = useLibraryStale(
    serverIds,
    libraryId,
    90, // staleDays doesn't matter for never_watched category
    'never_watched',
    neverWatchedPage,
    20,
    mediaTypeParam,
    sortBy,
    sortOrder
  );
  const stale = useLibraryStale(
    serverIds,
    libraryId,
    Number(staleDays),
    'stale',
    stalePage,
    20,
    mediaTypeParam,
    sortBy,
    sortOrder
  );

  const handleTabChange = (value: string) => {
    setActiveTab(value as 'never-watched' | 'stale');
  };

  const renderTable = (
    { data, isLoading }: ReturnType<typeof useLibraryStale>,
    page: number,
    onPageChange: (page: number) => void,
    showStaleColumn: boolean
  ) => (
    <TitlesTable
      items={data?.items}
      isLoading={isLoading}
      paging={{ page, pagination: data?.pagination, onPageChange }}
      sort={{ sortBy, sortOrder, onSort: handleSort }}
      titleHeader={t('library.storage.colTitle')}
      titleField="title"
      titleOf={(item) => ({ ...item, serverIds: [item.serverId] })}
      stackedGrid={showStaleColumn ? 'grid-cols-4' : 'grid-cols-3'}
      columns={[
        {
          id: 'size',
          field: 'size',
          header: t('common:labels.size'),
          cell: (item) => formatBytes(item.fileSize, 1, { emptyValue: '-' }),
        },
        {
          id: 'added',
          field: 'added_at',
          header: t('library.overview.added'),
          cell: (item) => (
            <span className="text-muted-foreground">
              {formatDistanceToNow(new Date(item.addedAt), { addSuffix: true })}
            </span>
          ),
        },
        ...(showStaleColumn
          ? [
              {
                id: 'staleFor',
                field: 'days_stale' as const,
                header: t('library.storage.stale.columns.staleFor'),
                cell: (item: StaleItem) => <StaleBadge daysStale={item.daysStale} />,
              },
            ]
          : []),
        {
          id: 'quality',
          header: t('common:labels.quality'),
          cell: (item) => (
            <span className="text-muted-foreground">{formatMediaTech(item.resolution)}</span>
          ),
        },
      ]}
      empty={{
        icon: Archive,
        title: t('library.storage.stale.empty.title'),
        description: t('library.storage.stale.empty.description'),
      }}
      selectedServers={selectedServers}
      isMultiServer={isMultiServer}
    />
  );

  return (
    <Tabs value={activeTab} onValueChange={handleTabChange}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="never-watched" className="max-sm:px-2">
            {t('library.storage.stale.tabs.neverWatched', {
              count: neverWatched.data?.summary.neverWatched.count ?? 0,
            })}
          </TabsTrigger>
          <TabsTrigger value="stale" className="max-sm:px-2">
            {t('library.storage.stale.tabs.stale', {
              count: stale.data?.summary.stale.count ?? 0,
            })}
          </TabsTrigger>
        </TabsList>

        <div className="flex flex-wrap items-center gap-2">
          {/* Media type filter */}
          <Select
            value={mediaTypeFilter}
            onValueChange={(v) => {
              setMediaTypeFilter(v as MediaTypeFilter);
              resetPages();
            }}
          >
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('library.storage.stale.allTypes')}</SelectItem>
              <SelectItem value="movie">{t('common:media.movie_plural')}</SelectItem>
              <SelectItem value="show">{t('common:media.tvShows')}</SelectItem>
              <SelectItem value="artist">{t('common:media.music')}</SelectItem>
            </SelectContent>
          </Select>

          {/* Threshold selector (only for stale tab) */}
          {activeTab === 'stale' && (
            <Select
              value={staleDays}
              onValueChange={(v) => {
                setStaleDays(v);
                setStalePage(1);
              }}
            >
              <SelectTrigger className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="90">{t('library.storage.stale.threshold.months3')}</SelectItem>
                <SelectItem value="180">{t('library.storage.stale.threshold.months6')}</SelectItem>
                <SelectItem value="365">{t('library.storage.stale.threshold.year1')}</SelectItem>
                <SelectItem value="730">{t('library.storage.stale.threshold.years2')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        </div>
      </div>

      <TabsContent value="never-watched">
        {renderTable(neverWatched, neverWatchedPage, setNeverWatchedPage, false)}
      </TabsContent>
      <TabsContent value="stale">{renderTable(stale, stalePage, setStalePage, true)}</TabsContent>
    </Tabs>
  );
}
