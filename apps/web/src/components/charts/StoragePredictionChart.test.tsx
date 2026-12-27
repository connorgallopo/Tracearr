import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import Highcharts from 'highcharts';
import type { LibraryStorageResponse } from '@tracearr/shared';
import type { StoragePeriod } from './storageForecast';
import { StoragePredictionChart } from './StoragePredictionChart';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const language = vi.hoisted(() => ({ current: 'en' }));
vi.mock('@tracearr/translations', () => ({ getCurrentLanguage: () => language.current }));
const drawn = vi.hoisted(() => ({ options: undefined as Highcharts.Options | undefined }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    drawn.options = options;
    return null;
  },
}));

function storage(days: string[]): LibraryStorageResponse {
  const prediction = { predicted: '0', min: '0', max: '0' };
  return {
    current: { totalSizeBytes: '4096', totalItems: 1, lastUpdated: days[days.length - 1] ?? null },
    history: days.map((day) => ({ day, totalSizeBytes: '4096' })),
    growthRate: { bytesPerDay: '1', bytesPerWeek: '7', bytesPerMonth: '30', fitDays: 30 },
    predictions: {
      day30: prediction,
      day90: null,
      day365: null,
      confidence: 'high',
      minDataDays: 7,
      currentDataDays: 30,
    },
    libraries: [],
  };
}

function draw(timezone: string, days: string[], period: StoragePeriod) {
  vi.stubEnv('TZ', timezone);
  render(<StoragePredictionChart label="Storage" data={storage(days)} period={period} />);
  return drawn.options!;
}

function axisLabels(options: Highcharts.Options) {
  const container = document.body.appendChild(document.createElement('div'));
  // The line alone: jsdom has no arearange series
  const chart = Highcharts.chart(container, {
    ...options,
    chart: { ...options.chart, width: 900 },
    series: options.series?.slice(0, 1),
  });
  const axis = chart.xAxis[0]!;
  const labels = (axis.tickPositions ?? []).map(
    (tick) => axis.ticks[tick]?.label?.element.textContent
  );
  chart.destroy();
  container.remove();
  return labels;
}

/** The tooltip headings of every point, the predicted ones included. */
function headings(options: Highcharts.Options) {
  const xs = options.series!.flatMap((series) =>
    ((series as Highcharts.SeriesLineOptions).data ?? []).map((point) =>
      Array.isArray(point) ? (point[0] as number) : (point as { x: number }).x
    )
  );
  const formatter = options.tooltip!.formatter as unknown as (this: {
    x: number;
    points: [];
  }) => string;
  return [...new Set(xs)]
    .sort((a, b) => a - b)
    .map((x) => /<b>(.*?)<\/b>/.exec(formatter.call({ x, points: [] }))?.[1]);
}

describe('StoragePredictionChart dates', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    language.current = 'en';
  });

  it.each(['America/New_York', 'Asia/Kolkata', 'UTC'])(
    'names the measured and predicted days in %s, across a clock change',
    (timezone) => {
      const options = draw(timezone, ['2026-10-29', '2026-10-30', '2026-10-31'], 'week');

      expect(axisLabels({ ...options, tooltip: undefined })).toEqual([
        'Oct 29',
        'Oct 30',
        'Oct 31',
      ]);
      expect(headings(options)).toEqual([
        'Oct 29, 2026',
        'Oct 30, 2026',
        'Oct 31, 2026',
        'Nov 1, 2026',
        'Nov 2, 2026',
        'Nov 3, 2026',
        'Nov 4, 2026',
        'Nov 5, 2026',
        'Nov 6, 2026',
        'Nov 7, 2026',
      ]);
    }
  );

  it('names the months of a long range in the chosen language', () => {
    language.current = 'de-DE';
    const options = draw('America/New_York', ['2026-09-01', '2026-10-01', '2026-11-01'], 'all');
    expect(axisLabels(options)).toEqual(['Sept. 2026', 'Okt. 2026', 'Nov. 2026']);
  });
});
