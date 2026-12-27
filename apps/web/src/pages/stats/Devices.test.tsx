import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import userEvent from '@testing-library/user-event';
import { makeServers } from '@/test/servers';
import { TooltipProvider } from '@/components/ui/tooltip';
import { StatsDevices } from './Devices';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

vi.mock('@/hooks/queries', () => ({
  useDeviceCompatibility: vi.fn(),
  useDeviceCompatibilityMatrix: vi.fn(),
  useDeviceHealth: vi.fn(),
  useTranscodeHotspots: vi.fn(),
}));

vi.mock('@/hooks/useServer', () => ({
  useServer: vi.fn(),
}));

import {
  useDeviceCompatibility,
  useDeviceCompatibilityMatrix,
  useDeviceHealth,
  useTranscodeHotspots,
} from '@/hooks/queries';
import { useServer } from '@/hooks/useServer';

const idle = {
  data: undefined,
  isLoading: true,
  isError: false,
  error: null,
  refetch: vi.fn(),
};

describe('StatsDevices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useServer).mockReturnValue({
      selectedServerIds: ['server-1'],
      selectedServers: [{ id: 'server-1', name: 'Server One', color: '#ff0000' }],
      isMultiServer: false,
    } as unknown as ReturnType<typeof useServer>);
    vi.mocked(useDeviceCompatibility).mockReturnValue(
      idle as unknown as ReturnType<typeof useDeviceCompatibility>
    );
    vi.mocked(useDeviceHealth).mockReturnValue(
      idle as unknown as ReturnType<typeof useDeviceHealth>
    );
    vi.mocked(useTranscodeHotspots).mockReturnValue(
      idle as unknown as ReturnType<typeof useTranscodeHotspots>
    );
    vi.mocked(useDeviceCompatibilityMatrix).mockReturnValue({
      byServer: new Map(),
      isLoading: true,
    } as unknown as ReturnType<typeof useDeviceCompatibilityMatrix>);
  });

  function selectServers(count: number) {
    const servers = makeServers(count);
    vi.mocked(useServer).mockReturnValue({
      selectedServerIds: servers.map((server) => server.id),
      selectedServers: servers,
      isMultiServer: count > 1,
    } as unknown as ReturnType<typeof useServer>);
    return servers;
  }

  const page = () => (
    <MemoryRouter>
      <TooltipProvider>
        <StatsDevices />
      </TooltipProvider>
    </MemoryRouter>
  );
  const renderDevices = () => render(page());

  it('links to people ranked by transcodes with the current range instead of a user table', () => {
    render(
      <MemoryRouter initialEntries={['/stats/devices?period=week']}>
        <TooltipProvider>
          <StatsDevices />
        </TooltipProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole('link', { name: /statsUsers.openPeople/ })).toHaveAttribute(
      'href',
      '/stats/people?rank=transcodes&period=week'
    );
    expect(screen.queryByText('devices.topTranscodingUsers')).not.toBeInTheDocument();
    expect(screen.queryByText('common:labels.user')).not.toBeInTheDocument();
  });

  describe('device health', () => {
    const health = (serverId: string, count: number) => {
      const devices = Array.from({ length: count }, (_, n) => ({
        serverId,
        device: `Device ${n + 1}`,
        sessions: 100 + n,
        directPlayCount: 50,
        transcodeCount: 50 - n,
        directPlayPct: 50,
      }));
      vi.mocked(useDeviceHealth).mockReturnValue({
        ...idle,
        isLoading: false,
        data: { data: devices },
      } as unknown as ReturnType<typeof useDeviceHealth>);
    };
    const names = () =>
      within(screen.getByRole('list', { name: 'devices.deviceHealth' }))
        .getAllByText(/^Device \d+$/)
        .map((name) => name.textContent);
    const upTo = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, n) => `Device ${first + n}`);

    it('prints the number it is sorted by', () => {
      health('server-1', 2);
      renderDevices();
      const [first, second] = screen
        .getAllByRole('listitem')
        .map((row) => within(row).getByText(/transcodedOf/).textContent);
      expect(first).toBe('devices.transcodedOf:{"count":50,"sessions":100}');
      expect(second).toBe('devices.transcodedOf:{"count":49,"sessions":101}');
    });

    it('shows eight devices of one server at a time, in the order the server sends', async () => {
      health('server-1', 20);
      renderDevices();
      expect(names()).toEqual(upTo(1, 8));

      await userEvent.click(screen.getByRole('button', { name: /actions\.next/ }));
      expect(names()).toEqual(upTo(9, 16));
    });

    it('starts at the first page again when other servers are selected', async () => {
      selectServers(3);
      health('srv-1', 25);
      const { rerender } = render(page());
      await userEvent.click(screen.getByRole('button', { name: /actions\.next/ }));
      expect(names()).toEqual(upTo(11, 20));

      selectServers(2);
      rerender(page());
      expect(names()).toEqual(upTo(1, 10));
    });

    it('has no pager when everything fits', () => {
      health('server-1', 8);
      renderDevices();
      expect(names()).toHaveLength(8);
      expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    });
  });

  it('says which sessions the matrix leaves out', () => {
    renderDevices();
    expect(
      screen.getByText(/devices\.compatibilityMatrixMinimum:\{"count":5\}/)
    ).toBeInTheDocument();
  });

  it.each([
    ['five hotspots of one server', 1, 5],
    ['every hotspot of several', 3, 10],
  ])('lists %s', (_, count, shown) => {
    selectServers(count);
    const rows = Array.from({ length: 10 }, (_, n) => ({
      serverId: 'srv-1',
      device: `Hotspot ${n + 1}`,
      videoCodec: 'hevc',
      audioCodec: 'eac3',
      sessions: 10,
      directCount: 0,
      transcodeCount: 10 - n,
      directPlayPct: 0,
      pctOfTotalTranscodes: 10,
    }));
    vi.mocked(useTranscodeHotspots).mockReturnValue({
      ...idle,
      isLoading: false,
      data: { data: rows, totalTranscodes: 100 },
    } as unknown as ReturnType<typeof useTranscodeHotspots>);
    renderDevices();

    expect(screen.getAllByText(/^Hotspot \d+$/)).toHaveLength(shown);
  });

  describe('compatibility matrix', () => {
    const matrix = {
      codecs: ['h264', 'hevc'],
      devices: [
        { device: 'Roku', codecs: { h264: { sessions: 90, directPct: 100 } } },
        {
          device: 'Chrome',
          codecs: {
            h264: { sessions: 10, directPct: 0 },
            hevc: { sessions: 5, directPct: 40 },
          },
        },
      ],
    };

    function select(count: number, failed: string[] = []) {
      const servers = selectServers(count);
      const refetch = vi.fn();
      vi.mocked(useDeviceCompatibilityMatrix).mockReturnValue({
        byServer: new Map(
          servers.map(({ id }) => [
            id,
            failed.includes(id)
              ? { data: undefined, isLoading: false, error: new Error('boom'), refetch }
              : { data: matrix, isLoading: false, error: null, refetch },
          ])
        ),
        isLoading: false,
      } as unknown as ReturnType<typeof useDeviceCompatibilityMatrix>);
      return refetch;
    }

    it('keeps a card per server for three', () => {
      select(3);
      renderDevices();

      expect(screen.getAllByRole('group', { name: /^Server \d$/ })).toHaveLength(3);
      expect(screen.getAllByText('Roku')).toHaveLength(3);
    });

    it('gives four or more a row each, rates weighted by sessions, opening to the devices', async () => {
      select(30);
      renderDevices();

      const table = screen.getByRole('table', { name: 'devices.compatibilityMatrix' });
      expect(within(table).getAllByRole('rowheader')).toHaveLength(30);
      const row = within(table).getByRole('row', { name: /Server 7\b/ });
      expect(
        within(row)
          .getAllByRole('cell')
          .map((cell) => cell.textContent)
      ).toEqual(['105', '90%100 common:labels.sessions', '40%5 common:labels.sessions']);
      expect(screen.queryByText('Roku')).not.toBeInTheDocument();

      await userEvent.click(within(table).getByRole('button', { name: 'Server 7' }));

      expect(screen.getByText('Roku')).toBeInTheDocument();
    });

    it('keeps the codecs of the table in an opened row, in the same order', async () => {
      select(4);
      // Most sessions overall are HEVC, while this server lists H.264 first and has no AV1
      const busy = {
        codecs: ['av1', 'h264', 'hevc'],
        devices: [
          {
            device: 'Shield',
            codecs: {
              hevc: { sessions: 5000, directPct: 90 },
              av1: { sessions: 30, directPct: 50 },
              h264: { sessions: 4, directPct: 50 },
            },
          },
        ],
      };
      const { byServer } = vi.mocked(useDeviceCompatibilityMatrix)([]);
      byServer.set('srv-4', { ...byServer.get('srv-4')!, data: busy });
      renderDevices();
      const heads = (table: HTMLElement) =>
        within(table)
          .getAllByRole('columnheader')
          .map((head) => head.textContent)
          .filter((head) => /^(H\.264|HEVC|AV1)$/.test(head ?? ''));
      const table = screen.getByRole('table', { name: 'devices.compatibilityMatrix' });
      const order = heads(table);
      expect(order).toEqual(['HEVC', 'H.264', 'AV1']);

      await userEvent.click(within(table).getByRole('button', { name: 'Server 1' }));

      expect(heads(within(table).getByRole('table'))).toEqual(order);
    });

    it('offers one retry when the request for all of them fails', () => {
      select(5, ['srv-1', 'srv-2', 'srv-3', 'srv-4', 'srv-5']);
      renderDevices();

      expect(screen.getByText('boom')).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /tryAgain/ })).toHaveLength(1);
    });

    it('keeps a failed server to its row, with a retry', async () => {
      const refetch = select(4, ['srv-2']);
      renderDevices();

      const row = screen.getByRole('row', { name: /Server 2/ });
      await userEvent.click(within(row).getByRole('button', { name: /tryAgain/ }));

      expect(refetch).toHaveBeenCalled();
      expect(screen.getByRole('row', { name: /Server 3/ })).toHaveTextContent('90%');
    });
  });
});
