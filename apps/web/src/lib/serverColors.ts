const HEX = /^#[0-9a-f]{6}$/i;
/** What a dot or a line needs to be seen (WCAG 1.4.11). */
const MIN_CONTRAST = 3;
/** The cards of the two themes, which dots and lines are drawn on. */
const DARK_CARD = '#0A1214';
const LIGHT_CARD = '#FFFFFF';

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = channels(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

const drawn = new Map<string, string>();

/** A server's color as one theme draws it: lighter on dark or darker on light until it is seen. */
export function serverColorOn(color: string, dark: boolean): string {
  if (!HEX.test(color)) return color;
  const key = `${color}${dark}`;
  let shade = drawn.get(key);
  if (shade === undefined) {
    const card = dark ? DARK_CARD : LIGHT_CARD;
    const toward = dark ? 255 : 0;
    shade = color;
    for (let percent = 1; contrastRatio(shade, card) < MIN_CONTRAST; percent += 1) {
      const mixed = channels(color).map((c) => Math.round(c + ((toward - c) * percent) / 100));
      shade = `#${mixed.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    }
    drawn.set(key, shade);
  }
  return shade;
}

/**
 * A server's color for CSS and charts, in the shade the current theme needs. The stored color
 * stays as it is; use this wherever one is drawn as a dot, an edge or a line. None without a color.
 */
export function serverColor(color: string): string;
export function serverColor(color: string | null | undefined): string | undefined;
export function serverColor(color: string | null | undefined): string | undefined {
  if (!color) return undefined;
  const light = serverColorOn(color, false);
  const dark = serverColorOn(color, true);
  return light === dark ? light : `color-mix(in srgb, ${light} var(--light-theme), ${dark})`;
}
