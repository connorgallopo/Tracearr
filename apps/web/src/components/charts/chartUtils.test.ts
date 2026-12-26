import { afterEach, describe, it, expect, vi } from 'vitest';
import Highcharts from 'highcharts';
import { baseChartOptions, buildPerServerSeries, chartLang, rangeTimeAxis } from './chartUtils';

vi.mock('@tracearr/translations', () => ({
  getCurrentLanguage: () => 'en',
}));

describe('buildPerServerSeries', () => {
  const servers = [
    { id: 'srv-a', name: 'Alpha', color: '#E5A00D' },
    { id: 'srv-b', name: 'Beta', color: '#6366F1' },
  ];

  const rows = [
    { serverId: 'srv-b', date: '2026-01-01', count: 5 },
    { serverId: 'srv-a', date: '2026-01-01', count: 10 },
    { serverId: 'srv-a', date: '2026-01-02', count: 20 },
    { serverId: 'srv-b', date: '2026-01-02', count: 8 },
  ];

  it('returns one series per server in the order servers are provided', () => {
    const series = buildPerServerSeries(rows, servers, (r) => [
      new Date(r.date + 'T00:00:00').getTime(),
      r.count,
    ]);
    expect(series).toHaveLength(2);
    expect(series[0]).toMatchObject({ name: 'Alpha', color: '#E5A00D' });
    expect(series[1]).toMatchObject({ name: 'Beta', color: '#6366F1' });
  });

  it('assigns each row to the correct server series', () => {
    const series = buildPerServerSeries(rows, servers, (r) => [
      new Date(r.date + 'T00:00:00').getTime(),
      r.count,
    ]);
    const alpha = series[0] as { data: [number, number][] };
    expect(alpha.data).toHaveLength(2);
    // rows are sorted by x ascending
    expect(alpha.data[0]?.[1]).toBe(10);
    expect(alpha.data[1]?.[1]).toBe(20);

    const beta = series[1] as { data: [number, number][] };
    expect(beta.data).toHaveLength(2);
    expect(beta.data[0]?.[1]).toBe(5);
    expect(beta.data[1]?.[1]).toBe(8);
  });

  it('defaults to type=area and stacks areas and columns but not lines', () => {
    const series = buildPerServerSeries(rows, servers, (r) => [0, r.count]);
    expect(series[0]).toMatchObject({ type: 'area', stacking: 'normal' });
    const columns = buildPerServerSeries(rows, servers, (r) => [0, r.count], { type: 'column' });
    expect(columns[0]).toMatchObject({ stacking: 'normal' });
    const lines = buildPerServerSeries(rows, servers, (r) => [0, r.count], { type: 'line' });
    expect(lines[0]).not.toHaveProperty('stacking');
  });

  it('respects type=column override', () => {
    const series = buildPerServerSeries(rows, servers, (r) => [0, r.count], { type: 'column' });
    expect(series[0]).toMatchObject({ type: 'column' });
  });

  it('produces an empty data array for a server with no matching rows', () => {
    const series = buildPerServerSeries(
      rows.filter((r) => r.serverId === 'srv-a'),
      servers,
      (r) => [new Date(r.date + 'T00:00:00').getTime(), r.count]
    );
    const beta = series[1] as { data: unknown[] };
    expect(beta.data).toHaveLength(0);
  });

  it('uses undefined color when server.color is null', () => {
    const colorless = [{ id: 'srv-c', name: 'Gamma', color: null }];
    const series = buildPerServerSeries([], colorless, (_r) => [0, 0]);
    expect(series[0]).toMatchObject({ color: undefined });
  });

  it('returns an empty array when no servers are provided', () => {
    const series = buildPerServerSeries(rows, [], (r) => [0, r.count]);
    expect(series).toHaveLength(0);
  });
});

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

describe('buildPerServerSeries with x positions', () => {
  it('aligns per-server data to the given x positions with nulls for missing rows', () => {
    const series = buildPerServerSeries(
      [
        { serverId: 'a', i: 0, v: 5 },
        { serverId: 'a', i: 2, v: 7 },
        { serverId: 'b', i: 1, v: 3 },
      ],
      [
        { id: 'a', name: 'A', color: null },
        { id: 'b', name: 'B', color: '#fff' },
      ],
      (r) => [r.i, r.v],
      { xs: [0, 1, 2], yAxis: 0 }
    );
    expect(series).toMatchObject([
      { name: 'A', yAxis: 0, data: [5, null, 7] },
      { name: 'B', color: '#fff', yAxis: 0, data: [null, 3, null] },
    ]);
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
