import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Server } from '@tracearr/shared';
import type { ServerLiveStatsSeries } from '@/hooks/queries/useServers';
import { liveSeries } from '@/test/liveStats';
import { makeServers } from '@/test/servers';
import { LiveServerTable } from './LiveServerTable';

const t = vi.hoisted(
  () => (key: string, options?: Record<string, unknown>) =>
    options ? `${key}:${JSON.stringify(options)}` : key
);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));

const health = vi.hoisted(() => ({
  unhealthyServers: [] as { serverId: string }[],
  serverConnectionStatuses: new Map(),
}));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => health }));

const charts = vi.hoisted(() => ({
  resources: vi.fn((_props: Record<string, unknown>) => <p>resource charts</p>),
  bandwidth: vi.fn((_props: Record<string, unknown>) => <p>bandwidth chart</p>),
}));
vi.mock('./ServerResourceCharts', () => ({ ServerResourceCharts: charts.resources }));
vi.mock('./BandwidthChart', () => ({ ServerBandwidthChart: charts.bandwidth }));

function table(servers: Server[], series: ServerLiveStatsSeries[]) {
  return (
    <LiveServerTable servers={servers} series={series} serverNowSeconds={1006} clockSkewMs={0} />
  );
}

const order = () => screen.getAllByRole('rowheader').map((cell) => cell.textContent);
const row = (name: string) => screen.getByRole('row', { name: new RegExp(`${name}\\b`) });

describe('LiveServerTable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives every server a row with its current value first and its average named', () => {
    const servers = makeServers(30);
    render(
      table(
        servers,
        servers.map((server) => liveSeries(server.id, [10, 20], { bandwidthMbps: 24 }))
      )
    );

    expect(order()).toEqual(servers.map((server) => server.name));
    const cpu = within(row('Server 1')).getAllByRole('cell')[0];
    expect(cpu).toHaveTextContent(/^20%.*dashboard\.resources\.average 15%$/);
    expect(within(row('Server 1')).getAllByRole('cell')[2]).toHaveTextContent(/^24 Mbps/);
  });

  it('prints the scale of each column, shared by its rows', () => {
    const servers = makeServers(4);
    render(
      table(
        servers,
        servers.map((s, i) => liveSeries(s.id, [i * 11], { bandwidthMbps: i * 12 }))
      )
    );

    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers[1]).toContain('CPU statsBandwidth.bandRange:{"from":"0","to":"40%"}');
    expect(headers[2]).toContain('RAM statsBandwidth.bandRange:{"from":"0","to":"10%"}');
    expect(headers[3]).toContain('statsBandwidth.bandRange:{"from":"0","to":"50 Mbps"}');
  });

  it('keeps the rows where they are while values change after a sort', async () => {
    const servers = makeServers(4);
    const at = (values: number[]) =>
      table(
        servers,
        servers.map((server, index) => liveSeries(server.id, [values[index] ?? 0]))
      );
    const { rerender } = render(at([5, 40, 10, 20]));
    await userEvent.click(screen.getByRole('button', { name: /^CPU/ }));
    const sorted = ['Server 2', 'Server 4', 'Server 3', 'Server 1'];
    expect(order()).toEqual(sorted);

    rerender(at([90, 1, 50, 2]));

    expect(row('Server 1')).toHaveTextContent('90%');
    expect(order()).toEqual(sorted);
  });

  it('marks an old value, and shows no value once there is none', () => {
    const servers = makeServers(4);
    render(
      table(servers, [
        liveSeries('srv-1', [10]),
        liveSeries('srv-2', [20], { state: 'stale' }),
        liveSeries('srv-3', [30], { state: 'noData' }),
        liveSeries('srv-4', [], { state: 'pending' }),
      ])
    );

    const marker = 'dashboard.resources.lastReading';
    expect(row('Server 1')).not.toHaveTextContent(marker);
    expect(row('Server 2')).toHaveTextContent(marker);
    expect(row('Server 2')).toHaveTextContent('20%');
    expect(row('Server 3')).toHaveTextContent('common:empty.noData');
    expect(row('Server 3')).not.toHaveTextContent('30%');
    expect(row('Server 4').querySelector('[data-slot=skeleton]')).toBeInTheDocument();
    expect(row('Server 4')).toHaveTextContent('common:states.loading');
  });

  it('says so when a server never reports a value', () => {
    const servers = makeServers(4);
    render(
      table(servers, [
        liveSeries('srv-1', [null, null]),
        ...servers.slice(1).map((s) => liveSeries(s.id, [5], { bandwidthMbps: 1 })),
      ])
    );

    const [cpu, ram, bandwidth] = within(row('Server 1')).getAllByRole('cell');
    expect(cpu).toHaveTextContent('dashboard.resources.notReported');
    expect(ram).toHaveTextContent('10%');
    expect(bandwidth).toHaveTextContent('dashboard.resources.notReported');
  });

  it('leaves the bandwidth column out when no server reports it', () => {
    const servers = makeServers(4);
    render(
      table(
        servers.map((server) => ({ ...server, type: 'jellyfin' as const })),
        servers.map((server) => liveSeries(server.id, [5]))
      )
    );

    expect(screen.getAllByRole('columnheader')).toHaveLength(3);
  });

  it("opens to that server's own charts, with the averages of the row", async () => {
    const servers = makeServers(4);
    render(
      table(
        servers,
        servers.map((server) => liveSeries(server.id, [10, 20], { bandwidthMbps: 24 }))
      )
    );

    await userEvent.click(screen.getByRole('button', { name: 'Server 3' }));

    expect(screen.getByText('resource charts')).toBeInTheDocument();
    expect(screen.getByText('bandwidth chart')).toBeInTheDocument();
    expect(charts.resources.mock.lastCall?.[0]).toMatchObject({
      processLabel: 'Plex',
      averages: { processCpu: 15, hostCpu: 30 },
    });
  });
});
