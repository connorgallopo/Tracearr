import { describe, it, expect } from 'vitest';
import { isPlausibleLibraryDate, LIBRARY_DATE_FLOOR, libraryAddedAt } from '../libraryDates.js';

describe('libraryAddedAt', () => {
  it('keeps a plausible candidate date', () => {
    const date = new Date('2020-05-01T00:00:00Z');
    expect(libraryAddedAt(date, 2019)).toEqual(date);
  });

  it('falls back to Jan 1 UTC of the title year', () => {
    expect(libraryAddedAt(new Date(0), 2019)).toEqual(new Date(Date.UTC(2019, 0, 1)));
  });

  it('falls back to the floor when neither date nor year is usable', () => {
    expect(libraryAddedAt(new Date(0), 2003)).toEqual(LIBRARY_DATE_FLOOR);
    expect(libraryAddedAt(undefined, undefined)).toEqual(LIBRARY_DATE_FLOOR);
    expect(libraryAddedAt(new Date('nope'), Number.NaN)).toEqual(LIBRARY_DATE_FLOOR);
  });

  it('returns a copy of the floor, so a caller mutating it cannot move the floor', () => {
    expect(libraryAddedAt(undefined, undefined)).not.toBe(LIBRARY_DATE_FLOOR);
  });
});

describe('isPlausibleLibraryDate', () => {
  it('rejects dates before 2015 and accepts dates after', () => {
    expect(isPlausibleLibraryDate(new Date('0001-01-01'))).toBe(false);
    expect(isPlausibleLibraryDate(new Date('2015-06-01T00:00:00Z'))).toBe(true);
  });
});
