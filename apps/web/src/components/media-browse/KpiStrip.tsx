import { useTranslation } from 'react-i18next';
import { Calendar, CheckCircle2, Clock, Play, Users } from 'lucide-react';
import { verbKeysFor, type MediaStatsResponse, type MediaWatcherEntry } from '@tracearr/shared';
import { formatIsoDay, formatKpiHours } from '@/lib/dateFormat';
import { StatCard } from '@/components/ui/stat-card';
import { formatNumber } from '@/lib/formatters';
import { InlineErrorState } from '@/components/library/ErrorState';
import { wholePercent } from './percent';

interface KpiStripProps {
  mediaType: string | undefined;
  stats: MediaStatsResponse | undefined;
  statsLoading: boolean;
  statsError: boolean;
  onRetryStats: () => void;
  watchers: MediaWatcherEntry[] | undefined;
  watchersLoading: boolean;
  watchersError: boolean;
  onRetryWatchers: () => void;
}

/**
 * Mean of the watchers' non-null completionPct values, 100 only when all of them have finished;
 * null when nobody has a completion figure yet.
 */
export function averageCompletion(watchers: MediaWatcherEntry[]): number | null {
  const values = watchers.map((w) => w.completionPct).filter((p): p is number => p != null);
  if (values.length === 0) return null;
  const mean = wholePercent(values.reduce((sum, value) => sum + value, 0) / values.length);
  return watchers.every((w) => w.finished) ? mean : Math.min(99, mean);
}

export function KpiStrip({
  mediaType,
  stats,
  statsLoading,
  statsError,
  onRetryStats,
  watchers,
  watchersLoading,
  watchersError,
  onRetryWatchers,
}: KpiStripProps) {
  const { t } = useTranslation(['pages', 'common']);

  const watcherList = watchers ?? [];
  const avgCompletion = averageCompletion(watcherList);
  const finishedCount = watcherList.filter((w) => w.finished).length;
  const totalWatchers = watcherList.length;
  const noEpisodesLeft = watcherList.some((w) => w.episodesAvailable === 0);
  const completionDetailKey =
    mediaType === 'movie' || mediaType === 'episode'
      ? 'media.detail.kpis.completion.detailMovie'
      : mediaType === 'artist'
        ? 'media.detail.kpis.completion.detailMusic'
        : 'media.detail.kpis.completion.detail';

  return (
    <div
      className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3"
      data-testid="detail-kpi-strip"
      aria-label={t('media.detail.kpis.ariaLabel')}
    >
      {statsError ? (
        <div className="col-span-full">
          <InlineErrorState message={t('media.detail.kpis.loadError')} onRetry={onRetryStats} />
        </div>
      ) : statsLoading || !stats ? (
        <>
          <StatCard label="" value="" isLoading />
          <StatCard label="" value="" isLoading />
          <StatCard label="" value="" isLoading />
        </>
      ) : (
        <>
          <StatCard
            icon={Play}
            label={t('media.detail.kpis.plays.label')}
            value={formatNumber(stats.windows.all_time.combined.plays)}
            subValue={t('media.detail.kpis.plays.caption')}
          />
          <StatCard
            icon={Clock}
            label={t(verbKeysFor(mediaType).watchTime)}
            value={formatKpiHours(stats.windows.all_time.combined.watchTimeMs)}
            subValue={t('media.detail.kpis.watchTime.detail', {
              hours: Math.round(stats.windows.last_30.combined.watchTimeMs / 3_600_000),
            })}
          />
          <StatCard
            icon={Users}
            label={t(
              mediaType === 'artist'
                ? 'media.detail.kpis.viewers.labelMusic'
                : 'media.detail.kpis.viewers.label'
            )}
            value={formatNumber(stats.windows.all_time.combined.uniqueUsers)}
            subValue={t('media.detail.kpis.viewers.detail')}
          />
        </>
      )}

      {watchersError ? (
        <div className="col-span-full">
          <InlineErrorState
            message={t('media.detail.kpis.completionLoadError')}
            onRetry={onRetryWatchers}
          />
        </div>
      ) : watchersLoading || watchers === undefined ? (
        <StatCard label="" value="" isLoading />
      ) : (
        <StatCard
          icon={CheckCircle2}
          label={t('media.detail.kpis.completion.label')}
          value={avgCompletion != null ? `${avgCompletion}%` : '—'}
          subValue={
            noEpisodesLeft
              ? undefined
              : t(completionDetailKey, { finished: finishedCount, total: totalWatchers })
          }
        />
      )}
    </div>
  );
}

interface MemberKpiStripProps {
  mediaType: string | undefined;
  watchers: MediaWatcherEntry[] | undefined;
  watchersLoading: boolean;
  watchersError: boolean;
  onRetryWatchers: () => void;
  /** Present only when the owner shares anonymous server activity */
  othersCount: number | undefined;
}

/** A member's own numbers for this title; the server leaves every other watcher out. */
export function MemberKpiStrip({
  mediaType,
  watchers,
  watchersLoading,
  watchersError,
  onRetryWatchers,
  othersCount,
}: MemberKpiStripProps) {
  const { t } = useTranslation('pages');
  const own = watchers?.[0];
  const isArtist = mediaType === 'artist';

  return (
    <div
      className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3"
      data-testid="detail-kpi-strip"
      aria-label={t('media.detail.kpis.ariaLabel')}
    >
      {watchersError ? (
        <div className="col-span-full">
          <InlineErrorState message={t('media.detail.kpis.loadError')} onRetry={onRetryWatchers} />
        </div>
      ) : watchersLoading || watchers === undefined ? (
        <>
          <StatCard label="" value="" isLoading />
          <StatCard label="" value="" isLoading />
          <StatCard label="" value="" isLoading />
          <StatCard label="" value="" isLoading />
        </>
      ) : (
        <>
          <StatCard
            icon={Play}
            label={t('media.detail.kpis.yourPlays')}
            value={formatNumber(own?.plays ?? 0)}
          />
          <StatCard
            icon={Clock}
            label={t(
              isArtist ? 'media.detail.kpis.yourListenTime' : 'media.detail.kpis.yourWatchTime'
            )}
            value={formatKpiHours(own?.watchTimeMs ?? 0)}
          />
          <StatCard
            icon={CheckCircle2}
            label={t('media.detail.kpis.yourCompletion')}
            value={own?.completionPct != null ? `${wholePercent(own.completionPct)}%` : '-'}
            subValue={
              own?.episodesAvailable
                ? t('media.detail.kpis.episodesOf', {
                    watched: own.episodesFinished ?? 0,
                    total: own.episodesAvailable,
                  })
                : undefined
            }
          />
          <StatCard
            icon={Calendar}
            label={t(isArtist ? 'media.detail.kpis.lastPlayed' : 'media.detail.kpis.lastWatched')}
            value={own?.lastWatchedDay ? formatIsoDay(own.lastWatchedDay) : '-'}
          />
        </>
      )}
      {othersCount !== undefined && othersCount > 0 && (
        <p className="text-muted-foreground col-span-full text-xs">
          {t(isArtist ? 'media.detail.kpis.playedByOthers' : 'media.detail.kpis.watchedByOthers', {
            count: othersCount,
          })}
        </p>
      )}
    </div>
  );
}
