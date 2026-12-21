import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type Highcharts from 'highcharts';
import { initI18n } from '@tracearr/translations';
import type { ConcurrentStreamsPoint, SeriesMeta } from '@tracearr/shared';
import { ConcurrentChart } from './ConcurrentChart';

const { renderedOptions } = vi.hoisted(() => ({ renderedOptions: [] as Highcharts.Options[] }));

vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    renderedOptions.push(options);
    return null;
  },
}));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const HOURS = ['2026-10-12 13:00:00+00', '2026-10-12 14:00:00+00', '2026-10-12 15:00:00+00'];

const ROWS: ConcurrentStreamsPoint[] = HOURS.map((hour) => ({
  hour,
  total: 3,
  direct: 1,
  directStream: 1,
  transcode: 1,
  audioTranscode: 0,
}));

const meta: SeriesMeta = {
  bucket: 'hour',
  rangeStart: '2026-10-11T15:20:00.000Z',
  rangeEnd: '2026-10-12T15:20:00.000Z',
  partial: { first: false, last: false },
  inProgress: true,
};

type ChartOptions = Omit<Highcharts.Options, 'series'> & {
  series?: Highcharts.SeriesOptionsType[];
};

function zonesFor(last: boolean) {
  render(<ConcurrentChart data={ROWS} meta={{ ...meta, partial: { first: false, last } }} />);
  const options = renderedOptions[renderedOptions.length - 1] as ChartOptions | undefined;
  return options?.series?.map((series) => ('zones' in series ? series.zones : undefined));
}

describe('ConcurrentChart', () => {
  beforeEach(() => {
    renderedOptions.length = 0;
  });

  it('draws the segment into the bucket still in progress lighter on every stack', () => {
    const secondLast = Date.parse('2026-10-12T14:00:00Z');
    const zones = zonesFor(true);
    expect(zones).toHaveLength(4);
    for (const seriesZones of zones ?? []) {
      expect(seriesZones).toEqual([
        { value: secondLast },
        expect.objectContaining({ color: expect.stringContaining('45%') }),
      ]);
    }
  });

  it('draws no zones when the last bucket is whole', () => {
    expect(zonesFor(false)).toEqual([[], [], [], []]);
  });

  it('shows the empty state when no stream ran in the range', () => {
    const idle = ROWS.map((row) => ({
      ...row,
      total: 0,
      direct: 0,
      directStream: 0,
      transcode: 0,
    }));
    render(<ConcurrentChart data={idle} meta={meta} />);
    expect(screen.getByText(/no concurrent stream data/i)).toBeInTheDocument();
  });
});
