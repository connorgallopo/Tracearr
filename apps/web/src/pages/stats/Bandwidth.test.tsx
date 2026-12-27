import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { makeServers } from '@/test/servers';
import { StatsBandwidth } from './Bandwidth';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Highcharts touches CSS.supports at import time, which jsdom does not implement.
vi.mock('highcharts', () => ({ default: {} }));
vi.mock('highcharts-react-official', () => ({ HighchartsReact: () => null }));

vi.mock('@/hooks/queries', () => ({
  useBandwidthDaily: vi.fn(),
  useBandwidthSummary: vi.fn(),
  useBandwidthPeak: vi.fn(),
  usePeople: vi.fn(),
}));

vi.mock('@/hooks/useServer', () => ({
  useServer: vi.fn(),
}));

import {
  useBandwidthDaily,
  useBandwidthPeak,
  useBandwidthSummary,
  usePeople,
} from '@/hooks/queries';
import { useServer } from '@/hooks/useServer';

const mockUseBandwidthDaily = vi.mocked(useBandwidthDaily);
const mockUseBandwidthSummary = vi.mocked(useBandwidthSummary);
const mockUseBandwidthPeak = vi.mocked(useBandwidthPeak);
const mockUsePeople = vi.mocked(usePeople);
const mockUseServer = vi.mocked(useServer);

const loading = {
  data: undefined,
  isLoading: true,
  isError: false,
  error: null,
  refetch: vi.fn(),
};

