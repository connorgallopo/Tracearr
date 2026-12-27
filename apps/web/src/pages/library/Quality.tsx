import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  ErrorState,
  LibraryEmptyState,
  CodecDistributionSection,
  InlineErrorState,
  QualityEvolutionGrid,
  ResolutionDistributionSection,
} from '@/components/library';
import { QualityTimelineChart } from '@/components/charts';
import { PerServerCardGrid, SERVER_ROWS_FROM } from '@/components/server';
import { useLibraryQuality, useLibraryStatus } from '@/hooks/queries';
import { QUALITY_MEDIA_TYPES, useMediaType } from '@/hooks/useMediaType';
import { useServer } from '@/hooks/useServer';
import { useTimeRange, type ApiLibraryParams } from '@/hooks/useTimeRange';
import { libraryNeedsSetup } from '@/lib/libraryStatus';
import type { Server } from '@tracearr/shared';

type MediaTypeFilter = (typeof QUALITY_MEDIA_TYPES)[number];

/**
 * Per-server quality evolution card rendered inside PerServerCardGrid.
 * Fetches its own data so loading is independent per server.
 */
function ServerQualityEvolutionCard({
  server,
  apiParams,
  mediaType,
}: {
  server: Server;
  apiParams: ApiLibraryParams;
  mediaType: MediaTypeFilter;
}) {
  const { t } = useTranslation('pages');
  const quality = useLibraryQuality(
    server.id,
    apiParams.period,
    mediaType,
    true,
    apiParams.startDate,
    apiParams.endDate
  );

  if (quality.isError && !quality.data) {
    return (
      <InlineErrorState
        message={t('library.quality.failedToLoad')}
        onRetry={() => void quality.refetch()}
      />
    );
  }

  return (
    <QualityTimelineChart
      label={`${t('library.quality.qualityEvolution')}, ${server.name}`}
      data={quality.data}
      isLoading={quality.isLoading}
      height={300}
    />
  );
}

export function LibraryQuality() {
  const { t } = useTranslation(['pages', 'common']);
  const { selectedServers, isMultiServer, selectedServerIds } = useServer();
  // When single-server, the one selected ID drives the quality/status hooks
  const singleServerId = !isMultiServer ? (selectedServerIds[0] ?? null) : null;
  const { apiLibraryParams } = useTimeRange();
  const { value: mediaType } = useMediaType(QUALITY_MEDIA_TYPES);

  const serverIds = useMemo(() => selectedServers.map((s) => s.id), [selectedServers]);
  const statusResult = useLibraryStatus(serverIds);

  // Single-server quality fetch (only used for single-server error state + chart)
  const singleQuality = useLibraryQuality(
    singleServerId ?? undefined,
    apiLibraryParams.period,
    mediaType,
    !isMultiServer,
    apiLibraryParams.startDate,
    apiLibraryParams.endDate
  );

  // Show error state for single-server only; multi-server cards handle errors independently
  if (!isMultiServer && singleQuality.isError) {
    return (
      <div className="space-y-6">
        <ErrorState
          title={t('library.quality.failedToLoad')}
          message={singleQuality.error?.message ?? t('library.quality.failedToLoadDesc')}
          onRetry={singleQuality.refetch}
        />
      </div>
    );
  }

  // Several servers show the page as soon as one of them has data
  const needsSetup =
    serverIds.length > 0 &&
    serverIds.every((id) => libraryNeedsSetup(statusResult.byServer.get(id)?.data));

  if (needsSetup) {
    return (
      <div className="space-y-6">
        <LibraryEmptyState onComplete={singleQuality.refetch} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Quality Evolution Chart - the layout's media type and time range apply to all cards */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base font-medium">
            {t('library.quality.qualityEvolution')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isMultiServer && selectedServers.length >= SERVER_ROWS_FROM ? (
            <QualityEvolutionGrid
              servers={selectedServers}
              apiParams={apiLibraryParams}
              mediaType={mediaType}
            />
          ) : isMultiServer ? (
            <PerServerCardGrid
              servers={selectedServers}
              renderServer={(server) => (
                <ServerQualityEvolutionCard
                  server={server}
                  apiParams={apiLibraryParams}
                  mediaType={mediaType}
                />
              )}
            />
          ) : (
            <QualityTimelineChart
              label={t('library.quality.qualityEvolution')}
              data={singleQuality.data}
              isLoading={singleQuality.isLoading}
              height={300}
            />
          )}
        </CardContent>
      </Card>

      {/* Resolution Distribution - Movies vs TV */}
      <ResolutionDistributionSection
        serverId={singleServerId}
        selectedServers={isMultiServer ? selectedServers : undefined}
        isMultiServer={isMultiServer}
      />

      {/* Codec Distribution - Full width with tabs */}
      <CodecDistributionSection
        serverId={singleServerId}
        selectedServers={isMultiServer ? selectedServers : undefined}
        isMultiServer={isMultiServer}
      />
    </div>
  );
}
