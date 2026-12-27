import { afterEach, describe, it, expect, vi } from 'vitest';
import Highcharts from 'highcharts';
import { baseChartOptions, chartLang, rangeTimeAxis } from './chartUtils';

vi.mock('@tracearr/translations', () => ({
  getCurrentLanguage: () => 'en',
}));

describe('baseChartOptions', () => {
  it('builds the frame every chart shares', () => {
    expect(baseChartOptions({ type: 'pie', height: 200 })).toEqual({
      chart: {
        backgroundColor: 'transparent',
        style: { fontFamily: 'inherit' },
        reflow: true,
        type: 'pie',
        height: 200,
      },
      title: { text: undefined },
      credits: { enabled: false },
    });
  });
});

describe('chartLang', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('formats dates for the chosen region but keeps the browser number separators', () => {
    localStorage.setItem('tracearr_date_region', 'SE');
    const lang = chartLang();
    expect(lang.locale).toBe('en-SE-u-ca-gregory-nu-latn');

    const chart = Highcharts.chart(document.createElement('div'), { lang });
    expect(chart.numberFormatter(1234.5, 1)).toBe('1,234.5');
    chart.destroy();
  });
});

describe('rangeTimeAxis', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** The ticks Highcharts draws for points at these local times, as [local time, label]. */
  function ticks(timezone: string, times: string[]) {
    vi.stubEnv('TZ', timezone);
    const container = document.body.appendChild(document.createElement('div'));
    const chart = Highcharts.chart(container, {
      ...rangeTimeAxis(),
      lang: { locale: 'en-US' },
      chart: { width: 900 },
      series: [{ type: 'line', data: times.map((time) => [new Date(time).getTime(), 1]) }],
    });
    const axis = chart.xAxis[0]!;
    const drawn = (axis.tickPositions ?? []).map((tick) => {
      const at = new Date(tick);
      return [
        `${at.getMonth() + 1}/${at.getDate()} ${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`,
        axis.ticks[tick]?.label?.element.textContent,
      ];
    });
    chart.destroy();
    container.remove();
    return drawn;
  }

  const hoursOf = (day: string) =>
    Array.from({ length: 24 }, (_, hour) => `${day}T${String(hour).padStart(2, '0')}:00:00`);
  const daysFrom = (first: string, count: number) =>
    Array.from({ length: count }, (_, n) => {
      const day = new Date(Date.parse(first) + n * 86_400_000).toISOString().slice(0, 10);
      return `${day}T00:00:00`;
    });

  it.each([
    ['America/New_York', '2026-12-10'],
    ['Asia/Kolkata', '2026-12-10'],
    ['America/New_York', '2026-11-01'],
  ])('names the hours of one day in %s, %s', (timezone, day) => {
    const [, month, date] = day.split('-').map(Number);
    const at = (hour: number) => `${month}/${date} ${hour}:00`;
    expect(ticks(timezone, hoursOf(day))).toEqual([
      [at(0), `${month === 11 ? 'Nov' : 'Dec'} ${date}`],
      [at(3), '3 AM'],
      [at(6), '6 AM'],
      [at(9), '9 AM'],
      [at(12), '12 PM'],
      [at(15), '3 PM'],
      [at(18), '6 PM'],
      [at(21), '9 PM'],
    ]);
  });

  it('keeps its ticks on whole hours on a day the clocks skip one', () => {
    const times = hoursOf('2026-03-08').filter((time) => !time.includes('T02'));
    const drawn = ticks('America/New_York', times);
    expect(drawn[0]).toEqual(['3/8 0:00', 'Mar 8']);
    expect(drawn.slice(1)).toEqual(
      expect.arrayContaining([
        ['3/8 12:00', '12 PM'],
        ['3/8 21:00', '9 PM'],
      ])
    );
    expect(drawn.every(([time]) => time?.endsWith(':00'))).toBe(true);
  });

  it.each(['America/New_York', 'Asia/Kolkata', 'UTC'])(
    'puts the ticks of 30 days on their own midnights in %s',
    (timezone) => {
      expect(ticks(timezone, daysFrom('2026-11-20', 30))).toEqual([
        ...[20, 22, 24, 26, 28, 30].map((day) => [`11/${day} 0:00`, `Nov ${day}`]),
        ...[2, 4, 6, 8, 10, 12, 14, 16, 18].map((day) => [`12/${day} 0:00`, `Dec ${day}`]),
      ]);
    }
  );
});
