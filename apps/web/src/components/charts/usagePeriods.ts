import type { DailyBandwidthRow, SeriesMeta } from '@tracearr/shared';
import { fromIsoDate, getWeekStart, nextLocalDay } from '@/lib/dateFormat';

type UsageBucket = Extract<SeriesMeta['bucket'], 'day' | 'week' | 'month'>;

export interface UsageTotals {
  bytes: number;
  sessions: number;
  /** Null without a session, since there is nothing to average. */
  averageMbps: number | null;
}

export interface UsagePeriod extends UsageTotals {
  /** Its first midnight, in the browser's time zone. */
  x: number;
  byServer: ReadonlyMap<string, UsageTotals>;
}

export interface UsageRange {
  /** Null for all time, which starts at the first day with a play. */
  start: Date | null;
  /** Exclusive. Null, or later than now, ends at now. */
  end: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** As many columns as a phone still has room for. */
const MAX_DAYS = 62;
const MAX_WEEKS = 53;

function bucketFor(start: Date, end: Date): UsageBucket {
  const days = Math.ceil((end.getTime() - start.getTime()) / DAY_MS);
  return days <= MAX_DAYS ? 'day' : days <= MAX_WEEKS * 7 ? 'week' : 'month';
}

function bucketStart(date: Date, bucket: UsageBucket): Date {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (bucket === 'week') day.setDate(day.getDate() - ((day.getDay() - getWeekStart() + 7) % 7));
  if (bucket === 'month') day.setDate(1);
  return day;
}

function nextBucket(start: Date, bucket: UsageBucket): Date {
  if (bucket === 'day') return nextLocalDay(start);
  const next = new Date(start);
  if (bucket === 'week') next.setDate(next.getDate() + 7);
  else next.setMonth(next.getMonth() + 1);
  return next;
}

/** Sums of some days. The average counts every session once, like the summary cards. */
export function usageTotals(rows: DailyBandwidthRow[]): UsageTotals {
  let bytes = 0;
  let sessions = 0;
  let kbps = 0;
  for (const row of rows) {
    bytes += row.totalBytes;
    sessions += row.sessions;
    kbps += row.avgBitrate * row.sessions;
  }
  return { bytes, sessions, averageMbps: sessions > 0 ? kbps / sessions / 1000 : null };
}

function groupBy<K>(rows: DailyBandwidthRow[], keyOf: (row: DailyBandwidthRow) => K) {
  const groups = new Map<K, DailyBandwidthRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** The days of a range, or its weeks or months when it is long, those without a play included. */
export function usagePeriods(
  rows: DailyBandwidthRow[],
  range: UsageRange
): { bucket: UsageBucket; periods: UsagePeriod[]; meta: SeriesMeta } {
  const now = new Date();
  const inProgress = !range.end || range.end > now;
  const end = inProgress || !range.end ? now : range.end;
  const firstDay = rows.reduce((first, row) => (row.date < first ? row.date : first), '9999');
  const start = range.start ?? fromIsoDate(firstDay) ?? end;
  const bucket = bucketFor(start, end);

  const byBucket = groupBy(rows, (row) => {
    const day = fromIsoDate(row.date);
    return day ? bucketStart(day, bucket).getTime() : null;
  });
  const periods: UsagePeriod[] = [];
  let from = bucketStart(start, bucket);
  const firstStart = from;
  for (; from < end; from = nextBucket(from, bucket)) {
    const inBucket = byBucket.get(from.getTime()) ?? [];
    periods.push({
      x: from.getTime(),
      ...usageTotals(inBucket),
      byServer: new Map(
        [...groupBy(inBucket, (row) => row.serverId)].map(([id, own]) => [id, usageTotals(own)])
      ),
    });
  }

  return {
    bucket,
    periods,
    meta: {
      bucket,
      rangeStart: range.start?.toISOString() ?? null,
      rangeEnd: end.toISOString(),
      partial: { first: range.start !== null && start > firstStart, last: from > end },
      inProgress,
    },
  };
}
