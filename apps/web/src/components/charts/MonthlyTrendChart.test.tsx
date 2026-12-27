import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import Highcharts from 'highcharts';
import { MonthlyTrendChart } from './MonthlyTrendChart';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const language = vi.hoisted(() => ({ current: 'en' }));
vi.mock('@tracearr/translations', () => ({ getCurrentLanguage: () => language.current }));
const drawn = vi.hoisted(() => ({ options: undefined as Highcharts.Options | undefined }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    drawn.options = options;
    return <div data-testid="chart" />;
  },
}));

const points = (counts: number[]) =>
  counts.map((watchCount, i) => ({
    start: `2026-09-0${i + 1}`,
    watchCount,
    totalWatchHours: 0,
  }));

const WHOLE = { first: false, last: false };

describe('MonthlyTrendChart', () => {
  it('draws the line into a day that is not over lighter, and says so in its tooltip', () => {
    render(
      <MonthlyTrendChart
        trend={{
          bucket: 'day',
          points: points([5, 9, 2]),
          partial: { first: false, last: true },
          busiest: '2026-09-02',
          quietest: '2026-09-01',
        }}
      />
    );
    const [line] = (drawn.options?.series ?? []) as Highcharts.SeriesLineOptions[];
    expect(line?.zones).toEqual([
      { value: new Date(2026, 8, 2).getTime() },
      expect.objectContaining({ color: expect.stringContaining('45%') }),
    ]);
    // The day before is a whole one, so its dot stays in full color
    expect(line?.data).toEqual([
      { x: expect.any(Number), y: 5 },
      { x: expect.any(Number), y: 9, marker: { fillColor: line?.color } },
      { x: expect.any(Number), y: 2 },
    ]);
    const tooltip = drawn.options?.tooltip?.formatter as (this: unknown) => string;
    const at = (index: number) => tooltip.call({ index, x: new Date(2026, 8, 1 + index), y: 1 });
    expect(at(2)).toContain('common:labels.soFar');
    expect(at(1)).not.toContain('common:labels.soFar');
  });

  it('shows the empty state when every bucket is zero', () => {
    render(
      <MonthlyTrendChart
        trend={{
          bucket: 'day',
          points: points([0, 0, 0]),
          partial: WHOLE,
          busiest: null,
          quietest: null,
        }}
      />
    );
    expect(screen.getByText('common:empty.nothingPlayedInRange')).toBeInTheDocument();
    expect(screen.queryByTestId('chart')).not.toBeInTheDocument();
  });

  it('draws the chart when any bucket has plays', () => {
    render(
      <MonthlyTrendChart
        trend={{
          bucket: 'day',
          points: points([0, 2, 0]),
          partial: WHOLE,
          busiest: '2026-09-02',
          quietest: '2026-09-01',
        }}
      />
    );
    expect(screen.getByTestId('chart')).toBeInTheDocument();
  });

  describe('axis labels', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      language.current = 'en';
    });

    const axisLabels = (timezone: string, bucket: 'day' | 'month', starts: string[]) => {
      vi.stubEnv('TZ', timezone);
      render(
        <MonthlyTrendChart
          trend={{
            bucket,
            points: starts.map((start) => ({ start, watchCount: 1, totalWatchHours: 1 })),
            partial: WHOLE,
            busiest: null,
            quietest: null,
          }}
        />
      );
      const container = document.body.appendChild(document.createElement('div'));
      const options = drawn.options!;
      const chart = Highcharts.chart(container, {
        ...options,
        chart: { ...options.chart, width: 900 },
      });
      const axis = chart.xAxis[0]!;
      const labels = (axis.tickPositions ?? []).map(
        (tick) => axis.ticks[tick]?.label?.element.textContent
      );
      chart.destroy();
      container.remove();
      return labels;
    };

    it.each([
      ['America/New_York', ['Dec 11', 'Dec 12']],
      ['Asia/Kolkata', ['Dec 10', 'Dec 11']],
    ])('name the days of the points in %s', (zone, labels) => {
      expect(axisLabels(zone, 'day', ['2026-12-10', '2026-12-11', '2026-12-12'])).toEqual(labels);
    });

    it.each(['America/New_York', 'Asia/Kolkata'])('name the months of the points in %s', (zone) => {
      expect(axisLabels(zone, 'month', ['2026-09-01', '2026-10-01', '2026-11-01'])).toEqual([
        'Sep 2026',
        'Oct 2026',
        'Nov 2026',
      ]);
    });

    it('follow the chosen language', () => {
      language.current = 'de-DE';
      expect(axisLabels('America/New_York', 'day', ['2026-12-10', '2026-12-11'])).toEqual([
        '11. Dez.',
      ]);
    });
  });
});
