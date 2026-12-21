import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import type Highcharts from 'highcharts';
import { PlaysChart } from './PlaysChart';

const { renderedOptions } = vi.hoisted(() => ({ renderedOptions: [] as Highcharts.Options[] }));

vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ options }: { options: Highcharts.Options }) => {
    renderedOptions.push(options);
    return null;
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const data = [
  { date: '2026-10-01', count: 3 },
  { date: '2026-10-02', count: 5 },
];

function lastSeries() {
  return renderedOptions[renderedOptions.length - 1]?.series ?? [];
}

describe('PlaysChart', () => {
  beforeEach(() => {
    renderedOptions.length = 0;
  });

  it('renders one area series when no comparisons are given', () => {
    render(<PlaysChart data={data} />);

    expect(lastSeries()).toEqual([expect.objectContaining({ type: 'area', name: 'labels.plays' })]);
  });

  it('adds each comparison as a line series after the main area series', () => {
    render(
      <PlaysChart
        data={data}
        comparisons={[
          { name: 'Prior', data, dashStyle: 'ShortDash', color: 'grey' },
          { name: 'Average', data },
        ]}
      />
    );

    const series = lastSeries();
    expect(series).toHaveLength(3);
    expect(series[0]).toMatchObject({ type: 'area' });
    expect(series[1]).toMatchObject({
      type: 'line',
      name: 'Prior',
      dashStyle: 'ShortDash',
      color: 'grey',
    });
    expect(series[2]).toMatchObject({ type: 'line', name: 'Average', dashStyle: 'Solid' });
    expect(renderedOptions[renderedOptions.length - 1]?.legend?.enabled).toBe(true);
  });

  it('shows the translated empty message without data', () => {
    const { getByText } = render(<PlaysChart data={[]} />);

    expect(getByText('empty.noPlayData')).toBeInTheDocument();
  });
});
