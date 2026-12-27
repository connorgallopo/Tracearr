import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Smartphone, Monitor, CheckCircle2, ArrowRightLeft } from 'lucide-react';
import { formatMediaTech } from '@tracearr/shared';
import type { TranscodeHotspotRow } from '@tracearr/shared';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { StatCard } from '@/components/ui/stat-card';
import { EmptyState } from '@/components/ui/empty-state';
import {
  createDataTableColumnHelper,
  DataTableBody,
  DataTableEmpty,
  DataTableHeader,
  DataTablePager,
  DataTableRoot,
  DataTableViewport,
  useDataTable,
} from '@/components/ui/data-table';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { InlineErrorState } from '@/components/library/ErrorState';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  useDeviceCompatibility,
  useDeviceCompatibilityMatrix,
  useDeviceHealth,
  useTranscodeHotspots,
} from '@/hooks/queries';
import { useServer } from '@/hooks/useServer';
import { useTimeRange } from '@/hooks/useTimeRange';
import { formatNumber } from '@/lib/formatters';
import { cn } from '@/lib/utils';
import { DeviceMatrix, DeviceMatrixTable, directPlayTone } from '@/components/charts/DeviceMatrix';
import { PerServerCardGrid, SERVER_ROWS_FROM, ServerName } from '@/components/server';
import { useIsMobile } from '@/hooks/use-mobile';
import { PeopleLink } from '@/components/stats/PeopleLink';
import { usePagerLabels } from '@/components/users/detail/usePagerLabels';
import type { Server } from '@tracearr/shared';

const hotspotColumn = createDataTableColumnHelper<TranscodeHotspotRow>();

// The hotspots query groups by these four, so together they identify a row.
const getHotspotRowId = (row: TranscodeHotspotRow) =>
  `${row.serverId}-${row.device}-${row.videoCodec}-${row.audioCodec}`;

// The table renders no pager, so one page has to hold every row the endpoint returns.
const UNPAGINATED_PAGE_SIZE = 100;

/** Rows shown at once, as many as keep the two cards beside each other about as high. */
const DEVICES_PER_PAGE = { one: 8, several: 10 };
const ONE_SERVER_HOTSPOTS = 5;

/** Fits the three columns of the hotspots on a phone. */
const TIGHT_ON_PHONES = 'max-md:px-1.5';

/** Fewest sessions of a device with a codec for the matrix to give a rate. */
const MATRIX_MIN_SESSIONS = 5;

