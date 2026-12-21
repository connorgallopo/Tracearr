import { useState } from 'react';
import type Highcharts from 'highcharts';

/** Charts that share an x axis: hovering one shows the same x on the others, and legends agree. */
export interface ChartLink {
  register(chart: Highcharts.Chart): () => void;
  hover(source: Highcharts.Chart, x: number | null): void;
  toggle(source: Highcharts.Chart, seriesName: string, visible: boolean): void;
}

export function createChartLink(): ChartLink {
  const charts = new Set<Highcharts.Chart>();
  // A tooltip refreshed from outside leaves its points in the hover state; the chart's own
  // pointer never saw them, so it would not clear them.
  const shown = new Map<Highcharts.Chart, Highcharts.Point[]>();

  const clear = (chart: Highcharts.Chart) => {
    for (const point of shown.get(chart) ?? []) point.setState();
    shown.delete(chart);
  };

  return {
    register(chart) {
      charts.add(chart);
      return () => {
        charts.delete(chart);
        shown.delete(chart);
      };
    },
    hover(source, x) {
      for (const chart of charts) {
        if (chart === source) continue;
        clear(chart);
        const points =
          x === null
            ? []
            : chart.series.flatMap((series) =>
                series.visible ? series.points.filter((point) => point.x === x) : []
              );
        if (points.length === 0) {
          chart.tooltip.hide();
          continue;
        }
        chart.tooltip.refresh(points);
        shown.set(chart, points);
      }
    },
    toggle(source, seriesName, visible) {
      for (const chart of charts) {
        if (chart === source) continue;
        chart.series.find((series) => series.name === seriesName)?.setVisible(visible, true);
      }
    },
  };
}

export function useChartLink(): ChartLink {
  const [link] = useState(createChartLink);
  return link;
}
