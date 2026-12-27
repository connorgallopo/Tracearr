import { useState } from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Film, Music } from 'lucide-react';
import {
  formatMediaTech,
  type CodecBreakdown,
  type CodecEntry,
  type LibraryCodecsResponse,
  type Server,
} from '@tracearr/shared';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ChartEmpty } from '@/components/charts';
import { EmptyState } from '@/components/ui/empty-state';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu';
import {
  PerServerCardGrid,
  SERVER_ROWS_FROM,
  ServerTable,
  type ServerColumn,
} from '@/components/server';
import { libraryCodecsQuery, useLibraryCodecs } from '@/hooks/queries/useLibrary';
import { useMultiServerQuery } from '@/hooks/useMultiServerQuery';
import { browseHref } from '@/lib/browseLinks';
import { formatNumber } from '@/lib/formatters';
import { InlineErrorState } from './ErrorState';
import { ShareCell, ShareList, ZeroShareCell, type ShareRow } from './ShareList';

interface CodecDistributionSectionProps {
  serverId?: string | null;
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

/** What the server names the codecs past its longest-list cutoff, added up. */
const OTHER = 'Other';

const BROWSE_PARAM = {
  video: 'videoCodec',
  audio: 'audioCodec',
  channels: 'audioChannels',
} as const;

const VIDEO_LISTS = [
  { kind: 'video', titleKey: 'library.quality.codec.videoCodecs' },
  { kind: 'audio', titleKey: 'library.quality.codec.audioCodecs' },
  { kind: 'channels', titleKey: 'library.quality.codec.audioChannels' },
] as const;

type CodecKind = keyof LibraryCodecsResponse;

// Segments that would run past a narrow card wrap as separate buttons instead
const TABS_LIST_CLASSES =
  '@max-md:h-auto! @max-md:w-full @max-md:flex-wrap @max-md:justify-start @max-md:gap-1';
const TABS_TRIGGER_CLASSES = 'gap-2 @max-md:rounded-md! @max-md:border-l! max-md:h-11';

/** The Browse pages a codec opens: its movies, its TV shows, or whichever of the two it has. */
function BrowseMenu({
  kind,
  entry,
  serverId,
}: {
  kind: keyof typeof BROWSE_PARAM;
  entry: CodecEntry;
  serverId: string | null | undefined;
}) {
  const { t } = useTranslation('pages');
  const filters = { [BROWSE_PARAM[kind]]: entry.codec, serverId };
  return (
    <>
      <DropdownMenuLabel>{formatMediaTech(entry.codec)}</DropdownMenuLabel>
      {entry.movies !== 0 && (
        <DropdownMenuItem asChild className="max-md:min-h-11">
          <Link to={browseHref('movie', filters)}>
            {t('library.quality.codecBrowse.movies')}
            {entry.movies !== undefined && (
              <span className="text-muted-foreground ml-auto pl-4 tabular-nums">
                {t('library.quality.codecBrowse.movieCount', { count: entry.movies })}
              </span>
            )}
          </Link>
        </DropdownMenuItem>
      )}
      {entry.episodes !== 0 && (
        <DropdownMenuItem asChild className="max-md:min-h-11">
          <Link to={browseHref('show', filters)}>
            {t('library.quality.codecBrowse.shows')}
            {entry.episodes !== undefined && (
              <span className="text-muted-foreground ml-auto pl-4 tabular-nums">
                {t('library.quality.codecBrowse.episodeCount', { count: entry.episodes })}
              </span>
            )}
          </Link>
        </DropdownMenuItem>
      )}
    </>
  );
}

/** One codec of a server. Music has no Browse filter, and "Other" is several codecs. */
function codecRow(
  entry: CodecEntry,
  kind: CodecKind,
  serverId: string | null | undefined
): ShareRow {
  return {
    id: entry.codec,
    name: formatMediaTech(entry.codec),
    detail: entry.includes?.map(formatMediaTech).join(', '),
    count: entry.count,
    percent: entry.percentage,
    target:
      kind === 'music' || entry.codec === OTHER
        ? undefined
        : { menu: <BrowseMenu kind={kind} entry={entry} serverId={serverId} /> },
  };
}

function CodecList({
  title,
  kind,
  breakdown,
  serverId,
}: {
  title: string;
  kind: CodecKind;
  breakdown: CodecBreakdown | undefined;
  serverId: string | null | undefined;
}) {
  const { t } = useTranslation('common');
  const entries = breakdown?.codecs ?? [];
  return (
    <div className="min-w-0">
      <h4 className="mb-1 text-sm font-medium">{title}</h4>
      {entries.length === 0 ? (
        <ChartEmpty height={120} message={t('empty.noData')} />
      ) : (
        <ShareList label={title} rows={entries.map((entry) => codecRow(entry, kind, serverId))} />
      )}
    </div>
  );
}

type OneServer = { data: LibraryCodecsResponse | undefined; serverId: string | null | undefined };

function VideoCodecLists({ data, serverId }: OneServer) {
  const { t } = useTranslation('pages');
  if (!data?.video.total) {
    return (
      <EmptyState
        icon={Film}
        title={t('library.quality.codec.noVideo.title')}
        description={t('library.quality.codec.noVideo.description')}
      />
    );
  }
  return (
    <div className="@container">
      <div className="grid gap-x-8 gap-y-5 @2xl:grid-cols-3">
        {VIDEO_LISTS.map(({ kind, titleKey }) => (
          <CodecList
            key={kind}
            title={t(titleKey)}
            kind={kind}
            breakdown={data[kind]}
            serverId={serverId}
          />
        ))}
      </div>
    </div>
  );
}

function MusicCodecList({ data, serverId }: OneServer) {
  const { t } = useTranslation('pages');
  if (!data?.music.total) {
    return (
      <EmptyState
        icon={Music}
        title={t('library.quality.codec.noMusic.title')}
        description={t('library.quality.codec.noMusic.description')}
      />
    );
  }
  return (
    <CodecList
      title={t('library.quality.codec.audioCodecs')}
      kind="music"
      breakdown={data.music}
      serverId={serverId}
    />
  );
}

/** Codec tabs content - shared by both single-server and per-server card renderers. */
function CodecTabsContent({ serverId }: { serverId: string | null | undefined }) {
  const { t } = useTranslation(['pages', 'common']);
  const codecs = useLibraryCodecs(serverId);

  if (codecs.isError && !codecs.data) {
    return (
      <InlineErrorState
        message={t('library.quality.failedToLoad')}
        onRetry={() => void codecs.refetch()}
      />
    );
  }

  const tabs = [
    {
      value: 'video',
      icon: Film,
      label: t('library.quality.codec.moviesAndTv'),
      total: codecs.data?.video.total,
    },
    {
      value: 'music',
      icon: Music,
      label: t('common:media.music'),
      total: codecs.data?.music.total,
    },
  ];

  return (
    <Tabs defaultValue="video" className="@container">
      <TabsList className={`mb-2 ${TABS_LIST_CLASSES}`}>
        {tabs.map(({ value, icon: Icon, label, total }) => (
          <TabsTrigger key={value} value={value} className={TABS_TRIGGER_CLASSES}>
            <Icon className="h-4 w-4" />
            {label}
            {total !== undefined && (
              <span className="text-muted-foreground ml-1">({formatNumber(total)})</span>
            )}
          </TabsTrigger>
        ))}
      </TabsList>

      <TabsContent value="video">
        {codecs.isLoading ? (
          <ChartSkeleton height={220} />
        ) : (
          <VideoCodecLists data={codecs.data} serverId={serverId} />
        )}
      </TabsContent>

      <TabsContent value="music">
        {codecs.isLoading ? (
          <ChartSkeleton height={220} />
        ) : (
          <MusicCodecList data={codecs.data} serverId={serverId} />
        )}
      </TabsContent>
    </Tabs>
  );
}

/** Every codec any of these servers lists, most files first and "Other" last. */
function codecsAcross(breakdowns: CodecBreakdown[]): string[] {
  const counts = new Map<string, number>();
  for (const { codec, count } of breakdowns.flatMap((breakdown) => breakdown.codecs)) {
    counts.set(codec, (counts.get(codec) ?? 0) + count);
  }
  return [...counts]
    .sort(([a, countA], [b, countB]) =>
      a === OTHER || b === OTHER ? Number(a === OTHER) - Number(b === OTHER) : countB - countA
    )
    .map(([codec]) => codec);
}

/** One row per server and one column per codec, one kind of codec at a time. */
function CodecTables({ servers }: { servers: Server[] }) {
  const { t } = useTranslation(['pages', 'common']);
  const [kind, setKind] = useState<CodecKind>('video');
  const { byServer } = useMultiServerQuery(
    servers.map((server) => server.id),
    libraryCodecsQuery
  );
  const loaded = [...byServer.values()].flatMap((query) => (query.data ? [query.data] : []));

  const columns: ServerColumn<LibraryCodecsResponse>[] = [
    {
      id: 'items',
      header: kind === 'music' ? t('common:media.track_plural') : t('common:labels.items'),
      width: 5.25,
      phoneWidth: 3.75,
      numeric: true,
      sortValue: (data) => data[kind].total,
      cell: (data) => formatNumber(data[kind].total),
    },
    ...codecsAcross(loaded.map((data) => data[kind])).map(
      (codec): ServerColumn<LibraryCodecsResponse> => {
        const find = (data: LibraryCodecsResponse) =>
          data[kind].codecs.find((entry) => entry.codec === codec);
        const isFolded = (data: LibraryCodecsResponse) =>
          data[kind].codecs.some((entry) => entry.includes?.includes(codec));
        return {
          id: codec,
          header: formatMediaTech(codec),
          width: 5.75,
          phoneWidth: 4,
          sortValue: (data) => find(data)?.percentage ?? (isFolded(data) ? null : 0),
          cell: (data, server) => {
            const entry = find(data);
            if (entry) return <ShareCell {...codecRow(entry, kind, server.id)} />;
            return isFolded(data) ? (
              <span className="text-muted-foreground text-xs">
                {t('library.quality.codec.inOther')}
              </span>
            ) : (
              <ZeroShareCell />
            );
          },
        };
      }
    ),
  ];

  const tables: { kind: CodecKind; title: string }[] = [
    ...VIDEO_LISTS.map(({ kind, titleKey }) => ({ kind, title: t(titleKey) })),
    { kind: 'music', title: t('common:media.music') },
  ];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base font-medium">{t('library.quality.codec.title')}</CardTitle>
        <CardDescription className="text-xs">{t('library.quality.shareNote')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs
          value={kind}
          onValueChange={(value) => setKind(value as CodecKind)}
          className="@container"
        >
          <TabsList className={TABS_LIST_CLASSES}>
            {tables.map((table) => (
              <TabsTrigger key={table.kind} value={table.kind} className={TABS_TRIGGER_CLASSES}>
                {table.title}
              </TabsTrigger>
            ))}
          </TabsList>
          {/* One table for every kind, so rows stay open when the kind changes */}
          <TabsContent value={kind}>
            <ServerTable
              label={tables.find((table) => table.kind === kind)?.title ?? ''}
              servers={servers}
              queries={byServer}
              columns={columns}
              errorMessage={t('library.quality.failedToLoad')}
              renderDetail={(data, server) =>
                kind === 'music' ? (
                  <MusicCodecList data={data} serverId={server.id} />
                ) : (
                  <VideoCodecLists data={data} serverId={server.id} />
                )
              }
            />
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

/**
 * Codec Distribution Section
 *
 * One server: a full-width card. Up to three: a card per server. More: a row per server.
 */
export function CodecDistributionSection({
  serverId,
  selectedServers,
  isMultiServer,
}: CodecDistributionSectionProps) {
  const { t } = useTranslation('pages');

  if (isMultiServer && selectedServers && selectedServers.length >= SERVER_ROWS_FROM) {
    return <CodecTables servers={selectedServers} />;
  }

  if (isMultiServer && selectedServers && selectedServers.length > 0) {
    return (
      <PerServerCardGrid
        servers={selectedServers}
        renderServer={(server) => <CodecTabsContent serverId={server.id} />}
      />
    );
  }

  return (
    <Card
      role="group"
      aria-label={t('library.quality.codec.title')}
      data-retry-scope
      tabIndex={-1}
      className="focus-visible:ring-ring outline-none focus-visible:ring-2"
    >
      <CardHeader>
        <CardTitle className="text-base font-medium">{t('library.quality.codec.title')}</CardTitle>
      </CardHeader>
      <CardContent>
        <CodecTabsContent serverId={serverId} />
      </CardContent>
    </Card>
  );
}
