// Shared x-axis for the live stats cards: absolute timestamps under a sliding
// viewport, since sources tick at different rates and phases.
import { useEffect, type RefObject } from 'react';
import type { HighchartsReact } from 'highcharts-react-official';
import type Highcharts from 'highcharts';
import { SERVER_STATS_CONFIG } from '@tracearr/shared';
import { formatDuration } from '@/lib/dateFormat';
import { AXIS_LABEL_STYLE, AXIS_LINE_COLOR, LEGEND_MUTED, tooltipLine } from './chartUtils';

export const LIVE_STATS_WINDOW_MS = SERVER_STATS_CONFIG.WINDOW_SECONDS * 1000;

const TICK_MS = 1000;
const LABEL_STEP_SECONDS = 20;
const LABEL_STEP_SECONDS_NARROW = 40;

// Hold the right edge behind real time, the same trick as Grafana's "now
// delay": without it the newest region is empty until a sample lands, so the
// line pulls away from the wall and snaps back.
const NOW_DELAY_MS = SERVER_STATS_CONFIG.NOW_DELAY_SECONDS * 1000;

// In the options too, so chart.update() can't drop back to autoscale
export function liveStatsExtremes(now: number) {
  const max = now - NOW_DELAY_MS;
  return { min: max - LIVE_STATS_WINDOW_MS, max };
}

// Ticks hang off the right edge: labels stay put, data flows under them
export function liveStatsTimeAxis(now: number, narrow = false): Highcharts.XAxisOptions {
  const stepMs = (narrow ? LABEL_STEP_SECONDS_NARROW : LABEL_STEP_SECONDS) * 1000;

  return {
    type: 'datetime',
    ...liveStatsExtremes(now),
    tickPositioner() {
      const max = this.max ?? 0;
      const min = this.min ?? max - LIVE_STATS_WINDOW_MS;
      const positions: number[] = [];
      for (let t = max; t >= min; t -= stepMs) positions.unshift(t);
      return positions;
    },
    labels: {
      style: { ...AXIS_LABEL_STYLE, fontSize: '12px' },
      formatter() {
        const seconds = Math.max(Math.round(((this.axis.max ?? 0) - Number(this.value)) / 1000), 0);
        return formatDuration(seconds * 1000, { style: 'compact', emptyValue: 'NOW' });
      },
    },
    lineColor: AXIS_LINE_COLOR,
    tickColor: AXIS_LINE_COLOR,
  };
}

/** The legend inside a live chart. Off where a list of servers names the lines. */
export function liveStatsLegend(enabled: boolean, narrow: boolean): Highcharts.LegendOptions {
  return {
    enabled,
    align: narrow ? 'center' : 'left',
    ...(narrow && { layout: 'horizontal' }),
    verticalAlign: 'top',
    floating: false,
    itemStyle: { ...LEGEND_MUTED.itemStyle, fontWeight: 'normal', fontSize: '12px' },
    itemHoverStyle: LEGEND_MUTED.itemHoverStyle,
  };
}

// Steps the viewport once a second rather than tweening between ticks
export function useSlidingWindow(
  chartRef: RefObject<HighchartsReact.RefObject | null>,
  clockSkewMs: number
): void {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;

    const slide = () => {
      const axis = chartRef.current?.chart?.xAxis?.[0];
      if (!axis) return;
      const { min, max } = liveStatsExtremes(Date.now() + clockSkewMs);
      // No animation: tweening the pan repaints every series path at 60fps for
      // as long as the dashboard is open, and it reads as a pulse
      axis.setExtremes(min, max, true, false);
    };

    const start = () => {
      if (timer) return;
      slide();
      timer = setInterval(slide, TICK_MS);
    };

    const stop = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };

    const onVisibility = () => (document.hidden ? stop() : start());

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [chartRef, clockSkewMs]);
}

const TOOLTIP_MATCH_MS = 3000;

export interface NearestPoint {
  name: string;
  color: string;
  y: number;
}

