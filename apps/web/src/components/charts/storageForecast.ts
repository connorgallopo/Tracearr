import type { LibraryStorageResponse } from '@tracearr/shared';

export type StoragePeriod = 'day' | 'week' | 'month' | 'year' | 'all' | 'custom';

const FORECAST_DAYS: Record<StoragePeriod, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
  all: 0,
  custom: 0,
};

/** How far ahead a range predicts: as far as it looks back, and not at all without a fixed length. */
export function forecastDays(period: StoragePeriod): number {
  return FORECAST_DAYS[period];
}

export interface ForecastPoint {
  daysOut: number;
  bytes: number;
  low: number;
  high: number;
}

/** Today's size carried on at the measured growth, with a margin that widens over time. */
export function storageForecast(
  data: LibraryStorageResponse,
  period: StoragePeriod
): ForecastPoint[] {
  const days = forecastDays(period);
  const bytesPerDay = Number(data.growthRate.bytesPerDay);
  const currentBytes = Number(BigInt(data.current.totalSizeBytes));
  const { confidence } = data.predictions;
  const marginPercent = confidence === 'high' ? 0.1 : confidence === 'medium' ? 0.25 : 0.5;

  // About as many points as the x axis has ticks: monthly, every 2 days, daily
  const intervalDays = period === 'year' ? 30 : period === 'month' ? 2 : 1;
  return Array.from({ length: Math.ceil(days / intervalDays) }, (_, index) => {
    const daysOut = Math.min((index + 1) * intervalDays, days);
    const bytes = currentBytes + bytesPerDay * daysOut;
    const margin = bytes * marginPercent * (daysOut / days);
    return { daysOut, bytes, low: Math.max(0, bytes - margin), high: bytes + margin };
  });
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/** The unit that fits the largest of a set of sizes, so all of them can share it. */
export function byteUnit(maxBytes: number): { unit: (typeof BYTE_UNITS)[number]; divisor: number } {
  const index =
    maxBytes > 0
      ? Math.min(Math.floor(Math.log(maxBytes) / Math.log(1024)), BYTE_UNITS.length - 1)
      : BYTE_UNITS.indexOf('GB');
  return { unit: BYTE_UNITS[index] ?? 'GB', divisor: 1024 ** index };
}
