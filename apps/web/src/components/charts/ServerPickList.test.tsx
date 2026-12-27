import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeServers } from '@/test/servers';
import { lineDash, UNNAMED_LINE_COLOR } from './serverLines';
import { ServerPickList } from './ServerPickList';

const entries = (count: number) =>
  makeServers(count).map((server, index) => ({
    server,
    amount: index,
    value: `${index} GB`,
  }));
const total = { name: 'All servers', value: '9 GB' };

describe('ServerPickList', () => {
  it('lists every server with its number, the total first, then the largest', () => {
    render(<ServerPickList label="Data" total={total} entries={entries(30)} marker="dot" />);

    const rows = within(screen.getByRole('list', { name: 'Data' })).getAllByRole('listitem');
    expect(rows).toHaveLength(31);
    expect(rows[0]).toHaveTextContent('All servers9 GB');
    expect(rows[1]).toHaveTextContent('Server 3029 GB');
    expect(rows[30]).toHaveTextContent('Server 10 GB');
  });

  it('measures the bars against the largest server, and puts a server without a number last', () => {
    const { container } = render(
      <ServerPickList
        label="Data"
        total={total}
        entries={entries(3).map((entry, index) => ({ ...entry, amount: [50, null, 200][index]! }))}
        marker="dot"
        bars
      />
    );
    const bars = [...container.querySelectorAll<HTMLElement>('[data-slot=share-fill]')];
    expect(bars.map((bar) => bar.style.width)).toEqual(['100%', '25%', '0%']);
    expect(screen.getAllByRole('listitem')[3]).toHaveTextContent('Server 2');
  });

  it('colors the keys of up to three servers, and from four only the one in the chart', () => {
    const keys = (count: number, named?: number) => {
      const list = entries(count);
      const { container, unmount } = render(
        <ServerPickList
          label="Data"
          total={total}
          entries={list}
          marker="line"
          named={named === undefined ? undefined : list[named]?.server}
        />
      );
      const colors = [...container.querySelectorAll('path')].map((path) =>
        path.getAttribute('stroke')
      );
      unmount();
      return colors;
    };
    const own = '#9D60C4';
    expect(keys(3)).toEqual([own, own, own]);
    expect(new Set(keys(4))).toEqual(new Set([UNNAMED_LINE_COLOR]));
    // The largest is on top, so the first server is the last row
    expect(keys(4, 0)).toEqual([...Array(3).fill(UNNAMED_LINE_COLOR), own]);
  });

  it('names a server by pointer and by keyboard, and keeps it when chosen', async () => {
    const onPoint = vi.fn();
    const onPick = vi.fn();
    const list = (picked?: number) => (
      <ServerPickList
        label="Data"
        total={total}
        entries={entries(4)}
        marker="line"
        picked={picked === undefined ? undefined : entries(4)[picked]?.server}
        onPick={onPick}
        onPoint={onPoint}
      />
    );
    const { rerender } = render(list());
    const button = screen.getByRole('button', { name: /Server 2/ });

    await userEvent.hover(button);
    expect(onPoint).toHaveBeenLastCalledWith('srv-2');
    await userEvent.unhover(button);
    expect(onPoint).toHaveBeenLastCalledWith(null);

    act(() => button.focus());
    expect(button).toHaveFocus();
    expect(onPoint).toHaveBeenLastCalledWith('srv-2');
    await userEvent.keyboard('{Enter}');
    expect(onPick).toHaveBeenLastCalledWith('srv-2');

    rerender(list(1));
    expect(button).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(button);
    expect(onPick).toHaveBeenLastCalledWith(null);
  });

  it('draws the dash of each line for up to three servers, and plain keys from four', () => {
    const dashes = (count: number) => {
      const { container, unmount } = render(
        <ServerPickList label="Data" total={total} entries={entries(count)} marker="line" />
      );
      const drawn = [...container.querySelectorAll('path')].map((path) =>
        path.getAttribute('stroke-dasharray')
      );
      unmount();
      return drawn;
    };

    // Largest first, each with the dash of its place in the chart
    expect(dashes(3)).toEqual(['2 3', '7 3', null]);
    expect([0, 1, 2].map(lineDash)).toEqual(['Solid', 'ShortDash', 'ShortDot']);
    expect(dashes(4)).toEqual([null, null, null, null]);
  });
});
