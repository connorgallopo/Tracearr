import { useTranslation } from 'react-i18next';
import { Film, Tv, PieChart, type LucideIcon } from 'lucide-react';
import {
  RESOLUTION_LABELS,
  resolutionBucket,
  type LibraryResolutionResponse,
  type ResolutionBreakdown,
  type ResolutionLabel,
  type Server,
} from '@tracearr/shared';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ChartSkeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/ui/empty-state';
import {
  PerServerCardGrid,
  SERVER_ROWS_FROM,
  ServerTable,
  type ServerColumn,
} from '@/components/server';
import { libraryResolutionQuery, useLibraryResolution } from '@/hooks/queries/useLibrary';
import { useMultiServerQuery } from '@/hooks/useMultiServerQuery';
import { RESOLUTION_COLORS } from '@/lib/resolutionColors';
import { browseHref } from '@/lib/browseLinks';
import { formatNumber } from '@/lib/formatters';
import { InlineErrorState } from './ErrorState';
import { ShareCell, ShareList, ZeroShareCell, type ShareRow } from './ShareList';

interface ResolutionDistributionSectionProps {
  serverId?: string | null;
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

const RESOLUTION_KINDS = [
  { key: 'movies', icon: Film, labelKey: 'common:media.movie_plural', browseType: 'movie' },
  { key: 'tv', icon: Tv, labelKey: 'common:media.episode_plural', browseType: 'show' },
] as const satisfies readonly {
  key: keyof LibraryResolutionResponse;
  icon: LucideIcon;
  labelKey: string;
  browseType: 'movie' | 'show';
}[];

type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

const countOf = (data: ResolutionBreakdown, label: ResolutionLabel) =>
  data.counts[resolutionBucket(label) ?? 'sd'] ?? 0;

/**
 * One tier of a server's movies or shows; it opens Browse filtered to that tier. Tiers overlap (a
 * 4K+1080p title counts in both), so the share is of the real title count, never the tier sum.
 */
function tierRow(
  data: ResolutionBreakdown,
  label: ResolutionLabel,
  browseType: ResolutionKind['browseType'],
  serverId: string | null | undefined
): ShareRow {
  const count = countOf(data, label);
  return {
    id: label,
    name: label,
    count,
    percent: data.total > 0 ? (count / data.total) * 100 : 0,
    color: RESOLUTION_COLORS[label],
    target: { href: browseHref(browseType, { resolution: label, serverId }) },
  };
}

function ResolutionList({
  data,
  kind,
  serverId,
}: {
  data: ResolutionBreakdown | undefined;
  kind: ResolutionKind;
  serverId: string | null | undefined;
}) {
  const { t } = useTranslation(['pages', 'common']);
  const label = t(kind.labelKey);
  const rows = data
    ? RESOLUTION_LABELS.filter((tier) => countOf(data, tier) > 0).map((tier) =>
        tierRow(data, tier, kind.browseType, serverId)
      )
    : [];

  if (rows.length === 0) {
    return <EmptyState icon={PieChart} title={t('common:empty.noData')} />;
  }

  return <ShareList label={label} rows={rows} />;
}

function ItemCount({ total }: { total: number | undefined }) {
  const { t } = useTranslation('pages');
  if (total === undefined) return null;
  return (
    <span className="text-muted-foreground text-sm">
      {t('library.quality.resolution.itemCount', { count: total })}
    </span>
  );
}

/** A server's movies and shows, side by side where the space allows. */
function ResolutionLists({
  data,
  serverId,
}: {
  data: LibraryResolutionResponse | undefined;
  serverId: string;
}) {
  const { t } = useTranslation(['pages', 'common']);
  return (
    <div className="@container">
      <div className="grid gap-x-8 gap-y-4 @md:grid-cols-2">
        {RESOLUTION_KINDS.map((kind) => (
          <div key={kind.key} className="min-w-0">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2">
              <div className="flex items-center gap-2">
                <kind.icon className="text-muted-foreground h-4 w-4" />
                <h4 className="text-sm font-medium">{t(kind.labelKey)}</h4>
              </div>
              <ItemCount total={data?.[kind.key]?.total} />
            </div>
            <ResolutionList data={data?.[kind.key]} kind={kind} serverId={serverId} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Per-server resolution content rendered inside PerServerCardGrid (no outer Card). */
function ServerResolutionCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation('pages');
  const resolution = useLibraryResolution(serverId);

  if (resolution.isLoading) return <ChartSkeleton height={220} />;
  if (resolution.isError && !resolution.data) {
    return (
      <InlineErrorState
        message={t('library.quality.failedToLoad')}
        onRetry={() => void resolution.refetch()}
      />
    );
  }
  return <ResolutionLists data={resolution.data} serverId={serverId} />;
}

/** Single-server layout - two side-by-side cards as the original design. */
function SingleServerResolutionSection({ serverId }: { serverId?: string | null }) {
  const { t } = useTranslation(['pages', 'common']);
  const resolution = useLibraryResolution(serverId);

  return (
    <div className="grid gap-6 md:grid-cols-2">
      {RESOLUTION_KINDS.map((kind) => (
        <Card
          key={kind.key}
          role="group"
          aria-label={t(kind.labelKey)}
          data-retry-scope
          tabIndex={-1}
          className="focus-visible:ring-ring outline-none focus-visible:ring-2"
        >
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <kind.icon className="text-muted-foreground h-4 w-4" />
                <CardTitle className="text-base font-medium">{t(kind.labelKey)}</CardTitle>
              </div>
              <ItemCount total={resolution.data?.[kind.key]?.total} />
            </div>
          </CardHeader>
          <CardContent>
            {resolution.isLoading ? (
              <ChartSkeleton height={140} />
            ) : resolution.isError && !resolution.data ? (
              <InlineErrorState
                message={t('library.quality.failedToLoad')}
                onRetry={() => void resolution.refetch()}
              />
            ) : (
              <ResolutionList data={resolution.data?.[kind.key]} kind={kind} serverId={serverId} />
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

/** One row per server and one column per tier, movies above shows. */
function ResolutionTables({ servers }: { servers: Server[] }) {
  const { t } = useTranslation(['pages', 'common']);
  const { byServer } = useMultiServerQuery(
    servers.map((server) => server.id),
    libraryResolutionQuery
  );
  const loaded = [...byServer.values()].flatMap((query) => (query.data ? [query.data] : []));
  // Both tables keep the same columns, so a tier reads straight down from movies to shows
  const tiers = RESOLUTION_LABELS.filter((tier) =>
    loaded.some((data) => countOf(data.movies, tier) > 0 || countOf(data.tv, tier) > 0)
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base font-medium">{t('common:labels.resolution')}</CardTitle>
        <CardDescription className="text-xs">{t('library.quality.shareNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {RESOLUTION_KINDS.map((kind) => (
          <div key={kind.key}>
            <div className="flex items-center gap-2">
              <kind.icon className="text-muted-foreground h-4 w-4" />
              <h4 className="text-sm font-medium">{t(kind.labelKey)}</h4>
            </div>
            <ServerTable
              label={t(kind.labelKey)}
              servers={servers}
              queries={byServer}
              columns={[
                {
                  id: 'items',
                  header: t('common:labels.items'),
                  width: 5.25,
                  phoneWidth: 3.75,
                  numeric: true,
                  sortValue: (data) => data[kind.key].total,
                  cell: (data) => formatNumber(data[kind.key].total),
                },
                ...tiers.map((tier): ServerColumn<LibraryResolutionResponse> => ({
                  id: tier,
                  header: tier,
                  width: 5.325,
                  // Four fit a phone. With more, one shows cut off as a sign that the row scrolls
                  phoneWidth: tiers.length > 4 ? 4.25 : 3.625,
                  sortValue: (data) => tierRow(data[kind.key], tier, kind.browseType, null).percent,
                  cell: (data, server) => {
                    const row = tierRow(data[kind.key], tier, kind.browseType, server.id);
                    return row.count > 0 ? <ShareCell {...row} /> : <ZeroShareCell />;
                  },
                })),
              ]}
              errorMessage={t('library.quality.failedToLoad')}
              renderDetail={(data, server) => <ResolutionLists data={data} serverId={server.id} />}
            />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/**
 * Resolution Distribution Section
 *
 * One server: two side-by-side cards. Up to three: a card per server. More: a row per server.
 */
export function ResolutionDistributionSection({
  serverId,
  selectedServers,
  isMultiServer,
}: ResolutionDistributionSectionProps) {
  if (isMultiServer && selectedServers && selectedServers.length >= SERVER_ROWS_FROM) {
    return <ResolutionTables servers={selectedServers} />;
  }

  if (isMultiServer && selectedServers && selectedServers.length > 0) {
    return (
      <PerServerCardGrid
        servers={selectedServers}
        renderServer={(server) => <ServerResolutionCard serverId={server.id} />}
      />
    );
  }

  return <SingleServerResolutionSection serverId={serverId} />;
}
