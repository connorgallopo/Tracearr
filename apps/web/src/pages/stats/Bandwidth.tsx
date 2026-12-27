import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { Activity, Users, Gauge, Clock, HardDrive } from 'lucide-react';
import {
  BANDWIDTH_PEAK_STREAMS,
  type BandwidthPeakResponse,
  type BandwidthPeakStreams,
  type Server,
} from '@tracearr/shared';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { StatCard } from '@/components/ui/stat-card';
import { EnumToggle } from '@/components/ui/enum-toggle';
import { InfoHint } from '@/components/ui/info-hint';
import { formatWatchTime } from '@/lib/dateFormat';
import { DailyBandwidthChart, type UsageView } from '@/components/charts/DailyBandwidthChart';
import { PeakBitrateChart, PeakServerList } from '@/components/charts/PeakBitrateChart';
import { useNamedServer } from '@/components/charts/ServerPickList';
import { HoursByBitrateChart } from '@/components/charts/HoursByBitrateChart';
import { InlineErrorState } from '@/components/library/ErrorState';
import { SERVER_ROWS_FROM } from '@/components/server';
import { TOP_PEOPLE_LIMIT, TopPeoplePreview } from '@/components/stats/TopPeoplePreview';
import {
  useBandwidthDaily,
  useBandwidthPeak,
  useBandwidthSummary,
  usePeople,
} from '@/hooks/queries';
import { useEnumParam } from '@/hooks/useEnumParam';
import { useServer } from '@/hooks/useServer';
import { resolveWindow, useTimeRange } from '@/hooks/useTimeRange';
import { formatBytes, formatMbps, formatNumber } from '@/lib/formatters';
import { withRangeParams } from '@/lib/rangeParams';

const STREAMS_LABEL_KEYS = {
  remote: 'statsBandwidth.remoteStreams',
  all: 'statsBandwidth.allStreams',
} as const satisfies Record<BandwidthPeakStreams, string>;

const USAGE_VIEWS = ['data', 'average'] as const satisfies readonly UsageView[];
const USAGE_LABEL_KEYS = {
  data: 'statsBandwidth.dataTransferred',
  average: 'statsBandwidth.avgBitrate',
} as const satisfies Record<UsageView, string>;
const USAGE_DESCRIPTION_KEYS = {
  data: 'statsBandwidth.usageData',
  average: 'statsBandwidth.usageAverage',
} as const satisfies Record<UsageView, string>;

/**
 * The peak chart with the hours per bitrate beside it. The servers are listed under the chart, from
 * four in a card of their own. A component of its own, so pointing at a server redraws no more.
 */
function PeakSection({
  data,
  isLoading,
  servers,
}: {
  data: BandwidthPeakResponse | undefined;
  isLoading: boolean;
  servers: Server[];
}) {
  const { t } = useTranslation(['pages', 'common']);
  const choice = useNamedServer(servers);
  // Without a split the answer does not say which server the streams were on
  const list = !!data?.byServer.length && (
    <PeakServerList
      combined={data.combined}
      byServer={data.byServer}
      servers={servers}
      {...choice}
    />
  );
  const many = servers.length >= SERVER_ROWS_FROM;
  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <Card className="lg:col-span-3">
        <CardHeader>
          <div className="flex items-center gap-1.5">
            <CardTitle>{t('statsBandwidth.peakCombined')}</CardTitle>
            <InfoHint
              text={t('statsBandwidth.peakCombinedDesc')}
              label={t('common:labels.moreInfo')}
            />
          </div>
        </CardHeader>
        <CardContent>
          <PeakBitrateChart
            combined={data?.combined}
            byServer={data?.byServer}
            meta={data?.meta}
            servers={servers}
            named={choice.named}
            isLoading={isLoading}
          />
          {!many && list && (
            <>
              <p className="text-muted-foreground mt-3 mb-1 text-right text-xs">
                {t('statsBandwidth.serverPeak')}
              </p>
              {list}
            </>
          )}
        </CardContent>
      </Card>
      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>{t('statsBandwidth.hoursByBitrate')}</CardTitle>
        </CardHeader>
        <CardContent className="grow">
          <HoursByBitrateChart hoursByBitrate={data?.hoursByBitrate} isLoading={isLoading} />
        </CardContent>
      </Card>
      {many && list && (
        <Card className="lg:col-span-5">
          <CardHeader>
            <CardTitle>{t('statsBandwidth.serverPeaks')}</CardTitle>
          </CardHeader>
          <CardContent>{list}</CardContent>
        </Card>
      )}
    </div>
  );
}

