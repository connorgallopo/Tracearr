import { useMemo, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatAudioChannels,
  formatMediaTech,
  type DuplicateGroup,
  type Server,
} from '@tracearr/shared';
import { ServerName } from '@/components/server';
import { Badge } from '@/components/ui/badge';
import { CopyButton } from '@/components/ui/copy-button';
import { useDuplicateFiles } from '@/hooks/queries/useLibrary';
import { formatDuration } from '@/lib/dateFormat';
import { formatBytes } from '@/lib/formatters';
import { cn } from '@/lib/utils';
import {
  copiesOf,
  isCounted,
  qualityOf,
  resolutionColor,
  type DuplicateCopy,
} from './duplicateCopies';
import { ShareTrack } from './ShareList';

const DETAIL = 'text-muted-foreground max-w-40 truncate @max-[46rem]/files:empty:hidden';

function lengthOf({ item, file }: DuplicateCopy): string {
  return formatDuration(file.durationSeconds === null ? null : file.durationSeconds * 1000, {
    style: item.mediaType === 'track' ? 'compact' : 'compactShort',
    emptyValue: '',
  });
}

function audioOf({ item, file }: DuplicateCopy): string {
  const codec = item.mediaType === 'track' ? null : file.audioCodec;
  return [codec && formatMediaTech(codec), formatAudioChannels(file.audioChannels)]
    .filter(Boolean)
    .join(' ');
}

interface DuplicateFilesProps {
  group: DuplicateGroup;
  servers: Server[];
  isMultiServer: boolean;
}

/**
 * The files of one title: resolution, size and what else tells them apart, and whether the server
 * still has them. In a narrow card a file takes three lines, the last one for its whole path.
 */
export function DuplicateFiles({ group, servers, isMultiServer }: DuplicateFilesProps) {
  const { t } = useTranslation(['pages', 'common']);
  const itemIds = useMemo(() => group.items.map((item) => item.id), [group.items]);
  const { data } = useDuplicateFiles(itemIds);
  const missing = new Set(
    data?.files
      .filter((file) => !file.exists)
      .map((file) => `${file.itemId}:${file.serverVersionKey}`)
  );

  const copies = copiesOf(group);
  const largest = Math.max(...copies.map(({ file }) => file.fileSize ?? 0));
  const hasEditions = copies.some(({ file }) => file.editionTitle);
  const hasTitles = new Set(group.items.map((item) => item.title)).size > 1;
  // Names give way before the path does; the length and the audio stay whole
  const names = 1 + Number(hasEditions) + Number(isMultiServer);
  const columns = `auto var(--file-bar) repeat(3,max-content) repeat(${names},minmax(3rem,max-content)) minmax(10rem,1fr)`;

  return (
    <div className="@container/files text-sm">
      <ul
        style={{ '--file-columns': columns } as CSSProperties}
        className="grid grid-cols-[auto_var(--file-bar)_auto_minmax(0,1fr)] gap-x-3 gap-y-5 [--file-bar:5.5rem] @min-[46rem]/files:grid-cols-(--file-columns) @min-[46rem]/files:gap-y-2.5 @min-[46rem]/files:pl-6 @5xl/files:gap-x-5 @5xl/files:[--file-bar:9rem]"
      >
        {copies.map((copy, index) => {
          const { item, file } = copy;
          const counted = isCounted(group, copy);
          const server = servers.find(({ id }) => id === item.serverId);
          return (
            <li
              key={`${item.id}:${file.serverVersionKey}:${index}`}
              className="col-span-full grid grid-cols-subgrid items-center gap-y-1"
            >
              <span className={cn(!counted && 'text-muted-foreground')}>{qualityOf(copy)}</span>
              <ShareTrack
                percent={largest > 0 ? ((file.fileSize ?? 0) / largest) * 100 : 0}
                color={resolutionColor(copy)}
                className={cn(!counted && 'opacity-40')}
              />
              <span
                className={cn(
                  'text-right tabular-nums',
                  counted ? 'font-medium' : 'text-muted-foreground'
                )}
              >
                {formatBytes(file.fileSize, 1, { emptyValue: '—' })}
                {!counted && <span className="sr-only">{t('common:labels.version')}</span>}
              </span>
              <div className="col-span-full flex flex-wrap items-center gap-x-4 gap-y-1 @min-[46rem]/files:contents">
                <span className={cn(DETAIL, 'tabular-nums')}>{lengthOf(copy)}</span>
                <span className={DETAIL}>{audioOf(copy)}</span>
                {hasEditions && (
                  <span className={DETAIL} title={file.editionTitle ?? undefined}>
                    {file.editionTitle}
                  </span>
                )}
                {isMultiServer && (
                  <div className="flex max-w-40 min-w-0">
                    <ServerName label server={server ?? { name: item.serverName, color: null }} />
                  </div>
                )}
                <span className={DETAIL} title={item.libraryName ?? undefined}>
                  {item.libraryName}
                </span>
              </div>
              <div className="col-span-full min-w-0 @min-[46rem]/files:col-span-1">
                {hasTitles && <p className="wrap-anywhere">{item.title}</p>}
                <div className="flex min-h-6 items-center gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    {file.filePath && (
                      // Right to left cuts the start, so the file name stays; bdi keeps the path in order
                      <span
                        className="text-muted-foreground min-w-0 text-left font-mono text-xs wrap-anywhere @min-[46rem]/files:max-w-max @min-[46rem]/files:grow @min-[46rem]/files:basis-24 @min-[46rem]/files:truncate @min-[46rem]/files:[direction:rtl]"
                        title={file.filePath}
                      >
                        <bdi dir="ltr">{file.filePath}</bdi>
                      </span>
                    )}
                    {file.isMirror && (
                      <Badge variant="outline">{t('library.storage.mirror')}</Badge>
                    )}
                    {missing.has(`${item.id}:${file.serverVersionKey}`) && (
                      <Badge variant="destructive" title={t('library.storage.missingOnServerHint')}>
                        {t('library.storage.missingOnServer')}
                      </Badge>
                    )}
                  </div>
                  {file.filePath && (
                    <CopyButton
                      value={file.filePath}
                      label={t('library.storage.copyPath')}
                      variant="ghost"
                      className="size-6 max-md:size-11"
                    />
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