// Highcharts' shared tooltip needs exact x, which servers never share
export function nearestPoints(hovered: Highcharts.Point): NearestPoint[] {
  const x = Number(hovered.x);
  const found: NearestPoint[] = [];

  for (const series of hovered.series.chart.series) {
    if (!series.visible) continue;

    let best: Highcharts.Point | undefined;
    for (const point of series.points) {
      if (point.y == null) continue;
      if (!best || Math.abs(point.x - x) < Math.abs(best.x - x)) best = point;
    }

    if (best?.y != null && Math.abs(best.x - x) <= TOOLTIP_MATCH_MS) {
      found.push({ name: series.name, color: String(series.color), y: best.y });
    }
  }

  return found;
}

export function nearestPointTooltip(formatValue: (y: number) => string) {
  return function (this: Highcharts.Point): string {
    return nearestPoints(this)
      .map((p) => tooltipLine(p.color, p.name, formatValue(p.y)))
      .join('<br/>');
  };
}

// Null between distant samples so the line breaks instead of bridging
export function withGaps(
  points: [number, number | null][],
  gapSeconds: number
): [number, number | null][] {
  const gapMs = gapSeconds * 1000;
  const out: [number, number | null][] = [];
  let prevX: number | null = null;

  for (const point of points) {
    if (prevX !== null && point[0] - prevX > gapMs) out.push([prevX + 1, null]);
    out.push(point);
    prevX = point[0];
  }

  return out;
}

/** Spans in which a server went longer than `gapSeconds` without a sample. */
export function silentSpells(samples: { at: number }[], gapSeconds: number): [number, number][] {
  return samples.flatMap(({ at }, index): [number, number][] => {
    const previous = samples[index - 1]?.at;
    return previous !== undefined && at - previous > gapSeconds ? [[previous, at]] : [];
  });
}

// Absent bandwidth second means no bytes moved, unless the server was silent then
export function zeroFillSeconds(
  points: [number, number][],
  windowSeconds: number,
  silent: [number, number][] = []
): [number, number | null][] {
  if (points.length === 0) return points;

  const bySecond = new Map(points.map(([x, y]) => [Math.floor(x / 1000), y]));
  const seconds = [...bySecond.keys()];
  // Min/max, not first/last: descending input would draw nothing
  const newest = Math.max(...seconds);
  const oldest = Math.max(Math.min(...seconds), newest - windowSeconds);
  const filled: [number, number | null][] = [];

  for (let s = oldest; s <= newest; s++) {
    const absent = silent.some(([from, to]) => s > from && s < to) ? null : 0;
    filled.push([s * 1000, bySecond.get(s) ?? absent]);
  }

  return filled;
}

/** Samples as sparkline points across the window the live charts show, with their gaps. */
export function sparkPoints<T extends { at: number }>(
  samples: T[],
  valueOf: (sample: T) => number | null,
  nowSeconds: number,
  gapSeconds: number
): { values: (number | null)[]; xs: number[] } {
  const { min, max } = liveStatsExtremes(nowSeconds * 1000);
  const values: (number | null)[] = [];
  const xs: number[] = [];
  let previous: number | null = null;

  for (const sample of samples) {
    const x = (sample.at * 1000 - min) / (max - min);
    if (x < 0) continue;
    if (previous !== null && sample.at - previous > gapSeconds) {
      values.push(null);
      xs.push(xs[xs.length - 1] ?? 0);
    }
    values.push(valueOf(sample));
    xs.push(x);
    previous = sample.at;
  }

  return { values, xs };
}

/** Top of a percentage axis. Process metrics idle near zero; only host values need a coarse scale. */
export function percentAxisMax(largest: number): number {
  return largest <= 5 ? Math.max(2, Math.ceil(largest * 1.3)) : Math.ceil(largest / 10) * 10;
}

/** Top of a bitrate scale in bits per second: 1, 2 or 5 times a power of ten, from 1 Mbps up. */
export function bitrateAxisMax(largest: number): number {
  const needed = Math.max(largest, 1e6);
  const power = 10 ** Math.floor(Math.log10(needed));
  return ([1, 2, 5].find((step) => step * power >= needed) ?? 10) * power;
}

/**
 * Format bits per second matching Plex's style (bps, Kbps, Mbps, Gbps)
 */
export function formatBitsPerSecond(bps: number): string {
  if (bps === 0) return '0 bps';
  const k = 1000;
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
  const i = Math.min(Math.floor(Math.log(bps) / Math.log(k)), units.length - 1);
  const value = bps / Math.pow(k, i);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}
