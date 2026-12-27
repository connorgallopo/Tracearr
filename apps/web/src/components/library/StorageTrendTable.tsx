import { useTranslation } from 'react-i18next';
import type { LibraryStorageResponse, Server } from '@tracearr/shared';
import {
  byteUnit,
  forecastDays,
  storageForecast,
  StoragePredictionChart,
  type StoragePeriod,
} from '@/components/charts';
import { Sparkline } from '@/components/charts/Sparkline';
import type { ForecastPoint } from '@/components/charts/storageForecast';
import { ServerTable, type ServerColumn, type ServerQuery } from '@/components/server';
import { formatBytes, formatDecimal } from '@/lib/formatters';

interface StorageTrendTableProps {
  servers: Server[];
  queries: ReadonlyMap<string, ServerQuery<LibraryStorageResponse>>;
  period: StoragePeriod;
  showPredictions: boolean;
}

/** Null while there are too few days behind the measured growth to use it. */
function monthlyGrowth({ growthRate, predictions }: LibraryStorageResponse): number | null {
  const days = growthRate.fitDays ?? predictions.currentDataDays;
  return days < predictions.minDataDays ? null : Number(growthRate.bytesPerMonth);
}

function LineKey({ color, dashed }: { color: string; dashed?: boolean }) {
  return (
    <svg aria-hidden="true" width={18} height={8} viewBox="0 0 18 8">
      <path
        d="M0 4H18"
        stroke={color}
        strokeWidth={2}
        strokeDasharray={dashed ? '4 3' : undefined}
      />
    </svg>
  );
}

/** Each server's storage as a row: its trend, size, growth and prediction. A row opens the chart. */
export function StorageTrendTable({
  servers,
  queries,
  period,
  showPredictions,
}: StorageTrendTableProps) {
  const { t } = useTranslation(['pages', 'common']);
  const days = showPredictions ? forecastDays(period) : 0;
  const forecastOf = (data: LibraryStorageResponse) => {
    // The server withholds its predictions while it has too few days to go on
    if (days === 0 || !data.predictions.day30) return undefined;
    const points = storageForecast(data, period);
    const last = points[points.length - 1];
    return last && last.bytes > 0 ? last : undefined;
  };

  const rangeText = ({ low, high }: ForecastPoint) => {
    const { unit, divisor } = byteUnit(high);
    return t('library.charts.storage.range', {
      low: formatDecimal(low / divisor),
      high: formatDecimal(high / divisor),
      unit,
    });
  };

  const growthText = (data: LibraryStorageResponse) => {
    const growth = monthlyGrowth(data);
    if (growth === null) return t('library.storage.insufficientData');
    if (growth === 0) return t('library.storage.zeroGrowth');
    const size = formatBytes(Math.abs(growth));
    return growth > 0
      ? t('library.storage.growthPerMonth', { size })
      : t('library.storage.shrinkPerMonth', { size });
  };

  const columns: ServerColumn<LibraryStorageResponse>[] = [
    {
      id: 'trend',
      header: t('library.storage.storageTrend'),
      width: 6.5,
      phoneWidth: 4,
      cell: (data) => {
        const forecast = forecastOf(data);
        return (
          <Sparkline
            values={data.history.map((day) => Number(day.totalSizeBytes))}
            forecast={forecast && { value: forecast.bytes, steps: days }}
            width={144}
            height={28}
            fit
            className="block w-full"
          />
        );
      },
    },
    {
      id: 'size',
      header: t('common:labels.size'),
      width: 5.5,
      phoneWidth: 4.25,
      numeric: true,
      sortValue: (data) => Number(data.current.totalSizeBytes),
      cell: (data) => formatBytes(data.current.totalSizeBytes),
    },
    {
      id: 'growth',
      header: t('library.storage.growthRate'),
      width: 8.25,
      phoneWidth: 5.5,
      numeric: true,
      sortValue: monthlyGrowth,
      cell: growthText,
    },
  ];
  if (days > 0) {
    columns.push({
      id: 'prediction',
      header: t('library.storage.predictedIn', { count: days }),
      width: 10.25,
      phoneWidth: 4.5,
      numeric: true,
      sortValue: (data) => forecastOf(data)?.bytes,
      cell: (data) => {
        const forecast = forecastOf(data);
        if (!forecast) return '—';
        return (
          <>
            {formatBytes(forecast.bytes)}
            {/* Without room for it here, the opened row has it */}
            <span className="text-muted-foreground block text-xs @max-2xl:hidden">
              {rangeText(forecast)}
            </span>
          </>
        );
      },
    });
  }

  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <span className="flex items-center gap-1.5">
          <LineKey color="oklch(var(--primary))" />
          {t('library.charts.storage.historical')}
        </span>
        {days > 0 && (
          <span className="flex items-center gap-1.5">
            <LineKey color="oklch(var(--chart-2))" dashed />
            {t('library.charts.storage.prediction')}
          </span>
        )}
        <span>{t('library.charts.ownScale')}</span>
      </div>
      <ServerTable
        label={t('library.storage.storageTrend')}
        servers={servers}
        queries={queries}
        columns={columns}
        errorMessage={t('library.storage.failedToLoad')}
        renderDetail={(data, server) => {
          const forecast = forecastOf(data);
          return (
            <>
              {forecast && (
                <p className="text-muted-foreground mb-2 text-xs @2xl:hidden">
                  {t('library.storage.predictedIn', { count: days })}: {rangeText(forecast)}
                </p>
              )}
              <StoragePredictionChart
                label={`${t('library.storage.storageTrend')}, ${server.name}`}
                data={data}
                height={300}
                period={period}
                showPredictions={forecast !== undefined}
              />
            </>
          );
        }}
      />
    </div>
  );
}
