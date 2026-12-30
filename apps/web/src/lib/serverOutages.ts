import type { ServerOutage } from '@tracearr/shared';

/** Shorter outages are only counted: they never cause a line and are no sign of a repeat. */
export const SHORT_OUTAGE_MS = 120_000;
const TOGETHER_MS = 120_000;
const SAME_TIME_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const FEWEST_REPEATS = 3;
const PERIOD_DAYS = { day: 1, week: 7 } as const;

/** `at` is the usual start on the newest day, to the nearest half hour of that day. */
export type OutageRepeat = { every: 'day' | 'week'; at: Date; times: number };

export function isShortOutage({ startedAt, endedAt }: ServerOutage): boolean {
  return endedAt !== null && Date.parse(endedAt) - Date.parse(startedAt) < SHORT_OUTAGE_MS;
}

/** The same local time on another day, also across a clock change. */
function plusDays(date: Date, days: number): Date {
  const moved = new Date(date);
  moved.setDate(moved.getDate() + days);
  return moved;
}

/** How far each start of the series that ends with `newest` is from the same time of day. */
function seriesOffsets(newest: Date, starts: Date[], periodDays: number): number[] {
  const offsets = [0];
  for (let back = periodDays; ; back += periodDays) {
    const expected = plusDays(newest, -back).getTime();
    const [closest] = starts
      .map((start) => start.getTime() - expected)
      .filter(
        (offset) => Math.max(...offsets, offset) - Math.min(...offsets, offset) <= SAME_TIME_MS
      )
      .sort((a, b) => Math.abs(a) - Math.abs(b));
    if (closest === undefined) return offsets;
    offsets.push(closest);
  }
}

function toHalfHour(date: Date): Date {
  const rounded = new Date(date);
  rounded.setMinutes(Math.round(rounded.getMinutes() / 30) * 30, 0, 0);
  return rounded.getDate() === date.getDate() ? rounded : date;
}

/**
 * Three or more outages in a row at one local time, every day or on one weekday; the longest
 * series. None when more happened at other times: a server that drops out all day long has an
 * outage at any hour.
 */
export function findRepeat(outages: ServerOutage[], now: Date): OutageRepeat | null {
  const starts = outages
    .filter((outage) => outage.reason === 'unreachable' && !isShortOutage(outage))
    .map((outage) => new Date(outage.startedAt));

  // A series has one start a day at most, so among more others than that none counts
  const times = starts.map((start) => start.getTime());
  const days = (Math.max(...times) - Math.min(...times)) / DAY_MS;
  if (starts.length > 2 * (Math.floor(days) + 2)) return null;

  let longest: OutageRepeat | null = null;
  for (const every of ['day', 'week'] as const) {
    const period = PERIOD_DAYS[every];
    const oldest = plusDays(now, -(period + 1));
    for (const newest of starts.filter((start) => start >= oldest)) {
      const offsets = seriesOffsets(newest, starts, period);
      if (offsets.length < FEWEST_REPEATS || offsets.length <= (longest?.times ?? 0)) continue;
      const middle = (Math.min(...offsets) + Math.max(...offsets)) / 2;
      longest = {
        every,
        at: toHalfHour(new Date(newest.getTime() + middle)),
        times: offsets.length,
      };
    }
  }
  return longest && longest.times >= starts.length / 2 ? longest : null;
}

/** The other servers that went down for the same reason within two minutes of this outage. */
export function togetherWith(outage: ServerOutage, all: ServerOutage[]): string[] {
  const startedAt = Date.parse(outage.startedAt);
  const others = all.filter(
    (other) =>
      other.serverId !== outage.serverId &&
      other.reason === outage.reason &&
      Math.abs(Date.parse(other.startedAt) - startedAt) <= TOGETHER_MS
  );
  return [...new Set(others.map((other) => other.serverId))];
}
