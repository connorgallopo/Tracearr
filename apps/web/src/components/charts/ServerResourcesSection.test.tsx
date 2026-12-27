import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { liveAverages } from '@/hooks/queries/useServers';
import { liveSeries } from '@/test/liveStats';
import { makeServers } from '@/test/servers';
import { ServerResourcesSection } from './ServerResourcesSection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const drawn = vi.hoisted(() => ({
  resources: vi.fn((_props: Record<string, unknown>) => null),
  bandwidth: vi.fn((_props: Record<string, unknown>) => null),
  table: vi.fn((_props: { servers: { id: string }[] }) => null),
}));
vi.mock('./ServerResourceCharts', () => ({ ServerResourceCharts: drawn.resources }));
vi.mock('./BandwidthChart', () => ({ ServerBandwidthChart: drawn.bandwidth }));
vi.mock('./LiveServerTable', () => ({ LiveServerTable: drawn.table }));

const selection = vi.hoisted(() => ({ value: {} }));
vi.mock('@/hooks/useServer', () => ({ useServer: () => selection.value }));

const live = vi.hoisted(() => ({ value: {}, one: {} }));
vi.mock('@/hooks/queries/useServers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/queries/useServers')>()),
  useMultiServerLiveStats: () => live.value,
  useServerLiveStats: () => live.one,
}));

function select(count: number) {
  const servers = makeServers(count);
  selection.value = { selectedServers: servers, isMultiServer: count > 1 };
  const series = servers.map((server) => liveSeries(server.id, [5], { bandwidthMbps: 1 }));
  live.one = { ...series[0], ...liveAverages(series[0] ?? {}, 1006), clockSkewMs: 0 };
  live.value = {
    series,
    clockSkewMs: 0,
    serverNowSeconds: 1006,
    isLoading: false,
  };
}

describe('ServerResourcesSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the charts of one server, which draw the program and the machine side by side', () => {
    select(1);
    render(<ServerResourcesSection />);

    expect(drawn.resources.mock.lastCall?.[0]).toMatchObject({
      processLabel: 'Plex',
      averages: { processCpu: 5, hostCpu: 30 },
    });
    expect(drawn.bandwidth).toHaveBeenCalled();
    expect(screen.queryByText('dashboard.resources.programOnly')).not.toBeInTheDocument();
  });

  it.each([2, 3])('draws lines for %i servers', (count) => {
    select(count);
    render(<ServerResourcesSection />);

    expect(drawn.resources.mock.lastCall?.[0]['servers']).toHaveLength(count);
    expect(drawn.table).not.toHaveBeenCalled();
    expect(screen.getAllByText('dashboard.resources.programOnly')).toHaveLength(1);
  });

  it('gives four servers one table with all of them', () => {
    select(4);
    render(<ServerResourcesSection />);

    expect(drawn.table.mock.lastCall?.[0].servers).toHaveLength(4);
    expect(drawn.resources).not.toHaveBeenCalled();
    expect(screen.getAllByText('dashboard.resources.programOnly')).toHaveLength(1);
  });
});
