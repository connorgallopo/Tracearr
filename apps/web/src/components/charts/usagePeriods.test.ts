import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyBandwidthRow } from '@tracearr/shared';
import { toIsoDate } from '@/lib/dateFormat';
import { usagePeriods, usageTotals } from './usagePeriods';

const row = (
  date: string,
  serverId: string,
  over: Partial<DailyBandwidthRow> = {}
): DailyBandwidthRow => ({
  date,
  serverId,
  sessions: 1,
  totalBytes: 100,
  totalGb: 0,
  avgBitrate: 1000,
  peakBitrate: 1000,
  totalDurationMs: 0,
  avgBitrateMbps: 1,
  totalHours: 0,
  ...over,
});

const NOW = new Date(2026, 11, 26, 15, 0);
const starts = (range: Parameters<typeof usagePeriods>[1], rows = [row('2026-12-25', 'a')]) => {
  const { periods, meta } = usagePeriods(rows, range);
  return { days: periods.map((p) => toIsoDate(new Date(p.x))), meta };
};

describe('usageTotals', () => {
  it('weighs an average by its sessions, like the summary cards', () => {
    const rows = [
      row('2026-12-25', 'a', { sessions: 9, avgBitrate: 2000, totalBytes: 10 }),
      row('2026-12-25', 'b', { sessions: 1, avgBitrate: 12_000, totalBytes: 5 }),
    ];
    expect(usageTotals(rows)).toEqual({ bytes: 15, sessions: 10, averageMbps: 3 });
  });

  it('has no average without a session', () => {
    expect(usageTotals([])).toEqual({ bytes: 0, sessions: 0, averageMbps: null });
  });
});

describe('usagePeriods', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('has a place for every day of the range, also those without a play', () => {
    const { days, meta } = starts({ start: new Date(2026, 11, 22, 15), end: null });

    expect(days).toEqual(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']);
    expect(meta).toMatchObject({
      bucket: 'day',
      partial: { first: true, last: true },
      inProgress: true,
    });
  });

  it('takes a picked range as whole days, its end left out', () => {
    const range = { start: new Date(2026, 11, 10), end: new Date(2026, 11, 13) };
    const { days, meta } = starts(range, [row('2026-12-11', 'a')]);

    expect(days).toEqual(['2026-12-10', '2026-12-11', '2026-12-12']);
    expect(meta).toMatchObject({ partial: { first: false, last: false }, inProgress: false });
  });

  it('starts all time at the first day with a play', () => {
    expect(starts({ start: null, end: null }).days).toEqual(['2026-12-25', '2026-12-26']);
  });

  it('groups a year by week and more by month', () => {
    const year = starts({ start: new Date(2025, 11, 26), end: null });
    expect(year.meta.bucket).toBe('week');
    expect(year.days.length).toBeLessThanOrEqual(54);

    const longer = starts({ start: new Date(2024, 0, 15), end: null });
    expect(longer.meta).toMatchObject({ bucket: 'month', partial: { first: true, last: true } });
    expect(longer.days.slice(0, 2)).toEqual(['2024-01-01', '2024-02-01']);
  });

  it('adds up the days of a week per server and for all of them', () => {
    const rows = [
      row('2026-12-21', 'a', { totalBytes: 1, sessions: 1, avgBitrate: 1000 }),
      row('2026-12-22', 'a', { totalBytes: 2, sessions: 3, avgBitrate: 5000 }),
      row('2026-12-22', 'b', { totalBytes: 4 }),
    ];
    const { periods } = usagePeriods(rows, { start: new Date(2026, 5, 1), end: null });

    const last = periods[periods.length - 1];
    expect(last?.bytes).toBe(7);
    expect(last?.byServer.get('a')).toEqual({ bytes: 3, sessions: 4, averageMbps: 4 });
    expect(last?.byServer.get('b')?.bytes).toBe(4);
  });
});
