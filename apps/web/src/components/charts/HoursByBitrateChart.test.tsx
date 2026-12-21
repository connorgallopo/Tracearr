import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type Highcharts from 'highcharts';
import { initI18n } from '@tracearr/translations';
import type { HoursByBitrate } from '@tracearr/shared';
import { HoursByBitrateChart } from './HoursByBitrateChart';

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

const HOURS: HoursByBitrate = {
  stepKbps: 25_000,
  bands: [
    { fromKbps: 0, seconds: 5_400 },
    { fromKbps: 25_000, seconds: 1_800 },
  ],
  streamingSeconds: 7_200,
};

type ChartOptions = Omit<Highcharts.Options, 'series'> & {
  series?: Highcharts.SeriesOptionsType[];
};

function optionsFor(hoursByBitrate: HoursByBitrate): ChartOptions {
  render(<HoursByBitrateChart hoursByBitrate={hoursByBitrate} />);
  const options = renderedOptions[renderedOptions.length - 1];
  if (!options) throw new Error('the chart did not render');
  return options as ChartOptions;
}

function columnData(options: ChartOptions) {
  const series = options.series?.[0];
  return (series && 'data' in series ? series.data : []) as number[];
}

function tooltipFor(options: ChartOptions, index: number): string {
  const formatter = options.tooltip?.formatter as (this: unknown) => string;
  const categories = (options.xAxis as Highcharts.XAxisOptions).categories ?? [];
  return formatter.call({ index, category: categories[index], y: columnData(options)[index] });
}

describe('HoursByBitrateChart', () => {
  beforeEach(() => {
    renderedOptions.length = 0;
  });

  it('labels bands by their range in Mbps', () => {
    expect(optionsFor(HOURS).xAxis).toMatchObject({ categories: ['0 to 25', '25 to 50'] });
  });

  it('plots hours per band', () => {
    expect(columnData(optionsFor(HOURS))[0]).toBe(1.5);
  });

  it('gives the band, its hours and its share of streaming time in the tooltip', () => {
    const text = tooltipFor(optionsFor(HOURS), 0);
    expect(text).toContain('0 to 25 Mbps');
    expect(text).toContain('1h 30m');
    expect(text).toContain('75% of streaming time');
  });

  it('prints a zero share without NaN when nothing streamed', () => {
    const silent = { ...HOURS, bands: [{ fromKbps: 0, seconds: 0 }], streamingSeconds: 0 };
    const text = tooltipFor(optionsFor(silent), 0);
    expect(text).not.toContain('NaN');
    expect(text).toContain('0% of streaming time');
  });

  it('shows the empty state when nothing streamed', () => {
    render(
      <HoursByBitrateChart hoursByBitrate={{ stepKbps: 1_000, bands: [], streamingSeconds: 0 }} />
    );
    expect(screen.getByText(/no bandwidth data/i)).toBeInTheDocument();
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it('shows the empty state, as the peak chart does, when streams ran but none had a bitrate', () => {
    render(
      <HoursByBitrateChart
        hoursByBitrate={{ stepKbps: 1_000, bands: [], streamingSeconds: 3_600 }}
      />
    );
    expect(screen.getByText(/no bandwidth data/i)).toBeInTheDocument();
  });
});
