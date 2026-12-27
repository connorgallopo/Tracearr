import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { Sparkline } from './Sparkline';

function points(container: HTMLElement) {
  return (container.querySelector('polyline')?.getAttribute('points') ?? '')
    .split(' ')
    .filter(Boolean)
    .map((pair) => pair.split(',').map(Number));
}

describe('Sparkline', () => {
  it('draws one point per value, hidden from assistive tech', () => {
    const { container } = render(<Sparkline values={[1, 2, 3, 4, 5, 6, 7]} />);

    expect(points(container)).toHaveLength(7);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('normalizes to the largest value, which sits at the top padding', () => {
    const { container } = render(<Sparkline values={[2, 4, 8]} width={40} height={20} />);

    expect(points(container)).toEqual([
      [0, 14.25],
      [20, 10],
      [40, 1.5],
    ]);
  });

  it('fits a slow change to the height, and leaves next to none nearly flat', () => {
    const heights = (values: number[], forecast?: number) => {
      const { container, unmount } = render(
        <Sparkline
          values={values}
          fit
          forecast={forecast === undefined ? undefined : { value: forecast, steps: 1 }}
          height={20}
        />
      );
      const drawn = points(container).map(([, y]) => y ?? 0);
      unmount();
      return drawn;
    };
    expect(heights([100, 104, 108])).toEqual([18.5, 10, 1.5]);
    expect(heights([100, 104], 108)).toEqual([18.5, 10]);
    expect(heights([100, 100])).toEqual([10, 10]);
    expect(Math.max(...heights([1000, 1001])) - Math.min(...heights([1000, 1001]))).toBeLessThan(1);
  });

  it('carries on from the last value to a forecast, dashed and on the same scale', () => {
    const { container } = render(
      <Sparkline values={[2, 4]} forecast={{ value: 8, steps: 2 }} width={30} height={20} />
    );

    const lines = [...container.querySelectorAll('polyline')].map((line) =>
      line.getAttribute('points')
    );
    expect(lines).toEqual(['0,14.25 10,10', '10,10 30,1.5']);
    expect(container.querySelectorAll('[stroke-dasharray]')).toHaveLength(1);
  });

  it('draws nothing for an all-zero series', () => {
    const { container } = render(<Sparkline values={[0, 0, 0]} />);

    expect(container.querySelector('polyline')).toBeNull();
    expect(container.innerHTML).not.toContain('NaN');
  });

  it('places timed values where they were read, breaks the line at a gap and marks a lone value', () => {
    const { container } = render(
      <Sparkline
        values={[5, 10, null, 10]}
        xs={[0, 0.25, 0.5, 1]}
        max={20}
        width={40}
        height={20}
      />
    );

    const lines = [...container.querySelectorAll('polyline')].map((line) =>
      line.getAttribute('points')
    );
    expect(lines).toEqual(['0,14.25 10,10', '40,10 40,10']);
  });

  it('draws a flat line on a shared scale when a server is at zero', () => {
    const { container } = render(<Sparkline values={[0, 0]} max={20} height={20} width={10} />);

    expect(points(container)).toEqual([
      [0, 18.5],
      [10, 18.5],
    ]);
  });
});