export function StatsBandwidth() {
  const { t } = useTranslation(['pages', 'common']);
  const { value: timeRange, apiParams, apiDayParams } = useTimeRange();
  const { selectedServerIds, selectedServers } = useServer();
  const { search } = useLocation();
  const streams = useEnumParam('streams', BANDWIDTH_PEAK_STREAMS, 'remote', {
    omitFallback: true,
  });
  const usage = useEnumParam('usage', USAGE_VIEWS, 'data', { omitFallback: true });
  const usageRange = useMemo(() => {
    const picked = resolveWindow(timeRange.period, apiParams.startDate, apiParams.endDate);
    return { start: picked?.startDate ?? null, end: picked?.endDate ?? null };
  }, [timeRange.period, apiParams]);

  const daily = useBandwidthDaily(apiParams, selectedServerIds);
  const summary = useBandwidthSummary(apiParams, selectedServerIds);
  const peak = useBandwidthPeak(apiParams, selectedServerIds, streams.value);
  const people = usePeople(apiDayParams, selectedServerIds, {
    rank: 'data',
    pageSize: TOP_PEOPLE_LIMIT,
    includeRequests: false,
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
        <div className="grid grid-cols-2 gap-3 max-xl:*:last:col-span-2 xl:grid-cols-5">
          <StatCard
            icon={Activity}
            label={t('common:labels.totalSessions')}
            value={formatNumber(summaryData?.totalSessions ?? 0)}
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
            value={formatMbps(summaryData?.avgBitrateMbps ?? 0)}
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
            value={formatNumber(summaryData?.uniqueUsers ?? 0)}
            isLoading={summary.isLoading}
          />
        </div>
      )}

      <div className="space-y-3">
        <EnumToggle
          value={streams.value}
          onChange={streams.setValue}
          options={BANDWIDTH_PEAK_STREAMS}
          labelOf={(option) => t(STREAMS_LABEL_KEYS[option])}
          ariaLabel={t('statsBandwidth.streamScope')}
          className="ml-auto max-md:*:h-11"
        />
        {peak.isError ? (
          <InlineErrorState
            message={peak.error?.message ?? t('common:errors.unexpectedError')}
            onRetry={() => void peak.refetch()}
          />
        ) : (
          <PeakSection data={peak.data} isLoading={peak.isLoading} servers={selectedServers} />
        )}
      </div>

      {/* Bandwidth Chart */}
      <Card>
        {/* Without room beside the text the switch goes below it */}
        <CardHeader className="*:@max-2xl/card-header:col-span-full *:@max-2xl/card-header:col-start-1">
          <CardTitle>{t('statsBandwidth.dailyUsage')}</CardTitle>
          <CardDescription>{t(USAGE_DESCRIPTION_KEYS[usage.value])}</CardDescription>
          <CardAction className="@max-2xl/card-header:row-span-1 @max-2xl/card-header:row-start-3 @max-2xl/card-header:justify-self-start">
            <EnumToggle
              value={usage.value}
              onChange={usage.setValue}
              options={USAGE_VIEWS}
              labelOf={(option) => t(USAGE_LABEL_KEYS[option])}
              ariaLabel={t('statsBandwidth.usageView')}
              className="*:h-auto *:min-h-9 *:shrink *:py-1 *:leading-tight *:whitespace-normal max-md:*:min-h-11"
            />
          </CardAction>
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
              range={usageRange}
              view={usage.value}
              servers={selectedServers}
              summary={summary.data}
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
