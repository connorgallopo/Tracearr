import { BarChart3 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Server, TopMoviesResponse } from '@tracearr/shared';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { formatDecimal, formatNumber } from '@/lib/formatters';
import { getCompletionBadge } from './badges';
import { TitlesTable } from './TitlesTable';

export type MovieSortBy = 'plays' | 'watch_hours' | 'viewers' | 'completion_rate';

interface TopMoviesTableProps {
  data: TopMoviesResponse | undefined;
  isLoading?: boolean;
  /** The numbers cover all time, not a range. */
  allTime: boolean;
  page: number;
  onPageChange: (page: number) => void;
  sortBy: MovieSortBy;
  sortOrder: SortOrder;
  onSortChange: (sortBy: MovieSortBy, sortOrder: SortOrder) => void;
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

/** Top movies by plays, watch hours, viewers and completion rate. */
export function TopMoviesTable({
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
}: TopMoviesTableProps) {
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
      titleHeader={t('library.storage.colTitle')}
      titleOf={(movie) => ({ ...movie, id: movie.ratingKey })}
      stackedGrid="grid-cols-[10fr_12fr_12fr_14fr]"
      columns={[
        {
          id: 'plays',
          field: 'plays',
          header: t('common:labels.plays'),
          cell: (movie) => formatNumber(movie.totalPlays),
        },
        {
          id: 'watch_hours',
          field: 'watch_hours',
          header: t('common:labels.watchHours'),
          cell: (movie) => formatDecimal(movie.totalWatchHours),
        },
        {
          id: 'viewers',
          field: 'viewers',
          header: t('common:labels.viewers'),
          cell: (movie) => formatNumber(movie.uniqueViewers),
        },
        {
          id: 'completion_rate',
          field: 'completion_rate',
          header: t('common:labels.completion'),
          cell: (movie) => getCompletionBadge(movie.completionRate),
        },
      ]}
      empty={
        allTime
          ? {
              icon: BarChart3,
              title: t('library.watch.top.movies.empty.title'),
              description: t('library.watch.top.movies.empty.description'),
            }
          : { icon: BarChart3, title: t('common:empty.nothingPlayedInRange') }
      }
    />
  );
}
