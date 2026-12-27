import type Highcharts from 'highcharts';
import type { Server } from '@tracearr/shared';
import { serverColor } from '@/lib/serverColors';
import { CATEGORICAL_COLORS } from './chartUtils';

/** The lines of four or more servers, until one of them is named. */
export const UNNAMED_LINE_COLOR = 'oklch(var(--muted-foreground) / 0.55)';

/** A server's color in a chart; the partial bucket is mixed from it, so every server needs one. */
export function serverLineColor({ color }: Pick<Server, 'color'>, index: number): string {
  return (
    serverColor(color) ??
    CATEGORICAL_COLORS[index % CATEGORICAL_COLORS.length] ??
    CATEGORICAL_COLORS[0]
  );
}

/** How the lines of two or three servers differ besides their color, in display order. */
const LINE_DASHES = [
  { dashStyle: 'Solid', dashArray: undefined },
  { dashStyle: 'ShortDash', dashArray: '7 3' },
  { dashStyle: 'ShortDot', dashArray: '2 3' },
] as const satisfies readonly { dashStyle: Highcharts.DashStyleValue; dashArray?: string }[];

const dashOf = (index: number) => LINE_DASHES[index % LINE_DASHES.length] ?? LINE_DASHES[0];

export function lineDash(index: number): Highcharts.DashStyleValue {
  return dashOf(index).dashStyle;
}

/** A piece of the line drawn for the server at `index`, for the list that names the lines. */
export function LineKey({ color, index = 0 }: { color: string; index?: number }) {
  return (
    <svg aria-hidden="true" width={18} height={8} viewBox="0 0 18 8" className="shrink-0">
      <path
        d="M0 4H18"
        stroke={color}
        strokeWidth={2.5}
        strokeDasharray={dashOf(index).dashArray}
      />
    </svg>
  );
}
