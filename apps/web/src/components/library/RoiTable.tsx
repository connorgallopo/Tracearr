import { BarChart } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { LibraryRoiQueryInput, RoiResponse, Server } from '@tracearr/shared';
import { formatIsoDay } from '@/lib/dateFormat';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { formatBytes, formatDecimal } from '@/lib/formatters';
import { TitlesTable } from './TitlesTable';

type SortBy = LibraryRoiQueryInput['sortBy'];
type MediaTypeFilter = LibraryRoiQueryInput['mediaType'];

interface RoiTableProps {
  data: RoiResponse | undefined;
  isLoading?: boolean;
  page: number;
  onPageChange: (page: number) => void;
  sortBy: SortBy;
  sortOrder: SortOrder;
  onSortChange: (sortBy: SortBy, sortOrder: SortOrder) => void;
  mediaType: MediaTypeFilter;
  onMediaTypeChange: (mediaType: MediaTypeFilter) => void;
  isMultiServer?: boolean;
  selectedServers?: Server[];
}

/**
 * Table component for displaying ROI (Return on Investment) analysis.
 * Server-side sortable by title, file size, watch hours, hours per GB, and last watched.
 */
export function RoiTable({
  data,
  isLoading,
  page,
  onPageChange,
  sortBy,
  sortOrder,
  onSortChange,
  mediaType,
  onMediaTypeChange,
  isMultiServer = false,
  selectedServers = [],
}: RoiTableProps) {
  const { t } = useTranslation(['pages', 'common']);

  const handleSort = (field: SortBy) => {
    onSortChange(field, nextSortOrder(field, sortBy, sortOrder, 'asc'));
  };

  const filterSelect = (
    <Select value={mediaType} onValueChange={(v) => onMediaTypeChange(v as MediaTypeFilter)}>
      <SelectTrigger className="w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{t('library.storage.stale.allTypes')}</SelectItem>
        <SelectItem value="movie">{t('common:media.movie_plural')}</SelectItem>
        <SelectItem value="show">{t('common:media.tvShows')}</SelectItem>
      </SelectContent>
    </Select>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end">{filterSelect}</div>

      <TitlesTable
        items={data?.items}
        isLoading={isLoading}
        paging={{ page, pagination: data?.pagination, onPageChange }}
        sort={{ sortBy, sortOrder, onSort: handleSort }}
        titleHeader={t('library.storage.colTitle')}
        titleField="title"
        titleOf={(item) => item}
        stackedGrid="grid-cols-[4fr_4fr_4fr_5fr]"
        columns={[
          {
            id: 'size',
            field: 'file_size',
            header: t('common:labels.size'),
            cell: (item) => formatBytes(item.fileSizeBytes),
          },
          {
            id: 'watchHours',
            field: 'watch_hours',
            header: t('common:labels.watchHours'),
            cell: (item) => formatDecimal(item.totalWatchHours),
          },
          {
            id: 'hoursPerGb',
            field: 'watch_hours_per_gb',
            header: t('library.storage.roi.columns.hoursPerGb'),
            cell: (item) => formatDecimal(item.watchHoursPerGb, 2),
          },
          {
            id: 'lastWatched',
            field: 'last_watched',
            header: t('library.storage.roi.columns.lastWatched'),
            cell: (item) =>
              item.lastWatchedAt ? formatIsoDay(item.lastWatchedAt) : t('common:labels.never'),
          },
        ]}
        empty={{
          icon: BarChart,
          title: t('library.storage.roi.empty.title'),
          description: t('library.storage.roi.empty.description'),
        }}
        selectedServers={selectedServers}
        isMultiServer={isMultiServer}
      />
    </div>
  );
}
