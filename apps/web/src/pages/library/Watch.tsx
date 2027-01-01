import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, Clock, CheckCircle2, Flame, BarChart3 } from 'lucide-react';
import { StatCard } from '@/components/ui/stat-card';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  BingeHighlightsTable,
  CompletionTable,
  ErrorState,
  MostWatchedSection,
} from '@/components/library';
import { EmptyState } from '@/components/ui/empty-state';
import { HourlyDistributionChart, MonthlyTrendChart } from '@/components/charts';
import { useLibraryWatch, useLibraryPatterns } from '@/hooks/queries';
import { useServer } from '@/hooks/useServer';
import { toApiLibraryParams, useTimeRange } from '@/hooks/useTimeRange';
import { weekdayName, formatWatchTime, formatTrendDate, formatHourOfDay } from '@/lib/dateFormat';
import { formatDecimal, formatNumber, formatPercent } from '@/lib/formatters';
import { cn } from '@/lib/utils';

export function LibraryWatch() {
  const { t } = useTranslation(['pages', 'common']);
  const { selectedServerIds, selectedServers, isMultiServer } = useServer();
  const { value: timeRange } = useTimeRange();
  const [isListThere, setIsListThere] = useState(false);
  const showBelow = useCallback(() => setIsListThere(true), []);

  const range = toApiLibraryParams(timeRange);
  const watch = useLibraryWatch(selectedServerIds, null, range);
  const patterns = useLibraryPatterns(selectedServerIds, null, range);

  const summary = watch.data?.summary;

  // Show error state with retry
  if (watch.isError || patterns.isError) {
    return (
      <div className="space-y-6">
        <ErrorState
          title={t('library.watch.failedToLoad')}
          message={
            watch.error?.message ?? patterns.error?.message ?? t('library.watch.failedToLoadDesc')
          }
          onRetry={() => {
            void watch.refetch();
            void patterns.refetch();
          }}
        />
      </div>
    );
  }

  if (!watch.isLoading && summary?.totalItems === 0) {
    return (
      <div className="space-y-6">
        <EmptyState
          icon={BarChart3}
          title={t('library.watch.noData')}
          description={t('library.watch.noDataDesc')}
        />
      </div>
    );
  }

  const trend = patterns.data?.trend;
  // The server reports hour 0 and Sunday as the peak of a range with no plays
  const peakTimes = patterns.data?.peakTimes;
  const peak = peakTimes?.hourlyDistribution.some((h) => h.watchCount > 0) ? peakTimes : undefined;
  const totalCompleted = summary
    ? summary.completion.movie.completed + summary.completion.episode.completed
    : 0;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard
          icon={Eye}
          label={t('common:playback.played')}
          value={formatNumber(summary?.watchedCount ?? 0)}
          subValue={t('library.watch.playedOfValue', {
            total: summary?.totalItems ?? 0,
            pct: (summary?.watchedPct ?? 0).toFixed(0),
          })}
          isLoading={watch.isLoading}
        />
        <StatCard
          icon={Clock}
          label={t('library.watch.totalWatchTime')}
          value={formatWatchTime(summary?.totalWatchMs ?? 0)}
          subValue={t('library.watch.avgPlaysPerItemValue', {
            value: formatDecimal(summary?.avgPlaysPerItem ?? 0),
          })}
          isLoading={watch.isLoading}
        />
        <StatCard
          icon={CheckCircle2}
          label={t('library.watch.completed')}
          value={t('library.storage.itemCount', { count: totalCompleted })}
          isLoading={watch.isLoading}
        />
        <StatCard
          icon={Flame}
          label={t('library.watch.peakHour')}
          value={peak ? formatHourOfDay(peak.peakHour) : '-'}
          subValue={peak ? weekdayName(peak.peakDayOfWeek, 'long') : ''}
          isLoading={patterns.isLoading}
        />
      </div>

      {/* Most Watched Section with Movies/Shows Tabs */}
      <MostWatchedSection
        serverIds={selectedServerIds}
        selectedServers={selectedServers}
        isMultiServer={isMultiServer}
        timeRange={timeRange}
        onFirstLoad={showBelow}
      />

      {/* How far down these stand depends on the list above, so they wait unseen for it */}
      <div className={cn('space-y-6', !isListThere && 'invisible')}>
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">{t('common:labels.completion')}</CardTitle>
          </CardHeader>
          <CardContent>
            <CompletionTable servers={selectedServers} range={range} />
          </CardContent>
        </Card>

        {/* Viewing Patterns Section - Two Columns */}
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Left: Hourly Distribution */}
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base font-medium">
                  {t('library.watch.viewingHours')}
                </CardTitle>
                {peak && (
                  <Badge variant="outline">
                    {t('library.watch.peak')} {formatHourOfDay(peak.peakHour)}
                  </Badge>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <HourlyDistributionChart
                data={peakTimes?.hourlyDistribution}
                isLoading={patterns.isLoading}
                height={220}
              />
            </CardContent>
          </Card>

          {/* Right: Viewing trend with highlights */}
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base font-medium">
                  {t('library.watch.viewingTrend')}
                </CardTitle>
                {trend?.busiest && trend.quietest && (
                  <div className="flex flex-wrap gap-2">
                    <Badge variant="success" className="text-xs">
                      {t('library.watch.busiest')} {formatTrendDate(trend.busiest, trend.bucket)}
                    </Badge>
                    <Badge variant="outline" className="text-xs">
                      {t('library.watch.quietest')} {formatTrendDate(trend.quietest, trend.bucket)}
                    </Badge>
                  </div>
                )}
              </div>
            </CardHeader>
            <CardContent>
              <MonthlyTrendChart trend={trend} isLoading={patterns.isLoading} height={220} />
            </CardContent>
          </Card>
        </div>

        {/* Binge Highlights Section - Full Width */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">
              {t('library.watch.bingeHighlights')}
            </CardTitle>
            <p className="text-muted-foreground text-sm">
              {t('library.watch.bingeHighlightsDesc')}
            </p>
            {patterns.data?.summary && (
              <CardAction className="text-right">
                <p className="text-lg font-medium">
                  {formatPercent(patterns.data.summary.consecutivePlaysPct, 0)}
                </p>
                <p className="text-muted-foreground text-xs">
                  {t('library.watch.consecutivePlays')}
                </p>
              </CardAction>
            )}
          </CardHeader>
          <CardContent>
            <BingeHighlightsTable
              data={patterns.data?.bingeShows}
              isLoading={patterns.isLoading}
              selectedServers={selectedServers}
              isMultiServer={isMultiServer}
            />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
