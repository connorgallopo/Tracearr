import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Highcharts from 'highcharts';
import type { BandwidthSummary, DailyBandwidthRow } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { DailyBandwidthChart } from './DailyBandwidthChart';

const t = vi.hoisted(() => (key: string) => key.replace('pages:', ''));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));

const { drawn } = vi.hoisted(() => ({ drawn: new Map<string, Highcharts.Options>() }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: (props: {
    options: Highcharts.Options;
    containerProps: { 'aria-label': string };
  }) => {
    const label = props.containerProps['aria-label'];
    drawn.set(label.startsWith('statsBandwidth.sessions') ? 'strip' : 'plot', props.options);
    return null;
  },
}));

const GB = 1024 ** 3;
const DAYS = ['2026-12-10', '2026-12-11', '2026-12-12'];
const RANGE = { start: new Date(2026, 11, 10), end: new Date(2026, 11, 13) };

/** Server n moves n GB a day at n Mbps in n sessions, and nothing on the 11th. */
function rows(count: number): DailyBandwidthRow[] {
  return DAYS.filter((_, day) => day !== 1).flatMap((date, day) =>
    makeServers(count).map((server, index) => ({
      date,
      serverId: server.id,
      sessions: index + 1,
      totalBytes: (index + 1) * GB * (day + 1),
      totalGb: 0,
      avgBitrate: (index + 1) * 1000,
      peakBitrate: 0,
      totalDurationMs: 0,
      avgBitrateMbps: index + 1,
      totalHours: 0,
    }))
  );
}

function chart(count: number, view: 'data' | 'average' = 'data', summary?: BandwidthSummary) {
  return (
    <DailyBandwidthChart
      data={rows(count)}
      range={RANGE}
      view={view}
      servers={makeServers(count)}
      summary={summary}
    />
  );
}

type Series = {
  id?: string;
  name?: string;
  type: string;
  stacking?: string;
  color?: string;
  data: unknown[];
};
const series = (which = 'plot') => (drawn.get(which)?.series ?? []) as unknown as Series[];
const values = (s: Series | undefined) =>
  (s?.data ?? []).map((p) => (Array.isArray(p) ? (p as number[])[1] : (p as { y: number }).y));

/** The tooltip of a day, with the pointer on the line of a server if one is given. */
function tooltip(day: number, serverId?: string) {
  const x = new Date(2026, 11, 10 + day).getTime();
  const formatter = drawn.get('plot')?.tooltip?.formatter as (this: unknown) => string;
  return formatter
    .call({ x, series: series().find((s) => s.id === serverId) && { options: { id: serverId } } })
    .replace(/<br\/>/g, '\n')
    .replace(/<[^>]+>/g, '');
}

/** Draws the options a chart was given and reads its time axis. */
function onAxis<T>(which: string, read: (axis: Highcharts.Axis, points: Highcharts.Point[]) => T) {
  const options = drawn.get(which) ?? {};
  const chart = Highcharts.chart(document.createElement('div'), {
    ...options,
    chart: { ...options.chart, width: 900 },
  });
  const result = chart.xAxis[0] && read(chart.xAxis[0], chart.series[0]?.points ?? []);
  chart.destroy();
  return result;
}

const list = () => within(screen.getByRole('list'));

