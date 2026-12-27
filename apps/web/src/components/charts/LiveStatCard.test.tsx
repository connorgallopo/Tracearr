import { createRef, useEffect, type HTMLAttributes } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { HighchartsReact } from 'highcharts-react-official';
import { LIVE_CHART_HEIGHT, LiveStatCard } from './LiveStatCard';

const { chart } = vi.hoisted(() => ({ chart: { mounts: 0 } }));

vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ containerProps }: { containerProps?: HTMLAttributes<HTMLDivElement> }) => {
    useEffect(() => {
      chart.mounts += 1;
    }, []);
    return <div data-testid="chart-wrapper" {...containerProps} />;
  },
}));

const chartRef = createRef<HighchartsReact.RefObject>();
const containerRef = createRef<HTMLDivElement>();

function card(narrow = false, options = {}) {
  return (
    <LiveStatCard
      title="Bandwidth"
      label="Bandwidth"
      hasData
      emptyMessage="No data"
      chartRef={chartRef}
      containerRef={containerRef}
      narrow={narrow}
      options={options}
      averages={<span>Avg: 23 Mbps</span>}
    />
  );
}

const renderCard = () => render(card());

describe('LiveStatCard', () => {
  it('gives the chart wrapper no height of its own', () => {
    renderCard();

    const wrapper = screen.getByTestId('chart-wrapper');
    expect(wrapper.style.height).toBe('');
    expect(wrapper.style.width).toBe('100%');
  });

  it('holds the room of the chart before it is drawn', () => {
    renderCard();

    expect(screen.getByTestId('chart-wrapper').parentElement).toHaveStyle({
      minHeight: `${LIVE_CHART_HEIGHT}px`,
    });
  });

  it('keeps the averages row inside the card content', () => {
    const { container } = renderCard();

    const cardContent = container.querySelector('[data-slot=card-content]');
    expect(cardContent).toContainElement(screen.getByText('Avg: 23 Mbps'));
  });

  it('creates a fresh chart when the layout switches between wide and narrow', () => {
    chart.mounts = 0;
    const { rerender } = render(card(false));
    rerender(card(false, { series: [] }));
    expect(chart.mounts).toBe(1);

    rerender(card(true));
    expect(chart.mounts).toBe(2);
  });
});
