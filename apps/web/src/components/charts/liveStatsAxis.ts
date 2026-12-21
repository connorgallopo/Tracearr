// Shared x-axis for the live stats cards: absolute timestamps under a sliding
// viewport, since sources tick at different rates and phases.
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import type { HighchartsReact } from 'highcharts-react-official';
import type Highcharts from 'highcharts';
import { SERVER_STATS_CONFIG } from '@tracearr/shared';
import { formatDuration } from '@/lib/dateFormat';
import { AXIS_LABEL_STYLE, AXIS_LINE_COLOR } from './chartUtils';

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

export const LIVE_STATS_NARROW_LEGEND: Highcharts.LegendOptions = {
  align: 'center',
  layout: 'horizontal',
};

// Not a Highcharts `responsive` rule: while one is active, options resent on a
// poll lay the y-axis ticks out for the wrong plot height, and the scale flips
// until the next redraw
export function useIsNarrow(ref: RefObject<HTMLElement | null>, maxWidth = 400): boolean {
  const [narrow, setNarrow] = useState(false);

  // Layout effect: a card that starts narrow must never paint the wide chart
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const style = getComputedStyle(element);
    const contentWidth =
      element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    setNarrow(contentWidth <= maxWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width <= maxWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, maxWidth]);

  return narrow;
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
      .map((p) => `<span style="color:${p.color}">●</span> ${p.name}: <b>${formatValue(p.y)}</b>`)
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

// Absent bandwidth second means no bytes moved, not missing data
export function zeroFillSeconds(
  points: [number, number][],
  windowSeconds: number
): [number, number][] {
  if (points.length === 0) return points;

  const bySecond = new Map(points.map(([x, y]) => [Math.floor(x / 1000), y]));
  const seconds = [...bySecond.keys()];
  // Min/max, not first/last: descending input would draw nothing
  const newest = Math.max(...seconds);
  const oldest = Math.max(Math.min(...seconds), newest - windowSeconds);
  const filled: [number, number][] = [];

  for (let s = oldest; s <= newest; s++) {
    filled.push([s * 1000, bySecond.get(s) ?? 0]);
  }

  return filled;
}
