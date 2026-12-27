import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HardDrive } from 'lucide-react';
import type { Server, StorageLibraryRow } from '@tracearr/shared';
import { nextSortOrder, type SortOrder } from '@/components/ui/sortable-table-head';
import { ServerName } from '@/components/server';
import { compareText } from '@/lib/collation';
import { formatBytes, formatNumber } from '@/lib/formatters';
import { ShareBar } from './genres/ShareBars';
import { TitlesTable } from './TitlesTable';

const PAGE_SIZE = 25;
/** Library names are short, so they need less room beside the values than titles do. */
const NAME_WIDTH = 290;

export type StorageLibraryTableRow = StorageLibraryRow & { serverId: string };

type SortBy = 'name' | 'server' | 'size' | 'items';

const MOVIES = 'common:media.movie_plural';
const SHOWS = 'common:media.tvShows';
const MUSIC = 'common:media.music';

/** Library types arrive server-native: Plex movie/show/artist, Jellyfin and Emby movies/tvshows/music. */
const TYPE_LABEL_KEYS = new Map<string, typeof MOVIES | typeof SHOWS | typeof MUSIC>([
  ['movie', MOVIES],
  ['movies', MOVIES],
  ['show', SHOWS],
  ['shows', SHOWS],
  ['tvshows', SHOWS],
  ['tv', SHOWS],
  ['artist', MUSIC],
  ['music', MUSIC],
]);

interface StorageLibrariesTableProps {
  rows: StorageLibraryTableRow[];
  servers: Server[];
  isLoading?: boolean;
}

/** Every library with its size and its share of the bytes across the rows given. */
export function StorageLibrariesTable({ rows, servers, isLoading }: StorageLibrariesTableProps) {
  const { t } = useTranslation(['pages', 'common']);
  const [page, setPage] = useState(1);
  const [sortBy, setSortBy] = useState<SortBy>('size');
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc');

  const isMultiServer = servers.length > 1;
  const serverOf = (row: StorageLibraryTableRow) =>
    servers.find((server) => server.id === row.serverId);
  /** The library's type, where its name does not say it already. */
  const typeOf = ({ name, mediaType }: StorageLibraryTableRow) => {
    const key = TYPE_LABEL_KEYS.get(mediaType);
    const type = key ? t(key) : mediaType;
    return type.toLowerCase() === name.trim().toLowerCase() ? null : type;
  };
  const compare: Record<SortBy, (a: StorageLibraryTableRow, b: StorageLibraryTableRow) => number> =
    {
      name: (a, b) => compareText(a.name, b.name),
      server: (a, b) => compareText(serverOf(a)?.name, serverOf(b)?.name),
      size: (a, b) => a.sizeBytes - b.sizeBytes,
      items: (a, b) => a.itemCount - b.itemCount,
    };
  const direction = sortOrder === 'asc' ? 1 : -1;
  const sorted = [...rows].sort((a, b) => compare[sortBy](a, b) * direction);
  const totalBytes = rows.reduce((sum, row) => sum + row.sizeBytes, 0);
  // Fewer servers can leave fewer pages than the one shown
  const shownPage = Math.min(page, Math.max(1, Math.ceil(rows.length / PAGE_SIZE)));

  const onSort = (field: SortBy) => {
    const textual = field === 'name' || field === 'server';
    setSortBy(field);
    setSortOrder(nextSortOrder(field, sortBy, sortOrder, textual ? 'asc' : 'desc'));
    setPage(1);
  };

  return (
    <TitlesTable
      items={sorted.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE)}
      isLoading={isLoading}
      paging={{
        page: shownPage,
        pagination: { pageSize: PAGE_SIZE, total: rows.length },
        onPageChange: setPage,
      }}
      sort={{ sortBy, sortOrder, onSort }}
      titleHeader={t('pages:library.storage.libraries.columns.library')}
      titleField="name"
      titleWidth={NAME_WIDTH}
      titleOf={(row) => ({
        id: `${row.serverId}:${row.libraryId}`,
        title: row.name,
        subtitle: typeOf(row),
      })}
      stackedGrid="grid-cols-[minmax(0,9fr)_minmax(0,7fr)_minmax(0,15fr)]"
      stackedBesideTitle={isMultiServer}
      columns={[
        ...(isMultiServer
          ? [
              {
                id: 'server',
                field: 'server' as const,
                header: t('common:labels.server'),
                cell: (row: StorageLibraryTableRow) => {
                  const server = serverOf(row);
                  return (
                    server && (
                      <div className="max-w-40">
                        <ServerName label server={server} />
                      </div>
                    )
                  );
                },
              },
            ]
          : []),
        {
          id: 'size',
          field: 'size',
          header: t('common:labels.size'),
          cell: (row) => formatBytes(row.sizeBytes),
        },
        {
          id: 'items',
          field: 'items',
          header: t('common:labels.items'),
          cell: (row) => formatNumber(row.itemCount),
        },
        {
          id: 'share',
          header: t('pages:library.storage.libraries.columns.share'),
          cell: (row) => (
            <div className="min-w-20 lg:min-w-32">
              <ShareBar
                value={totalBytes > 0 ? (row.sizeBytes / totalBytes) * 100 : 0}
                scale={100}
                className="bg-primary"
              />
            </div>
          ),
        },
      ]}
      empty={{ icon: HardDrive, title: t('common:empty.noData') }}
    />
  );
}
