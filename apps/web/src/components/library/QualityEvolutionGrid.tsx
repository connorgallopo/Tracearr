import { useTranslation } from 'react-i18next';
import { Maximize2 } from 'lucide-react';
import type { LibraryQualityResponse, Server } from '@tracearr/shared';
import { QualityLegend, qualityTiers, QualityTimelineChart } from '@/components/charts';
import { ServerName } from '@/components/server';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { libraryQualityQuery } from '@/hooks/queries/useLibrary';
import { useMultiServerQuery } from '@/hooks/useMultiServerQuery';
import type { ApiLibraryParams } from '@/hooks/useTimeRange';
import { RowErrorState } from './ErrorState';

interface QualityEvolutionGridProps {
  servers: Server[];
  apiParams: ApiLibraryParams;
  mediaType: LibraryQualityResponse['mediaType'];
}

/** Quality over time as one small chart per server. Each opens at full size. */
export function QualityEvolutionGrid({ servers, apiParams, mediaType }: QualityEvolutionGridProps) {
  const { t } = useTranslation('pages');
  const { byServer } = useMultiServerQuery<LibraryQualityResponse>(
    servers.map((server) => server.id),
    (id) =>
      libraryQualityQuery(id, apiParams.period, mediaType, apiParams.startDate, apiParams.endDate)
  );
  const tiers = qualityTiers(
    [...byServer.values()].flatMap((query) => (query.data ? [query.data] : []))
  );

  return (
    <div className="@container space-y-4">
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-6 gap-y-1 text-xs">
        <QualityLegend tiers={tiers} />
        <p>{t('library.charts.ownScale')}</p>
      </div>

      <div className="grid gap-x-6 gap-y-4 @sm:grid-cols-[repeat(auto-fill,minmax(14rem,1fr))]">
        {servers.map((server) => {
          const query = byServer.get(server.id);
          const label = `${t('library.quality.qualityEvolution')}, ${server.name}`;
          const chart = (size: { height: number; compact?: boolean }) =>
            query?.isError && !query.data ? (
              <RowErrorState
                message={t('library.quality.failedToLoad')}
                onRetry={() => void query.refetch()}
              />
            ) : (
              <QualityTimelineChart
                {...size}
                label={label}
                data={query?.data}
                isLoading={!query?.data}
              />
            );
          return (
            <div key={server.id} data-retry-scope className="min-w-0">
              <Dialog>
                <DialogTrigger
                  data-retry-focus
                  aria-label={t('library.quality.openFullSize', { server: server.name })}
                  className="hover:bg-muted/50 focus-visible:ring-ring/(--ring-alpha) -mx-2 flex min-h-8 w-[calc(100%+1rem)] items-start justify-between gap-2 rounded-md px-2 py-1 text-left text-sm font-medium outline-none focus-visible:ring-[3px] max-md:min-h-11 max-md:items-center"
                >
                  <ServerName server={server} className="min-w-0" />
                  <Maximize2
                    aria-hidden="true"
                    className="text-muted-foreground mt-0.5 size-4 shrink-0"
                  />
                </DialogTrigger>
                <DialogContent className="sm:max-w-5xl">
                  <DialogHeader className="pr-6">
                    <DialogTitle className="leading-snug">
                      <ServerName server={server} />
                    </DialogTitle>
                    <DialogDescription>{t('library.quality.qualityEvolution')}</DialogDescription>
                  </DialogHeader>
                  {chart({ height: 400 })}
                </DialogContent>
              </Dialog>
              {chart({ height: 125, compact: true })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