export function StatsDevices() {
  const { t } = useTranslation(['pages', 'common']);
  const { apiParams } = useTimeRange();
  const { selectedServerIds, selectedServers, isMultiServer } = useServer();
  const isMobile = useIsMobile();

  const compatibility = useDeviceCompatibility(apiParams, selectedServerIds);
  const matrixResult = useDeviceCompatibilityMatrix(
    selectedServerIds,
    apiParams,
    MATRIX_MIN_SESSIONS
  );
  const deviceHealth = useDeviceHealth(apiParams, selectedServerIds);
  const hotspots = useTranscodeHotspots(apiParams, selectedServerIds);

  const summary = compatibility.data?.summary;
  const asRows = selectedServers.length >= SERVER_ROWS_FROM;

  // Resolve a Server object by id from selectedServers; returns undefined when id is unknown.
  const resolveServer = useCallback(
    (serverId: string): Server | undefined => selectedServers.find((s) => s.id === serverId),
    [selectedServers]
  );

  const matrixOf = (serverId: string, surface?: string) => {
    const result = matrixResult.byServer.get(serverId);
    return (
      <DeviceMatrix
        data={result?.data}
        isLoading={result?.isLoading ?? matrixResult.isLoading}
        error={result?.error}
        onRetry={() => void result?.refetch()}
        surface={surface}
      />
    );
  };

  // Another range or selection starts at its first page again
  const listKey = JSON.stringify([apiParams, selectedServerIds]);
  const [turnedTo, setTurnedTo] = useState({ listKey, page: 1 });
  const devicesPerPage = DEVICES_PER_PAGE[isMultiServer ? 'several' : 'one'];
  const pageCount = Math.ceil((deviceHealth.data?.data.length ?? 0) / devicesPerPage);
  const page = turnedTo.listKey === listKey ? Math.min(turnedTo.page, Math.max(pageCount, 1)) : 1;
  const turnTo = (next: number) => setTurnedTo({ listKey, page: next });
  const pagerLabels = usePagerLabels(page, pageCount);
  const hotspotRows = useMemo(
    () => (isMultiServer ? hotspots.data?.data : hotspots.data?.data.slice(0, ONE_SERVER_HOTSPOTS)),
    [hotspots.data, isMultiServer]
  );

  const hotspotColumns = useMemo(() => {
    const serverLabel = (serverId: string) => {
      const server = isMultiServer ? resolveServer(serverId) : undefined;
      return (
        server && (
          <div className="flex max-w-48">
            <ServerName label server={server} />
          </div>
        )
      );
    };
    return hotspotColumn.columns([
      hotspotColumn.accessor('device', {
        header: t('devices.deviceAndCodec'),
        enableSorting: false,
        cell: ({ row }) => (
          <>
            <div className="font-medium">{row.original.device}</div>
            <div className="text-muted-foreground text-xs">
              {formatMediaTech(row.original.videoCodec)} +{' '}
              {formatMediaTech(row.original.audioCodec)}
            </div>
            {isMobile && serverLabel(row.original.serverId)}
          </>
        ),
      }),
      ...(isMultiServer && !isMobile
        ? [
            hotspotColumn.display({
              id: 'server',
              header: t('common:labels.server'),
              enableSorting: false,
              cell: ({ row }) => serverLabel(row.original.serverId),
            }),
          ]
        : []),
      hotspotColumn.accessor('transcodeCount', {
        header: t('devices.transcodes'),
        enableSorting: false,
        meta: {
          numeric: true,
          headerClassName: TIGHT_ON_PHONES,
          cellClassName: cn('font-mono', TIGHT_ON_PHONES),
        },
        cell: ({ row }) => formatNumber(row.original.transcodeCount),
      }),
      hotspotColumn.accessor('pctOfTotalTranscodes', {
        header: t('devices.pctOfTotal'),
        enableSorting: false,
        meta: {
          numeric: true,
          headerClassName: TIGHT_ON_PHONES,
          cellClassName: TIGHT_ON_PHONES,
        },
        cell: ({ row }) => <Badge variant="warning">{row.original.pctOfTotalTranscodes}%</Badge>,
      }),
    ]);
  }, [t, isMultiServer, isMobile, resolveServer]);

  const { table: hotspotsTable } = useDataTable<TranscodeHotspotRow>({
    columns: hotspotColumns,
    data: hotspotRows,
    getRowId: getHotspotRowId,
    pageSize: UNPAGINATED_PAGE_SIZE,
  });

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      {compatibility.isError ? (
        <InlineErrorState
          message={compatibility.error?.message ?? t('common:errors.unexpectedError')}
          onRetry={() => void compatibility.refetch()}
        />
      ) : (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Tooltip>
            <TooltipTrigger asChild>
              {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users reach the tooltip through this wrapper */}
              <div tabIndex={0} className="cursor-help">
                <StatCard
                  icon={Smartphone}
                  label={t('devices.analyzedSessions')}
                  value={formatNumber(summary?.totalSessions ?? 0)}
                  isLoading={compatibility.isLoading}
                />
              </div>
            </TooltipTrigger>
            <TooltipContent>{t('devices.analyzedSessionsScope')}</TooltipContent>
          </Tooltip>
          <StatCard
            icon={CheckCircle2}
            label={t('devices.directPlayRate')}
            value={`${summary?.directPlayPct ?? 0}%`}
            subValue={t('devices.videoAndAudio')}
            isLoading={compatibility.isLoading}
          />
          <StatCard
            icon={Monitor}
            label={t('devices.uniqueDevices')}
            value={formatNumber(summary?.uniqueDevices ?? 0)}
            isLoading={compatibility.isLoading}
          />
          <StatCard
            icon={ArrowRightLeft}
            label={t('devices.uniqueCodecs')}
            value={summary?.uniqueCodecs ?? 0}
            isLoading={compatibility.isLoading}
          />
        </div>
      )}

      {/* Device Health + Transcode Hotspots */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {/* Device Health Rankings */}
        <Card>
          <CardHeader>
            <CardTitle>{t('devices.deviceHealth')}</CardTitle>
            <CardDescription>
              {t('devices.deviceHealthDesc')} {t('devices.deviceHealthOrder')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {deviceHealth.isError ? (
              <InlineErrorState
                message={deviceHealth.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void deviceHealth.refetch()}
              />
            ) : deviceHealth.isLoading ? (
              <div className="space-y-4">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-8 w-full" />
                ))}
              </div>
            ) : deviceHealth.data && deviceHealth.data.data.length > 0 ? (
              <div className="@container space-y-4">
                <ul aria-label={t('devices.deviceHealth')} className="space-y-4">
                  {deviceHealth.data.data
                    .slice((page - 1) * devicesPerPage, page * devicesPerPage)
                    .map((device) => {
                      const deviceServer = resolveServer(device.serverId);
                      return (
                        <li key={`${device.serverId}-${device.device}`} className="space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
                            <div className="flex min-w-0 grow basis-full flex-wrap items-center gap-x-2 gap-y-1 @md:basis-0">
                              <span
                                className="max-w-full shrink-0 truncate font-medium"
                                title={device.device}
                              >
                                {device.device}
                              </span>
                              {isMultiServer && deviceServer && (
                                <div className="flex max-w-full min-w-0">
                                  <ServerName label server={deviceServer} />
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 grow items-center justify-between gap-2 @md:grow-0">
                              <span className="text-muted-foreground text-xs">
                                {t('devices.transcodedOf', {
                                  count: device.transcodeCount,
                                  sessions: device.sessions,
                                })}
                              </span>
                              <span
                                className={cn(
                                  'font-semibold',
                                  directPlayTone(device.directPlayPct).text
                                )}
                              >
                                {t('userDetail.overview.directPlayShare', {
                                  value: device.directPlayPct,
                                })}
                              </span>
                            </div>
                          </div>
                          <div className="bg-muted relative h-2 w-full overflow-hidden rounded-full">
                            <div
                              className={cn(
                                'absolute inset-y-0 left-0 rounded-full',
                                directPlayTone(device.directPlayPct).fill
                              )}
                              style={{ width: `${device.directPlayPct}%` }}
                            />
                          </div>
                        </li>
                      );
                    })}
                </ul>
                <DataTablePager
                  page={page}
                  pageCount={pageCount}
                  canPrevious={page > 1}
                  canNext={page < pageCount}
                  onPrevious={() => turnTo(page - 1)}
                  onNext={() => turnTo(page + 1)}
                  onPage={turnTo}
                  labels={pagerLabels}
                />
              </div>
            ) : (
              <EmptyState icon={Monitor} title={t('common:empty.noDeviceData')} className="py-8" />
            )}
          </CardContent>
        </Card>

        {/* Transcode Hotspots */}
        <Card>
          <CardHeader>
            <CardTitle>{t('devices.transcodeHotspots')}</CardTitle>
            <CardDescription>{t('devices.transcodeHotspotsDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            {hotspots.isError ? (
              <InlineErrorState
                message={hotspots.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void hotspots.refetch()}
              />
            ) : (
              <DataTableRoot density="compact">
                <DataTableViewport flush>
                  <DataTableHeader table={hotspotsTable} />
                  <DataTableBody
                    table={hotspotsTable}
                    isLoading={hotspots.isLoading}
                    loadingLabel={t('common:states.loading')}
                    empty={
                      <DataTableEmpty
                        table={hotspotsTable}
                        icon={CheckCircle2}
                        title={t('devices.noTranscodeHotspots')}
                      />
                    }
                  />
                </DataTableViewport>
              </DataTableRoot>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Matrix View */}
      <Card>
        <CardHeader>
          <CardTitle>{t('devices.compatibilityMatrix')}</CardTitle>
          <CardDescription>
            {t(asRows ? 'devices.compatibilityMatrixServers' : 'devices.compatibilityMatrixDesc')}{' '}
            {t('devices.compatibilityMatrixMinimum', { count: MATRIX_MIN_SESSIONS })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {asRows ? (
            <DeviceMatrixTable servers={selectedServers} matrix={matrixResult} />
          ) : isMultiServer ? (
            <PerServerCardGrid
              servers={selectedServers}
              renderServer={(server) => matrixOf(server.id, 'bg-card')}
            />
          ) : (
            matrixOf(selectedServerIds[0] ?? '')
          )}
        </CardContent>
      </Card>

      <PeopleLink
        rank="transcodes"
        titleKey="statsUsers.linkTitle.transcodes"
        descriptionKey="statsUsers.linkBody.transcodes"
      />
    </div>
  );
}
