import { useTranslation } from 'react-i18next';
import { Zap } from 'lucide-react';
import type { BingeShow, Server } from '@tracearr/shared';
import { formatNumber, formatPercent } from '@/lib/formatters';
import { TitlesTable } from './TitlesTable';

interface BingeHighlightsTableProps {
  data: BingeShow[] | undefined;
  isLoading?: boolean;
  selectedServers?: Server[];
  isMultiServer?: boolean;
}

/**
 * Shows people watched back to back: episode plays, consecutive plays, the people who binged and
 * the most episodes one person played in a day.
 */
export function BingeHighlightsTable({
  data,
  isLoading,
  selectedServers,
  isMultiServer,
}: BingeHighlightsTableProps) {
  const { t } = useTranslation(['pages', 'common']);

  return (
    <TitlesTable
      items={data}
      isLoading={isLoading}
      selectedServers={selectedServers}
      isMultiServer={isMultiServer}
      titleHeader={t('library.watch.binge.columns.show')}
      titleOf={(show) => ({
        id: show.showMediaId,
        title: show.showTitle,
        serverIds: show.serverIds,
      })}
      stackedGrid="grid-cols-[12fr_16fr_11fr_12fr]"
      columns={[
        {
          id: 'episodes',
          header: t('common:media.episode_plural'),
          cell: (show) => formatNumber(show.totalEpisodeWatches),
        },
        {
          id: 'consecutive',
          header: t('library.watch.binge.columns.consecutive'),
          cell: (show) => (
            <div className="flex items-center gap-2">
              <span>{formatNumber(show.consecutiveEpisodes)}</span>
              <span className="text-muted-foreground text-xs">
                ({formatPercent(show.consecutivePct, 0)})
              </span>
            </div>
          ),
        },
        {
          id: 'people',
          header: t('library.watch.binge.columns.people'),
          cell: (show) => formatNumber(show.people),
        },
        {
          id: 'maxPerDay',
          header: t('library.watch.binge.columns.maxPerDay'),
          cell: (show) => formatNumber(show.maxEpisodesInOneDay),
        },
      ]}
      empty={{
        icon: Zap,
        title: t('library.watch.binge.empty.title'),
        description: t('library.watch.binge.empty.description'),
      }}
    />
  );
}
