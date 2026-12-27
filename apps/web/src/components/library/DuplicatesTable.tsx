import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import {
  formatEpisodeLabel,
  formatMediaTech,
  type DuplicateGroup,
  type DuplicatesResponse,
} from '@tracearr/shared';
import { getMediaDisplay } from '@/lib/utils';
import { formatBytes } from '@/lib/formatters';
import { useDuplicateFiles } from '@/hooks/queries/useLibrary';
import { Badge } from '@/components/ui/badge';
import { CopyButton } from '@/components/ui/copy-button';
import { MatchTypeBadge, InlineErrorState } from '@/components/library';
import { TitlesTable } from './TitlesTable';

/** Last path segment, for both posix and windows library roots */
function fileName(path: string): string {
  const segments = path.split(/[\\/]/);
  return segments[segments.length - 1] || path;
}

/** One open group: every physical file of every copy, and whether the server still has it. */
function DuplicateGroupFiles({ group }: { group: DuplicateGroup }) {
  const { t } = useTranslation(['pages', 'common']);
  const itemIds = useMemo(() => group.items.map((item) => item.id), [group.items]);
  const { data } = useDuplicateFiles(itemIds, true);

  const missingFiles = useMemo(() => {
    const missing = new Set<string>();
    for (const file of data?.files ?? []) {
      if (!file.exists) missing.add(`${file.itemId}:${file.serverVersionKey}`);
    }
    return missing;
  }, [data]);

  return (
    <div className="space-y-2">
      {group.items.map((item) => {
        // An item with no version rows still has one file, described by its own columns
        const files =
          item.versions.length > 0
            ? item.versions
            : [
                {
                  serverVersionKey: '',
                  resolution: item.resolution,
                  videoCodec: null,
                  audioCodec: null,
                  fileSize: item.fileSize,
                  filePath: null,
                  isMirror: false,
                },
              ];

        const episodeLabel = formatEpisodeLabel(item.seasonNumber, item.episodeNumber, {
          spaced: true,
          mediaType: item.mediaType,
        });

        return (
          <div key={item.id} className="space-y-1">
            <div className="flex items-center justify-between gap-4 text-sm">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <Badge variant="outline" className="shrink whitespace-normal">
                  {item.serverName}
                </Badge>
                {item.libraryName && <Badge variant="secondary">{item.libraryName}</Badge>}
                {episodeLabel && <span className="font-medium">{episodeLabel}</span>}
                <span className="text-muted-foreground">{formatMediaTech(item.resolution)}</span>
              </div>
              <span className="text-muted-foreground shrink-0">{formatBytes(item.fileSize)}</span>
            </div>
            {files.map((file, index) => {
              // A track has no video, so its audio codec tells the copies apart
              const codec = file.videoCodec ?? file.audioCodec;
              const tech =
                [
                  file.resolution ? formatMediaTech(file.resolution) : null,
                  codec ? formatMediaTech(codec) : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || '—';
              const isMissing = missingFiles.has(`${item.id}:${file.serverVersionKey}`);

              return (
                <div
                  key={`${item.id}-v${index}`}
                  className="text-muted-foreground flex items-center justify-between gap-4 pl-6 text-xs"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0">{tech}</span>
                    {file.filePath && (
                      <span className="truncate font-mono" title={file.filePath}>
                        {fileName(file.filePath)}
                      </span>
                    )}
                    {file.isMirror && (
                      <Badge variant="outline">{t('library.storage.mirror')}</Badge>
                    )}
                    {isMissing && (
                      <Badge variant="destructive" title={t('library.storage.missingOnServerHint')}>
                        {t('library.storage.missingOnServer')}
                      </Badge>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {formatBytes(file.fileSize)}
                    {file.filePath && (
                      <CopyButton
                        value={file.filePath}
                        label={t('library.storage.copyPath')}
                        variant="ghost"
                        className="size-6"
                      />
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

interface DuplicatesTableProps {
  data: DuplicatesResponse | undefined;
  isLoading?: boolean;
  isError?: boolean;
  onRetry: () => void;
  page: number;
  onPageChange: (page: number) => void;
}

/** Titles stored as more than one file. A row opens to the files of its copies. */
export function DuplicatesTable({
  data,
  isLoading,
  isError,
  onRetry,
  page,
  onPageChange,
}: DuplicatesTableProps) {
  const { t } = useTranslation(['pages', 'common']);

  if (isError) {
    return <InlineErrorState message={t('library.storage.duplicatesFailed')} onRetry={onRetry} />;
  }

  return (
    <TitlesTable
      items={data?.duplicates}
      isLoading={isLoading}
      paging={{ page, pagination: data?.pagination, onPageChange }}
      titleHeader={t('library.storage.colTitle')}
      titleOf={(group) => {
        // Every item in a group shares a title and a media type, so the first speaks for it
        const first = group.items[0];
        // No year here: the second line is for a parent title, and the year stays inline
        const { title, subtitle } = getMediaDisplay({
          mediaType: first?.mediaType ?? null,
          mediaTitle: first?.title ?? t('common:labels.unknown'),
          grandparentTitle: first?.grandparentTitle,
          artistName: first?.grandparentTitle,
          albumName: first?.parentTitle,
          seasonNumber: first?.seasonNumber,
          episodeNumber: first?.episodeNumber,
        });
        return {
          id: group.matchKey,
          title,
          subtitle,
          year: first?.year,
          mediaType: first?.mediaType,
        };
      }}
      stackedGrid="grid-cols-[10fr_7fr_11fr]"
      columns={[
        {
          id: 'recoverable',
          header: t('library.storage.colRecoverable'),
          cell: (group) => formatBytes(group.potentialSavingsBytes),
        },
        {
          id: 'copies',
          header: t('library.storage.colCopies'),
          // Fallback covers responses cached before uniqueFileCount existed
          cell: (group) =>
            group.uniqueFileCount ??
            group.items.reduce((count, item) => count + Math.max(item.versions.length, 1), 0),
        },
        {
          id: 'match',
          header: t('library.storage.colMatchType'),
          cell: (group) => (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <MatchTypeBadge matchType={group.matchType} confidence={group.confidence} />
              {group.sameServer && (
                <Badge variant="secondary">{t('library.storage.sameServer')}</Badge>
              )}
            </div>
          ),
        },
      ]}
      renderDetail={(group) => <DuplicateGroupFiles group={group} />}
      empty={{
        icon: Copy,
        title: t('library.storage.noDuplicatesTitle'),
        description: t('library.storage.noDuplicatesDesc'),
      }}
    />
  );
}