describe('DailyBandwidthChart', () => {
  beforeEach(() => {
    drawn.clear();
  });
  afterEach(() => {
    localStorage.clear();
  });

  it('draws the data of one server as columns, with a place for the day without plays', () => {
    render(chart(1));

    expect(series()).toHaveLength(1);
    expect(series()[0]).toMatchObject({ type: 'column' });
    expect(values(series()[0])).toEqual([1, 0, 2]);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('keeps the average line of one server, broken on the day without plays', () => {
    render(chart(1, 'average'));

    expect(series()[0]).toMatchObject({ type: 'area' });
    expect(values(series()[0])).toEqual([1, null, 1]);
  });

  it('puts the sessions in a strip of their own', () => {
    render(chart(3));

    expect(values(series('strip')[0])).toEqual([6, 0, 6]);
    expect(drawn.get('plot')?.yAxis).not.toBeInstanceOf(Array);
  });

  it.each([
    ['7 days', new Date(2026, 11, 6), new Date(2026, 11, 13)],
    ['30 days', new Date(2026, 10, 13), new Date(2026, 11, 13)],
    ['a year', new Date(2025, 11, 13), new Date(2026, 11, 13)],
    ['one day', new Date(2026, 11, 12), new Date(2026, 11, 13)],
  ])('puts the sessions under their period in both views, over %s', (_, start, end) => {
    /** Where the chart draws each period, in pixels. */
    const places = (which: string) =>
      onAxis(which, (axis, points) => points.map((point) => Math.round(axis.toPixels(point.x))));
    const usage = (count: number, view: 'data' | 'average') => (
      <DailyBandwidthChart
        data={rows(count)}
        range={{ start, end }}
        view={view}
        servers={makeServers(count)}
      />
    );
    for (const count of [1, 3, 4]) {
      const { rerender, unmount } = render(usage(count, 'data'));
      const inData = places('plot');
      expect(new Set(inData).size).toBeGreaterThan(0);
      expect(places('strip')).toEqual(inData);

      rerender(usage(count, 'average'));
      expect(places('plot')).toEqual(inData);
      expect(places('strip')).toEqual(inData);
      unmount();
    }
  });

  it.each([
    ['one day', 12, undefined, ['Dec 12']],
    ['one day in Germany', 12, 'DE', ['12 Dec']],
    ['two days', 11, undefined, ['Dec 11', 'Dec 12']],
  ])('labels the columns of %s with their dates, not with times', (_, first, region, dates) => {
    if (region) localStorage.setItem('tracearr_date_region', region);
    const range = { start: new Date(2026, 11, first), end: new Date(2026, 11, 13) };
    for (const count of [1, 3]) {
      for (const view of ['data', 'average'] as const) {
        const { unmount } = render(
          <DailyBandwidthChart
            data={rows(count)}
            range={range}
            view={view}
            servers={makeServers(count)}
          />
        );
        const labels = onAxis('plot', (axis) =>
          (axis.tickPositions ?? []).map((tick) => axis.ticks[tick]?.label?.element.textContent)
        );
        expect(labels).toEqual(dates);
        unmount();
      }
    }
  });

  it('stacks the data of three servers and never their averages', () => {
    const { rerender } = render(chart(3));
    expect(series().map((s) => [s.name, s.stacking])).toEqual([
      ['Server 1', 'normal'],
      ['Server 2', 'normal'],
      ['Server 3', 'normal'],
    ]);

    rerender(chart(3, 'average'));
    expect(series().map((s) => [s.name, s.type, s.stacking])).toEqual([
      ['Server 1', 'line', undefined],
      ['Server 2', 'line', undefined],
      ['Server 3', 'line', undefined],
    ]);
  });

  it('names all three servers in the tooltip, in the unit of the view', () => {
    const { rerender } = render(chart(3));
    expect(tooltip(0)).toContain('Server 1: 1 GB');
    expect(tooltip(0)).toContain('Server 3: 3 GB');
    expect(tooltip(0)).toContain('common:serverSelector.all: 6 GB');
    expect(tooltip(1)).toContain('Server 2: 0 B');

    rerender(chart(3, 'average'));
    expect(tooltip(0)).toContain('Server 3: 3.0 Mbps');
    expect(tooltip(0)).toContain('common:serverSelector.all: 2.3 Mbps');
    expect(tooltip(0)).not.toContain('GB');
  });

  it('draws the total from 4 servers and the part of a picked one, also in the tooltip', async () => {
    render(chart(4));
    expect(values(series()[1])).toEqual([10, 0, 20]);
    expect(tooltip(0)).not.toContain('Server 3');

    await userEvent.click(screen.getByRole('button', { name: /Server 3/ }));

    expect(series()[0]).toMatchObject({ color: '#9D60C4' });
    expect(values(series()[0])).toEqual([3, 0, 6]);
    expect(values(series()[1])).toEqual([7, 0, 14]);
    expect(tooltip(2)).toContain('Server 3: 6 GB');
    expect(tooltip(2)).toContain('common:serverSelector.all: 20 GB');
  });

  it('keeps server lines gray from 4 until one is named', async () => {
    render(chart(4, 'average'));
    const colorOf = (name: string) => series().find((s) => s.name === name)?.color;
    expect(colorOf('Server 1')).toBe(colorOf('Server 4'));
    expect(colorOf('Server 1')).not.toBe('#9D60C4');

    await userEvent.click(screen.getByRole('button', { name: /Server 4/ }));

    expect(colorOf('Server 4')).toBe('#9D60C4');
    expect(colorOf('Server 1')).not.toBe('#9D60C4');
  });

  it('names only the server whose line is under the pointer when names repeat', () => {
    const servers = makeServers(5).map((server) => ({ ...server, name: 'Plex' }));
    render(<DailyBandwidthChart data={rows(5)} range={RANGE} view="average" servers={servers} />);

    expect(tooltip(0, 'srv-3').match(/Plex/g)).toHaveLength(1);
    expect(tooltip(0, 'srv-3')).toContain('Plex: 3.0 Mbps');
  });

  it('switches the list to a day clicked in the chart, and back', async () => {
    render(chart(4));
    expect(list().getByText('Server 1').closest('li')).toHaveTextContent('3 GB');

    const click = drawn.get('plot')?.chart?.events?.click as unknown as (e: unknown) => void;
    act(() => click({ xAxis: [{ value: new Date(2026, 11, 12, 3).getTime() }] }));

    expect(screen.getByRole('combobox')).toHaveTextContent(/Dec 12/);
    expect(list().getByText('Server 1').closest('li')).toHaveTextContent('2 GB');
    expect(list().getByText('common:serverSelector.all').closest('li')).toHaveTextContent('20 GB');

    act(() => click({ xAxis: [{ value: new Date(2026, 11, 12, 3).getTime() }] }));
    expect(screen.getByRole('combobox')).toHaveTextContent('statsBandwidth.wholeRange');
  });

  it('prints the numbers of the summary cards for the whole range', () => {
    const summary = {
      totalBytes: 512 * GB,
      avgBitrateMbps: 7.25,
      byServer: { 'srv-1': { totalBytes: 12 * GB, avgBitrateMbps: 3.33 } },
    } as unknown as BandwidthSummary;
    const { rerender } = render(chart(4, 'average', summary));
    const item = (name: string) => list().getByText(name).closest('li');
    expect(item('common:serverSelector.all')).toHaveTextContent(`${(7.25).toFixed(1)} Mbps`);
    expect(item('Server 1')).toHaveTextContent('3.3 Mbps');

    rerender(chart(4, 'data', summary));
    expect(item('common:serverSelector.all')).toHaveTextContent('512 GB');
    expect(item('Server 1')).toHaveTextContent('12 GB');
  });

  it('shows the empty state without any play', () => {
    render(<DailyBandwidthChart data={[]} range={RANGE} view="data" servers={makeServers(1)} />);
    expect(screen.getByText('statsBandwidth.noData')).toBeInTheDocument();
  });
});