describe('StatsBandwidth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseServer.mockReturnValue({
      selectedServerIds: ['server-1'],
      selectedServers: [{ id: 'server-1', name: 'Server One', color: '#ff0000' }],
      isMultiServer: false,
    } as unknown as ReturnType<typeof useServer>);
    mockUseBandwidthDaily.mockReturnValue(
      loading as unknown as ReturnType<typeof useBandwidthDaily>
    );
    mockUseBandwidthSummary.mockReturnValue(
      loading as unknown as ReturnType<typeof useBandwidthSummary>
    );
    mockUseBandwidthPeak.mockReturnValue(loading as unknown as ReturnType<typeof useBandwidthPeak>);
    mockUsePeople.mockReturnValue(loading as unknown as ReturnType<typeof usePeople>);
  });

  function renderAt(url = '/stats/bandwidth?period=week') {
    return render(
      <MemoryRouter initialEntries={[url]}>
        <StatsBandwidth />
      </MemoryRouter>
    );
  }

  it('puts the peak row between the stat cards and Daily Bandwidth Usage', () => {
    mockUseBandwidthSummary.mockReturnValue({
      ...loading,
      isLoading: false,
      data: {
        totalSessions: 4,
        totalBytes: 0,
        avgBitrateMbps: 0,
        peakBitrateMbps: 0,
        totalDurationMs: 0,
        uniqueUsers: 1,
      },
    } as unknown as ReturnType<typeof useBandwidthSummary>);
    renderAt();
    const cards = screen.getByText('statsBandwidth.totalWatchTime');
    const peak = screen.getByText('statsBandwidth.peakCombined');
    const hours = screen.getByText('statsBandwidth.hoursByBitrate');
    const daily = screen.getByText('statsBandwidth.dailyUsage');
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(cards, peak)).toBe(true);
    expect(follows(peak, hours)).toBe(true);
    expect(follows(hours, daily)).toBe(true);
  });

  it('asks for remote streams by default and for all streams after the switch', () => {
    renderAt();
    expect(mockUseBandwidthPeak).toHaveBeenLastCalledWith(
      expect.anything(),
      ['server-1'],
      'remote'
    );

    fireEvent.click(screen.getByRole('radio', { name: 'statsBandwidth.allStreams' }));

    expect(mockUseBandwidthPeak).toHaveBeenLastCalledWith(expect.anything(), ['server-1'], 'all');
  });

  it('opens the daily usage on data and switches to averages, which it says are a rate', () => {
    renderAt();
    expect(screen.getByRole('radio', { name: 'statsBandwidth.dataTransferred' })).toBeChecked();
    expect(screen.getByText('statsBandwidth.usageData')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'statsBandwidth.avgBitrate' }));

    expect(screen.getByText('statsBandwidth.usageAverage')).toBeInTheDocument();
    expect(screen.queryByText('statsBandwidth.usageData')).not.toBeInTheDocument();
  });

  it('changes the numbers under the daily chart with the switch', () => {
    const servers = makeServers(2);
    mockUseServer.mockReturnValue({
      selectedServerIds: servers.map((server) => server.id),
      selectedServers: servers,
      isMultiServer: true,
    } as unknown as ReturnType<typeof useServer>);
    const today = new Date();
    const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
      .map((part) => String(part).padStart(2, '0'))
      .join('-');
    mockUseBandwidthDaily.mockReturnValue({
      ...loading,
      isLoading: false,
      data: {
        data: servers.map(({ id }) => ({
          date,
          serverId: id,
          sessions: 2,
          totalBytes: 3 * 1024 ** 3,
          avgBitrate: 8000,
        })),
      },
    } as unknown as ReturnType<typeof useBandwidthDaily>);
    renderAt();
    const item = (list: string) =>
      within(screen.getByRole('list', { name: `pages:statsBandwidth.${list}` }))
        .getByText('Server 2')
        .closest('li');
    expect(item('dataTransferred')).toHaveTextContent('3 GB');

    fireEvent.click(screen.getByRole('radio', { name: 'statsBandwidth.avgBitrate' }));

    expect(item('avgBitrate')).toHaveTextContent('8.0 Mbps');
  });

  it('lists the peaks of up to three servers in the chart card, and of more in a card of their own', () => {
    const listIn = (count: number) => {
      const servers = makeServers(count);
      mockUseServer.mockReturnValue({
        selectedServerIds: servers.map((server) => server.id),
        selectedServers: servers,
        isMultiServer: true,
      } as unknown as ReturnType<typeof useServer>);
      const peaks = [{ date: '2026-10-12 00:00:00', peakKbps: 1000, peakAt: '', streams: 1 }];
      mockUseBandwidthPeak.mockReturnValue({
        ...loading,
        isLoading: false,
        data: {
          combined: peaks,
          byServer: servers.map(({ id }) => ({ serverId: id, points: peaks })),
          meta: { bucket: 'day', rangeStart: null, rangeEnd: '', partial: {}, inProgress: false },
          hoursByBitrate: { stepKbps: 0, bands: [], streamingSeconds: 0 },
        },
      } as unknown as ReturnType<typeof useBandwidthPeak>);
      const { unmount } = renderAt();
      const card = screen
        .getByRole('list', { name: 'statsBandwidth.serverPeak' })
        .closest<HTMLElement>('[data-slot=card]')!;
      const title = within(card).getByRole('heading').textContent;
      unmount();
      return title;
    };

    expect(listIn(3)).toBe('statsBandwidth.peakCombined');
    expect(listIn(4)).toBe('statsBandwidth.serverPeaks');
  });

  it('reads the streams counted from the URL', () => {
    renderAt('/stats/bandwidth?period=week&streams=all');
    expect(mockUseBandwidthPeak).toHaveBeenLastCalledWith(expect.anything(), ['server-1'], 'all');
  });

  it('asks for the top five people by data, without the request counts it never shows', () => {
    renderAt();

    expect(mockUsePeople).toHaveBeenCalledWith(expect.anything(), ['server-1'], {
      rank: 'data',
      pageSize: 5,
      includeRequests: false,
    });
    expect(screen.getByText('statsBandwidth.topPeopleTitle')).toBeInTheDocument();
    expect(screen.getByText('statsBandwidth.topPeopleCaption')).toBeInTheDocument();
  });

  it('explains the peak card in a hint instead of a description line', async () => {
    renderAt();

    expect(screen.queryByText('statsBandwidth.peakCombinedDesc')).not.toBeInTheDocument();
    const hint = screen.getByRole('button', { name: 'common:labels.moreInfo' });

    await userEvent.hover(hint);

    expect(await screen.findByRole('tooltip')).toHaveTextContent('statsBandwidth.peakCombinedDesc');
  });

  it('links to people ranked by data with the current range', () => {
    renderAt();

    expect(screen.getByRole('link', { name: /statsUsers.openPeople/ })).toHaveAttribute(
      'href',
      '/stats/people?rank=data&period=week'
    );
  });
});
