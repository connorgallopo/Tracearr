import { useTranslation } from 'react-i18next';
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  MediaTypeSeriesChart,
  useChartLink,
  PlatformChart,
  DayOfWeekChart,
  HourOfDayChart,
  QualityChart,
  ConcurrentChart,
  EngagementBreakdownChart,
  PlaysVsSessionsChart,
} from '@/components/charts';
import { InlineErrorState } from '@/components/library/ErrorState';
import {
  usePlaysSeries,
  usePlaysByDayOfWeek,
  usePlaysByHourOfDay,
  usePlatformStats,
  useQualityStats,
  useConcurrentStats,
  useEngagementStats,
} from '@/hooks/queries';
import { useAuth } from '@/hooks/useAuth';
import { useServer } from '@/hooks/useServer';
import { useTimeRange } from '@/hooks/useTimeRange';
import { formatKpiHours } from '@/lib/dateFormat';
import { cn } from '@/lib/utils';

const BY_MEDIA_TYPE = { groupBy: 'mediaType' } as const;

export function StatsActivity() {
  const { t } = useTranslation(['pages', 'common']);
  const { value: timeRange, apiParams } = useTimeRange();
  const { selectedServerIds } = useServer();
  const { user } = useAuth();
  const isMember = user?.role === 'member';

  // Fetch all stats with the same time range and server filter
  const series = usePlaysSeries(apiParams, selectedServerIds);
  const seriesLink = useChartLink();
  const dayOfWeek = usePlaysByDayOfWeek(apiParams, selectedServerIds, BY_MEDIA_TYPE);
  const hourOfDay = usePlaysByHourOfDay(apiParams, selectedServerIds, BY_MEDIA_TYPE);
  const platforms = usePlatformStats(apiParams, selectedServerIds);
  const quality = useQualityStats(apiParams, selectedServerIds);
  const concurrent = useConcurrentStats(apiParams, selectedServerIds);
  const engagement = useEngagementStats(apiParams, selectedServerIds);

  // Transform data for charts
  const platformData = platforms.data?.map((p) => ({
    name: p.platform ?? t('common:labels.unknown'),
    count: p.count,
  }));
  const totalWatchMs = series.data?.data.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);

  const seriesChart = (unit: 'plays' | 'hours') =>
    series.isError ? (
      <InlineErrorState
        message={series.error?.message ?? t('common:errors.unexpectedError')}
        onRetry={() => void series.refetch()}
      />
    ) : (
      <MediaTypeSeriesChart
        data={series.data?.data}
        meta={series.data?.meta}
        unit={unit}
        isLoading={series.isLoading}
        height={250}
        link={seriesLink}
      />
    );

  return (
    <div className="space-y-6">
      <div className="grid gap-6 md:grid-cols-2">
        {/* Plays Over Time */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">{t('activity.playsOverTime')}</CardTitle>
          </CardHeader>
          <CardContent>{seriesChart('plays')}</CardContent>
        </Card>

        {/* Hours Over Time */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">{t('activity.hoursOverTime')}</CardTitle>
            {totalWatchMs !== undefined && (
              <CardAction className="text-muted-foreground text-sm">
                {t('activity.totalHours', { value: formatKpiHours(totalWatchMs) })}
              </CardAction>
            )}
          </CardHeader>
          <CardContent>{seriesChart('hours')}</CardContent>
        </Card>

        {!isMember && (
          <Card className="md:col-span-2">
            <CardHeader>
              <CardTitle className="text-base font-medium">
                {t('activity.concurrentStreams')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {concurrent.isError ? (
                <InlineErrorState
                  message={concurrent.error?.message ?? t('common:errors.unexpectedError')}
                  onRetry={() => void concurrent.refetch()}
                />
              ) : (
                <ConcurrentChart
                  data={concurrent.data}
                  isLoading={concurrent.isLoading}
                  height={250}
                  period={timeRange.period}
                />
              )}
            </CardContent>
          </Card>
        )}

        {/* Engagement Breakdown */}
        <Card className={cn(isMember && 'md:col-span-2')}>
          <CardHeader>
            <CardTitle className="text-base font-medium">
              {t('activity.engagementBreakdown')}
            </CardTitle>
            <CardDescription>
              {isMember ? t('activity.howYouEngage') : t('activity.howUsersEngage')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {engagement.isError ? (
              <InlineErrorState
                message={engagement.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void engagement.refetch()}
              />
            ) : (
              <EngagementBreakdownChart
                data={engagement.data?.engagementBreakdown}
                isLoading={engagement.isLoading}
                height={250}
              />
            )}
          </CardContent>
        </Card>

        {!isMember && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-medium">
                {t('activity.playsVsSessions')}
              </CardTitle>
              <CardDescription>{t('activity.playsVsSessionsDesc')}</CardDescription>
            </CardHeader>
            <CardContent>
              {engagement.isError ? (
                <InlineErrorState
                  message={engagement.error?.message ?? t('common:errors.unexpectedError')}
                  onRetry={() => void engagement.refetch()}
                />
              ) : (
                <PlaysVsSessionsChart
                  plays={engagement.data?.summary.totalPlays ?? 0}
                  sessions={engagement.data?.summary.totalAllSessions ?? 0}
                  isLoading={engagement.isLoading}
                  height={200}
                />
              )}
            </CardContent>
          </Card>
        )}

        {/* Day of Week */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">
              {t('activity.activityByDayOfWeek')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {dayOfWeek.isError ? (
              <InlineErrorState
                message={dayOfWeek.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void dayOfWeek.refetch()}
              />
            ) : (
              <DayOfWeekChart data={dayOfWeek.data} isLoading={dayOfWeek.isLoading} height={250} />
            )}
          </CardContent>
        </Card>

        {/* Hour of Day */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">
              {t('activity.activityByHourOfDay')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {hourOfDay.isError ? (
              <InlineErrorState
                message={hourOfDay.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void hourOfDay.refetch()}
              />
            ) : (
              <HourOfDayChart data={hourOfDay.data} isLoading={hourOfDay.isLoading} height={250} />
            )}
          </CardContent>
        </Card>

        {/* Platforms */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">{t('activity.platforms')}</CardTitle>
          </CardHeader>
          <CardContent>
            {platforms.isError ? (
              <InlineErrorState
                message={platforms.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void platforms.refetch()}
              />
            ) : (
              <PlatformChart data={platformData} isLoading={platforms.isLoading} height={250} />
            )}
          </CardContent>
        </Card>

        {/* Stream Quality */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-medium">{t('activity.streamQuality')}</CardTitle>
          </CardHeader>
          <CardContent>
            {quality.isError ? (
              <InlineErrorState
                message={quality.error?.message ?? t('common:errors.unexpectedError')}
                onRetry={() => void quality.refetch()}
              />
            ) : (
              <QualityChart data={quality.data} isLoading={quality.isLoading} height={250} />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
