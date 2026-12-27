import { describe, it, expect } from 'vitest';
import {
  SERVER_COLOR_PALETTE,
  SERVER_TYPE_BRAND_COLORS,
  SERVER_TYPES,
  pickServerColor,
  type ServerType,
} from '../index.js';

/** Colors for servers added one after another, on top of the ones already stored. */
function addServers(types: ServerType[], stored: string[] = []): string[] {
  const colors = [...stored];
  for (const type of types) colors.push(pickServerColor(type, colors));
  return colors.slice(stored.length);
}

const times = (count: number, type: ServerType) => Array.from({ length: count }, () => type);

describe('pickServerColor', () => {
  it('gives the first server of a type its brand color, whatever the case of the others', () => {
    for (const type of SERVER_TYPES) {
      expect(pickServerColor(type, [null, undefined])).toBe(SERVER_TYPE_BRAND_COLORS[type]);
    }
    expect(pickServerColor('plex', ['#d89012'])).not.toBe('#D89012');
  });

  it.each([
    ['plex', '#F4A825'],
    ['jellyfin', '#895FDD'],
    ['emby', '#39C668'],
    ['tofa', '#14B8A6'],
    ['silo', '#1718C9'],
  ] as const)(
    'gives a second %s server another color when the first is close to its brand: %s',
    (type, stored) => {
      expect(pickServerColor(type, [stored])).not.toBe(SERVER_TYPE_BRAND_COLORS[type]);
    }
  );

  it('gives out every palette color before one repeats', () => {
    const palette = SERVER_COLOR_PALETTE.map(({ hex }) => hex as string);
    expect(addServers(times(palette.length, 'plex')).sort()).toEqual([...palette].sort());
  });

  it('spreads the repeats evenly once the palette is used up', () => {
    const colors = addServers(times(30, 'plex'));
    const counts = SERVER_COLOR_PALETTE.map(({ hex }) => colors.filter((c) => c === hex).length);
    expect(Math.min(...counts)).toBe(4);
    expect(Math.max(...counts)).toBe(5);
  });

  it('counts a stored color as the palette color nearest to it when all are taken', () => {
    const stored = ['#F4A825', '#895FDD', '#39C668', '#EF4444', '#14B8A6', '#1718C9'];
    expect(pickServerColor('jellyfin', stored)).toBe('#3B82F6');
  });
});
