import { Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Server, TopShowsResponse } from '@tracearr/shared';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { formatDecimal, formatNumber } from '@/lib/formatters';
import { getCompletionBadge } from './badges';
import { TitlesTable } from './TitlesTable';

export type ShowSortBy =
  'plays' | 'watch_hours' | 'viewers' | 'completion_rate' | 'episodes_per_viewer';

interface TopShowsTableProps {
  data: TopShowsResponse | undefined;
  isLoading?: boolean;
  /** The numbers cover all time, not a range. */
  allTime: boolean;
  page: number;
  onPageChange: (page: number) => void;
  sortBy: ShowSortBy;
  sortOrder: SortOrder;
  onSortChange: (sortBy: ShowSortBy, sortOrder: SortOrder) => void;
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

/** Top TV shows by episode views, watch hours, viewers, completion rate and episodes per viewer. */
export function TopShowsTable({
  data,
  isLoading,
  allTime,
  page,
  onPageChange,
  sortBy,
  sortOrder,
  onSortChange,
  selectedServers,
  isMultiServer,
}: TopShowsTableProps) {
  const { t } = useTranslation(['pages', 'common']);

  return (
    <TitlesTable
      items={data?.items}
      isLoading={isLoading}
      paging={{ page, pagination: data?.pagination, onPageChange }}
      sort={{
        sortBy,
        sortOrder,
        onSort: (field) => onSortChange(field, nextSortOrder(field, sortBy, sortOrder, 'desc')),
      }}
      selectedServers={selectedServers}
      isMultiServer={isMultiServer}
      titleHeader={t('library.watch.binge.columns.show')}
      titleOf={(show) => ({ ...show, id: show.mediaId, title: show.showTitle })}
      stackedGrid="grid-cols-[10fr_10fr_11fr_15fr_12fr]"
      columns={[
        {
          id: 'plays',
          field: 'plays',
          header: t('common:labels.plays'),
          cell: (show) => formatNumber(show.totalEpisodeViews),
        },
        {
          id: 'watch_hours',
          field: 'watch_hours',
          header: t('common:labels.watchHours'),
          cell: (show) => formatDecimal(show.totalWatchHours),
        },
        {
          id: 'viewers',
          field: 'viewers',
          header: t('common:labels.viewers'),
          cell: (show) => formatNumber(show.uniqueViewers),
        },
        {
          id: 'completion_rate',
          field: 'completion_rate',
          header: t('common:labels.completion'),
          cell: (show) => getCompletionBadge(show.avgCompletionRate),
        },
        {
          id: 'episodes_per_viewer',
          field: 'episodes_per_viewer',
          header: t('library.watch.binge.columns.episodesPerViewer'),
          cell: (show) => formatDecimal(show.episodesPerViewer),
        },
      ]}
      empty={
        allTime
          ? {
              icon: Zap,
              title: t('library.watch.top.shows.empty.title'),
              description: t('library.watch.top.shows.empty.description'),
            }
          : { icon: Zap, title: t('common:empty.nothingPlayedInRange') }
      }
    />
  );
}
