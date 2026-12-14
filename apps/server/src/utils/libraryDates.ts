import { sql, type SQL } from 'drizzle-orm';

/**
 * Library added dates before this year are missing or corrupt metadata (Emby's
 * 0001-01-01, a zero Unix timestamp or file mtime). Kept dates feed the
 * snapshot backfill, which writes one row per day from the earliest item.
 */
export const LIBRARY_DATE_FLOOR_YEAR = 2015;
export const LIBRARY_DATE_FLOOR = new Date(Date.UTC(LIBRARY_DATE_FLOOR_YEAR, 0, 1));
export const LIBRARY_DATE_FLOOR_DAY = '2015-01-01';

// Local-time year on purpose: a UTC check would change results for dates
// within a timezone offset of New Year from what the parsers always stored.
export function isPlausibleLibraryDate(date: Date): boolean {
  return !isNaN(date.getTime()) && date.getFullYear() >= LIBRARY_DATE_FLOOR_YEAR;
}

/** The candidate when plausible, else Jan 1 UTC of the title's year, else the floor. */
export function libraryAddedAt(candidate: Date | undefined, year: number | null | undefined): Date {
  if (candidate && isPlausibleLibraryDate(candidate)) return candidate;
  if (year != null && year >= LIBRARY_DATE_FLOOR_YEAR) {
    const yearStart = new Date(Date.UTC(year, 0, 1));
    if (!isNaN(yearStart.getTime())) return yearStart;
  }
  return new Date(LIBRARY_DATE_FLOOR);
}

export function flooredLibraryDay(day: SQL): SQL {
  return sql`GREATEST(${day}, ${LIBRARY_DATE_FLOOR_DAY}::date)`;
}
