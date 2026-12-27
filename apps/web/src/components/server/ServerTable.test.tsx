import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Server } from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { ServerTable, type ServerQuery } from './ServerTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

const loaded = (data: number): ServerQuery<number> => ({ data, isError: false, refetch: vi.fn() });
const pending: ServerQuery<number> = { data: undefined, isError: false, refetch: vi.fn() };

function table(servers: Server[], queries: Map<string, ServerQuery<number>>, opens = true) {
  return (
    <ServerTable
      label="Sizes"
      servers={servers}
      queries={queries}
      columns={[
        {
          id: 'size',
          header: 'Size',
          width: 6,
          phoneWidth: 4,
          sortValue: (size) => size,
          cell: (size) => `${size} GB`,
        },
      ]}
      errorMessage="Could not load"
      renderDetail={opens ? (size, server) => <p>{`${server.name} detail ${size}`}</p> : undefined}
    />
  );
}

const order = () => screen.getAllByRole('rowheader').map((cell) => cell.textContent);

describe('ServerTable', () => {
  it('lists every server and names the table', () => {
    const servers = makeServers(30);
    render(table(servers, new Map(servers.map((s, i) => [s.id, loaded(i)]))));

    expect(screen.getByRole('table', { name: 'Sizes' })).toBeInTheDocument();
    expect(order()).toEqual(servers.map((server) => server.name));
  });

  it('gives the name a line of its own when the columns do not fit beside it', () => {
    const room = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get');
    const headRows = () => {
      const { unmount } = render(table(makeServers(1), new Map([['srv-1', loaded(1)]])));
      const rows = screen.getAllByRole('rowgroup')[0]?.querySelectorAll('tr').length;
      unmount();
      return rows;
    };
    // The name takes 12 rem and the column 6
    room.mockReturnValue(18 * 16);
    expect(headRows()).toBe(1);
    room.mockReturnValue(18 * 16 - 1);
    expect(headRows()).toBe(2);
    room.mockRestore();
  });

  it('sorts by a column with unloaded servers last, and says so', async () => {
    const servers = makeServers(4);
    const queries = new Map([
      ['srv-1', pending],
      ['srv-2', loaded(5)],
      ['srv-3', loaded(9)],
      ['srv-4', loaded(1)],
    ]);
    render(table(servers, queries));
    const button = screen.getByRole('button', { name: 'Size' });

    await userEvent.click(button);
    expect(order()).toEqual(['Server 3', 'Server 2', 'Server 4', 'Server 1']);
    expect(screen.getByRole('columnheader', { name: 'Size' })).toHaveAttribute(
      'aria-sort',
      'descending'
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'table.sortedDescending:{"column":"Size"}'
    );
    expect(button).toHaveFocus();

    await userEvent.click(button);
    expect(order()).toEqual(['Server 4', 'Server 2', 'Server 3', 'Server 1']);
    expect(screen.getByRole('status')).toHaveTextContent('table.sortedAscending:{"column":"Size"}');
  });

  it('opens a row in place and keeps it open while sorting and changing servers', async () => {
    const servers = makeServers(5);
    const queries = new Map(servers.map((s, i) => [s.id, loaded(i)]));
    const { rerender } = render(table(servers, queries));

    const opener = screen.getByRole('button', { name: 'Server 2' });
    expect(opener).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(opener);
    expect(screen.getByText('Server 2 detail 1')).toBeInTheDocument();
    expect(opener).toHaveAttribute('aria-expanded', 'true');
    expect(opener).toHaveFocus();

    await userEvent.click(screen.getByRole('button', { name: 'Size' }));
    rerender(table(servers.slice(0, 4), queries));
    expect(screen.getByText('Server 2 detail 1')).toBeInTheDocument();
  });

  it('keeps loading and failure to the row they belong to', async () => {
    const servers = makeServers(4);
    const refetch = vi.fn();
    const queries = new Map([
      ['srv-1', loaded(3)],
      ['srv-2', { data: undefined, isError: true, refetch }],
      ['srv-3', pending],
      ['srv-4', loaded(7)],
    ]);
    render(table(servers, queries));
    const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });

    expect(within(row('Server 1')).getByText('3 GB')).toBeInTheDocument();
    expect(row('Server 3')).toHaveAttribute('aria-busy', 'true');
    expect(within(row('Server 2')).getByText('Could not load')).toBeInTheDocument();
    await userEvent.click(
      within(row('Server 2')).getByRole('button', { name: 'actions.tryAgain' })
    );
    expect(refetch).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Server 2' })).toHaveFocus();
  });

  it('names a row without a button where there is nothing to open, and focuses the name on retry', async () => {
    const servers = makeServers(2);
    const failed = { data: undefined, isError: true, refetch: vi.fn() };
    render(
      table(
        servers,
        new Map([
          ['srv-1', loaded(3)],
          ['srv-2', failed],
        ]),
        false
      )
    );

    expect(order()).toEqual(['Server 1', 'Server 2']);
    expect(screen.queryByRole('button', { name: 'Server 1' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'actions.tryAgain' }));
    expect(document.activeElement).toHaveTextContent(/^Server 2$/);
  });

  it('holds the order chosen by a sort while the values change, until the next sort', async () => {
    const servers = makeServers(4);
    const values = (list: number[]) => new Map(servers.map((s, i) => [s.id, loaded(list[i] ?? 0)]));
    const live = (list: number[], shown = servers) => (
      <ServerTable
        holdOrder
        label="Load"
        servers={shown}
        queries={values(list)}
        columns={[
          {
            id: 'load',
            header: 'Load',
            headerNote: '0 to 20%',
            width: 6,
            phoneWidth: 4,
            sortValue: (load) => load,
            cell: (load) => `${load}%`,
          },
        ]}
        errorMessage="Could not load"
        renderDetail={() => null}
      />
    );
    const { rerender } = render(live([1, 9, 5], servers.slice(0, 3)));
    expect(screen.getByRole('columnheader', { name: 'Load 0 to 20%' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Load 0 to 20%' }));
    expect(order()).toEqual(['Server 2', 'Server 3', 'Server 1']);
    expect(screen.getByRole('status')).toHaveTextContent('{"column":"Load"}');

    rerender(live([50, 2, 7, 90]));
    expect(screen.getByRole('row', { name: /Server 1/ })).toHaveTextContent('50%');
    expect(order()).toEqual(['Server 2', 'Server 3', 'Server 1', 'Server 4']);

    await userEvent.click(screen.getByRole('button', { name: 'Load 0 to 20%' }));
    expect(order()).toEqual(['Server 2', 'Server 3', 'Server 1', 'Server 4']);
    await userEvent.click(screen.getByRole('button', { name: 'Load 0 to 20%' }));
    expect(order()).toEqual(['Server 4', 'Server 1', 'Server 3', 'Server 2']);
  });
});
