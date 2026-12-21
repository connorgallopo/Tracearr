import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Highcharts from 'highcharts';
import { createChartLink, type ChartLink } from './chartLink';

function fakeSeries(name: string, xs: number[]) {
  return {
    name,
    visible: true,
    setVisible: vi.fn(),
    points: xs.map((x) => ({ x, setState: vi.fn() })),
  };
}

function fakeChart() {
  const series: [FakeSeries, FakeSeries] = [
    fakeSeries('Shows', [1, 2]),
    fakeSeries('Music', [1, 2]),
  ];
  return { tooltip: { refresh: vi.fn(), hide: vi.fn() }, series };
}

type FakeSeries = ReturnType<typeof fakeSeries>;

type FakeChart = ReturnType<typeof fakeChart>;
const asChart = (chart: FakeChart) => chart as unknown as Highcharts.Chart;

describe('createChartLink', () => {
  let link: ChartLink;
  let a: FakeChart;
  let b: FakeChart;

  beforeEach(() => {
    link = createChartLink();
    a = fakeChart();
    b = fakeChart();
    b.series[1].visible = false;
    link.register(asChart(a));
    link.register(asChart(b));
  });

  it('shows the same bucket on the other chart', () => {
    link.hover(asChart(a), 2);

    expect(b.tooltip.refresh).toHaveBeenCalledWith([b.series[0].points[1]]);
    expect(a.tooltip.refresh).not.toHaveBeenCalled();
  });

  it('hides the other tooltip when the pointer leaves', () => {
    link.hover(asChart(a), 2);
    link.hover(asChart(a), null);

    expect(b.tooltip.hide).toHaveBeenCalled();
    expect(b.series[0].points[1]?.setState).toHaveBeenCalledWith();
  });

  it('mirrors a legend toggle by series name and ignores a chart that lacks the series', () => {
    link.toggle(asChart(a), 'Music', false);

    expect(b.series[1].setVisible).toHaveBeenCalledWith(false, true);
    expect(a.series[1].setVisible).not.toHaveBeenCalled();
    expect(() => link.toggle(asChart(a), 'Not there', false)).not.toThrow();
  });

  it('leaves a chart alone once it unregisters', () => {
    const c = fakeChart();
    link.register(asChart(c))();

    link.hover(asChart(a), 1);

    expect(c.tooltip.refresh).not.toHaveBeenCalled();
  });
});
