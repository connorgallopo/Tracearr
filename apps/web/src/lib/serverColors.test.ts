import { describe, expect, it } from 'vitest';
import { SERVER_COLOR_PALETTE } from '@tracearr/shared';
import { contrastRatio, serverColor, serverColorOn } from './serverColors';

/** The cards of the dark and the light theme in globals.css. */
const CARDS = { dark: '#0A1214', light: '#FFFFFF' };

const colors = [
  ...SERVER_COLOR_PALETTE.map(({ label, hex }) => [label, hex] as const),
  ['black', '#000000'] as const,
  ['white', '#ffffff'] as const,
];

describe('serverColorOn', () => {
  it.each(colors)('draws %s with a contrast of at least 3 to 1 on both cards', (_, hex) => {
    expect(contrastRatio(serverColorOn(hex, true), CARDS.dark)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(serverColorOn(hex, false), CARDS.light)).toBeGreaterThanOrEqual(3);
  });

  it('leaves a color alone where it shows well enough', () => {
    expect(serverColorOn('#D89012', true)).toBe('#D89012');
    expect(serverColorOn('#0331EA', false)).toBe('#0331EA');
    expect(serverColorOn('#0331EA', true)).not.toBe('#0331EA');
  });
});

describe('serverColor', () => {
  it('is the stored color when both themes can draw it', () => {
    expect(serverColor('#9D60C4')).toBe('#9D60C4');
  });

  it('switches with the theme when one of them needs another shade', () => {
    expect(serverColor('#0331EA')).toBe(
      `color-mix(in srgb, #0331EA var(--light-theme), ${serverColorOn('#0331EA', true)})`
    );
  });

  it('passes on a color it cannot measure', () => {
    expect(serverColor('oklch(var(--chart-1))')).toBe('oklch(var(--chart-1))');
  });
});
