import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { Activity, Users, Gauge, Clock, HardDrive } from 'lucide-react';
import { BANDWIDTH_PEAK_STREAMS, type BandwidthPeakStreams } from '@tracearr/shared';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { StatCard } from '@/components/ui/stat-card';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { formatWatchTime } from '@/lib/dateFormat';
import { DailyBandwidthChart } from '@/components/charts/DailyBandwidthChart';
import { PeakBitrateChart } from '@/components/charts/PeakBitrateChart';
import { HoursByBitrateChart } from '@/components/charts/HoursByBitrateChart';
import { InlineErrorState } from '@/components/library/ErrorState';
import { TOP_PEOPLE_LIMIT, TopPeoplePreview } from '@/components/stats/TopPeoplePreview';
import {
  useBandwidthDaily,
  useBandwidthPeak,
  useBandwidthSummary,
  usePeople,
} from '@/hooks/queries';
import { useEnumParam } from '@/hooks/useEnumParam';
import { useServer } from '@/hooks/useServer';
import { useTimeRange } from '@/hooks/useTimeRange';
import { formatBytes } from '@/lib/formatters';
import { withRangeParams } from '@/lib/rangeParams';

const STREAMS_LABEL_KEYS = {
  remote: 'statsBandwidth.remoteStreams',
  all: 'statsBandwidth.allStreams',
} as const satisfies Record<BandwidthPeakStreams, string>;

export function StatsBandwidth() {
  const { t } = useTranslation(['pages', 'common']);
  const { value: timeRange, apiParams, apiDayParams } = useTimeRange();
  const { selectedServerIds, selectedServers, isMultiServer } = useServer();
  const { search } = useLocation();
  const streams = useEnumParam('streams', BANDWIDTH_PEAK_STREAMS, 'remote', {
    omitFallback: true,
  });

  const daily = useBandwidthDaily(apiParams, selectedServerIds);
  const summary = useBandwidthSummary(apiParams, selectedServerIds);
  const peak = useBandwidthPeak(apiParams, selectedServerIds, streams.value);
  const peakError = peak.isError && (
    <InlineErrorState
      message={peak.error?.message ?? t('common:errors.unexpectedError')}
      onRetry={() => void peak.refetch()}
    />
  );
  const people = usePeople(apiDayParams, selectedServerIds, {
    rank: 'data',
    pageSize: TOP_PEOPLE_LIMIT,
  });

  const summaryData = summary.data;

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      {summary.isError ? (
        <InlineErrorState
          message={summary.error?.message ?? t('common:errors.unexpectedError')}
          onRetry={() => void summary.refetch()}
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-5">
          <StatCard
            icon={Activity}
            label={t('common:labels.totalSessions')}
            value={summaryData?.totalSessions.toLocaleString() ?? 0}
            isLoading={summary.isLoading}
          />
          <StatCard
            icon={HardDrive}
            label={t('statsBandwidth.dataTransferred')}
            value={formatBytes(summaryData?.totalBytes ?? 0)}
            isLoading={summary.isLoading}
          />
          <StatCard
            icon={Gauge}
            label={t('statsBandwidth.avgBitrate')}
            value={`${summaryData?.avgBitrateMbps.toFixed(1) ?? 0} Mbps`}
            subValue={t('statsBandwidth.peakBitrate', {
              value: summaryData?.peakBitrateMbps.toFixed(1) ?? 0,
            })}
            isLoading={summary.isLoading}
          />
          <StatCard
            icon={Clock}
            label={t('statsBandwidth.totalWatchTime')}
            value={formatWatchTime(summaryData?.totalDurationMs ?? 0)}
            isLoading={summary.isLoading}
          />
          <StatCard
            icon={Users}
            label={t('statsBandwidth.uniqueUsers')}
            value={summaryData?.uniqueUsers ?? 0}
            isLoading={summary.isLoading}
          />
        </div>
      )}

      <div className="space-y-3">
        <ToggleGroup
          type="single"
          value={streams.value}
          onValueChange={(next) => {
            const picked = BANDWIDTH_PEAK_STREAMS.find((option) => option === next);
            if (picked) streams.setValue(picked);
          }}
          variant="outline"
          aria-label={t('statsBandwidth.streamScope')}
          className="ml-auto"
        >
          {BANDWIDTH_PEAK_STREAMS.map((option) => (
            <ToggleGroupItem key={option} value={option}>
              {t(STREAMS_LABEL_KEYS[option])}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="grid gap-6 lg:grid-cols-5">
          <Card className="lg:col-span-3">
            <CardHeader>
              <CardTitle>{t('statsBandwidth.peakCombined')}</CardTitle>
              <CardDescription>{t('statsBandwidth.peakCombinedDesc')}</CardDescription>
            </CardHeader>
            <CardContent>
              {peakError || (
                <PeakBitrateChart
                  combined={peak.data?.combined}
                  byServer={peak.data?.byServer}
                  meta={peak.data?.meta}
                  servers={selectedServers}
                  isLoading={peak.isLoading}
                />
              )}
            </CardContent>
          </Card>
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle>{t('statsBandwidth.hoursByBitrate')}</CardTitle>
            </CardHeader>
            <CardContent>
              {peakError || (
                <HoursByBitrateChart
                  hoursByBitrate={peak.data?.hoursByBitrate}
                  isLoading={peak.isLoading}
                />
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Bandwidth Chart */}
      <Card>
        <CardHeader>
          <CardTitle>{t('statsBandwidth.dailyUsage')}</CardTitle>
          <CardDescription>{t('statsBandwidth.dailyUsageDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          {daily.isError ? (
            <InlineErrorState
              message={daily.error?.message ?? t('common:errors.unexpectedError')}
              onRetry={() => void daily.refetch()}
            />
          ) : (
            <DailyBandwidthChart
              data={daily.data?.data}
              isLoading={daily.isLoading}
              height={300}
              period={timeRange.period}
              isMultiServer={isMultiServer}
              selectedServers={selectedServers}
            />
          )}
        </CardContent>
      </Card>

      <TopPeoplePreview
        rows={people.data?.data}
        isLoading={people.isLoading}
        error={people.error}
        onRetry={() => void people.refetch()}
        rankHref={withRangeParams('/stats/people?rank=data', search)}
        title={t('statsBandwidth.topPeopleTitle')}
        caption={t('statsBandwidth.topPeopleCaption')}
      />
    </div>
  );
}
