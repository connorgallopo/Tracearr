import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, MemoryRouter, RouterProvider, useLocation } from 'react-router';
import { initI18n } from '@tracearr/translations';
import type {
  DeviceChange,
  DeviceFormatPlays,
  FormatDevice,
  PlaybackDevice,
  TranscodingDevice,
} from '@tracearr/shared';
import { useServer } from '@/hooks/useServer';
import { api } from '@/lib/api';
import { makeServers } from '@/test/servers';
import { StatsDevices } from './Devices';

vi.mock('@/hooks/useServer', () => ({ useServer: vi.fn() }));

const HOUR = 3_600_000;

const ROKU_HEVC: DeviceFormatPlays = {
  platform: 'Roku',
  codec: 'HEVC',
  plays: 101,
  videoTranscoded: 78,
  audioOnly: 4,
};
const ROKU_H264 = { ...ROKU_HEVC, codec: 'H264', plays: 41, videoTranscoded: 12, audioOnly: 0 };
const TVOS_HEVC = { ...ROKU_HEVC, platform: 'tvOS', plays: 233, videoTranscoded: 9 };
const TVOS_H264 = { ...TVOS_HEVC, codec: 'H264', plays: 61, videoTranscoded: 0, audioOnly: 0 };
const ROWS = [TVOS_HEVC, ROKU_HEVC, TVOS_H264, ROKU_H264];

function device(name: string, product: string): PlaybackDevice {
  return {
    person: {
      userId: `user-${name}`,
      serverUserId: `account-${name}`,
      serverUserIds: [`account-${name}`],
      name,
      thumbUrl: null,
      serverId: null,
    },
    deviceKey: `${name}-${product}`,
    deviceId: `${name}-${product}`,
    deviceName: 'Living Room',
    product,
    lastTranscodedAt: '2026-12-20T20:00:00.000Z',
  };
}

const formatDevice = (name: string, plays: number, changes: DeviceChange[]): FormatDevice => ({
  ...device(name, 'Plex for Roku'),
  plays,
  videoTranscoded: changes.reduce((sum, change) => sum + change.plays, 0),
  changes,
});

const TRANSCODING: TranscodingDevice[] = [
  { ...device('Luca', 'Plex for Android (TV)'), transcodedMs: 29 * HOUR },
  { ...device('Kemi', 'Plex for Roku'), transcodedMs: 8 * HOUR },
];
const ROKU_HEVC_DEVICES = [
  formatDevice('Kemi', 60, [{ kind: 'resolution', from: '4K', to: '1080p', plays: 52 }]),
  formatDevice('Jonas', 41, [{ kind: 'bitrate', plays: 26 }]),
];

const formats = vi.spyOn(api.stats, 'deviceFormats');
const transcoding = vi.spyOn(api.stats, 'transcodingDevices');
const cellDevices = vi.spyOn(api.stats, 'formatDevices');
const hours = vi.spyOn(api.stats, 'playbackHours');

const never = () => new Promise<never>(() => undefined);

const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]');
const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

beforeEach(() => {
  vi.clearAllMocks();
  const servers = makeServers(3);
  vi.mocked(useServer).mockReturnValue({
    selectedServerIds: servers.map(({ id }) => id),
    selectedServers: servers,
    isMultiServer: true,
  } as unknown as ReturnType<typeof useServer>);
  formats.mockResolvedValue({ data: ROWS });
  transcoding.mockResolvedValue({ data: TRANSCODING });
  cellDevices.mockResolvedValue({ data: ROKU_HEVC_DEVICES });
  hours.mockResolvedValue({
    data: [
      {
        date: '2026-12-21 00:00:00',
        videoMs: 3 * HOUR,
        audioOnlyMs: 0,
        eitherMs: 0,
        otherMs: HOUR,
      },
    ],
    meta: {
      bucket: 'week',
      rangeStart: '2026-12-21T00:00:00.000Z',
      rangeEnd: '2026-12-28T00:00:00.000Z',
      partial: { first: false, last: false },
      inProgress: false,
    },
  });
});

const stubWidth = (wide: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: wide && query === '(min-width: 1024px)',
  }));

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

/** Picks a range as the range picker does, the rest of the URL kept. */
function WeekLink() {
  const params = new URLSearchParams(useLocation().search);
  params.set('period', 'week');
  return <Link to={`?${params}`}>7 days</Link>;
}

const LocationProbe = () => <output data-testid="search">{useLocation().search}</output>;
const pickInUrl = () => {
  const params = new URLSearchParams(screen.getByTestId('search').textContent ?? '');
  return [params.get('device'), params.get('format')];
};

function renderPage(pick = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/stats/devices?period=month${pick}`]}>
        <WeekLink />
        <StatsDevices />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return userEvent.setup();
}

const matrixCell = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) });
const title = (name: string) => screen.findByRole('heading', { name });

describe('StatsDevices', () => {
  it('shows a cell as the share of plays whose video was not transcoded', async () => {
    renderPage();

    const cell = await matrixCell('Roku, HEVC');
    expect(cell).toHaveTextContent('23%101');
    expect(cell).toHaveAccessibleName('Roku, HEVC: video direct play on 23% of 101 plays');
    expect(await matrixCell('tvOS, H.264')).toHaveTextContent('100%61');
    expect(screen.getByRole('row', { name: /^Roku 142 plays/ })).toBeInTheDocument();
  });

  it('asks once for all selected servers together', async () => {
    renderPage();
    await matrixCell('Roku, HEVC');

    for (const read of [formats, transcoding, hours]) {
      expect(read).toHaveBeenCalledExactlyOnceWith({ period: 'month' }, [
        'srv-1',
        'srv-2',
        'srv-3',
      ]);
    }
  });

  it('names the hours by the buckets the server answered with', async () => {
    renderPage();

    expect(await title('Hours played per week')).toBeInTheDocument();
  });

  it('explains the picked cell and lists its devices', async () => {
    const user = renderPage();
    expect(await title('Most video transcoded')).toBeInTheDocument();
    await user.click(await matrixCell('Roku, HEVC'));

    expect(await title('Roku, HEVC')).toBeInTheDocument();
    expect(screen.getByText('Video transcoded on 78 of 101 plays')).toBeInTheDocument();
    expect(await screen.findByText('Mostly 4K sent as 1080p')).toBeInTheDocument();
    expect(screen.getByText('Only the audio on 4 more')).toBeInTheDocument();
    const [kemi, jonas] = within(screen.getByRole('list', { name: 'Roku, HEVC' })).getAllByRole(
      'listitem'
    );
    for (const [row, texts] of [
      [kemi, ['Kemi', '4K sent as 1080p', '52 of 60']],
      [jonas, ['Jonas', 'Lower bitrate', '26 of 41']],
    ] as const) {
      for (const text of texts) expect(within(row!).getByText(text)).toBeInTheDocument();
    }
  });

  it('says nothing about the change when no kind covers half', async () => {
    cellDevices.mockResolvedValue({
      data: [
        formatDevice('Kemi', 60, [{ kind: 'resolution', from: '4K', to: '1080p', plays: 38 }]),
        formatDevice('Jonas', 41, [
          { kind: 'bitrate', plays: 37 },
          { kind: 'subtitles', plays: 3 },
        ]),
      ],
    });
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));

    expect(await screen.findByText('Jonas')).toBeInTheDocument();
    // Of Jonas's own device, not of the cell
    const mostly = screen.getAllByText(/^Mostly/);
    expect(mostly).toHaveLength(1);
    expect(mostly[0]?.closest('li')).toHaveTextContent('Jonas');
  });

  it('returns to all devices when the picked cell is pressed again or closed', async () => {
    const user = renderPage();
    const cell = await matrixCell('Roku, HEVC');

    await user.click(cell);
    await user.click(cell);
    expect(await title('Most video transcoded')).toBeInTheDocument();
    expect(screen.getByText('Luca')).toBeInTheDocument();

    await user.click(cell);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await title('Most video transcoded')).toBeInTheDocument();
    expect(cell).toHaveFocus();
  });

  it('clears the pick when the new range has no such cell', async () => {
    formats.mockImplementation(({ period }) =>
      Promise.resolve({ data: period === 'week' ? [TVOS_HEVC, { ...ROKU_HEVC, plays: 4 }] : ROWS })
    );
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));
    await user.click(screen.getByRole('link', { name: '7 days' }));

    expect(await title('Most video transcoded')).toBeInTheDocument();
    expect(await matrixCell('tvOS, HEVC')).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the pick when the new range has the cell', async () => {
    formats.mockImplementation(({ period }) =>
      Promise.resolve({
        data: period === 'week' ? [{ ...ROKU_HEVC, plays: 20, videoTranscoded: 10 }] : ROWS,
      })
    );
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));
    await user.click(screen.getByRole('link', { name: '7 days' }));

    expect(await screen.findByText('Video transcoded on 10 of 20 plays')).toBeInTheDocument();
  });

  it.each([
    ['an empty list', []],
    ['another kind of change', [formatDevice('Kemi', 400, [{ kind: 'bitrate', plays: 340 }])]],
  ])(
    'waits for the matrix when the cell answers a new range first, with %s',
    async (_, devices) => {
      let answer: (rows: { data: DeviceFormatPlays[] }) => void = () => undefined;
      formats.mockImplementation(({ period }) =>
        period === 'week'
          ? new Promise((resolve) => (answer = resolve))
          : Promise.resolve({ data: ROWS })
      );
      cellDevices.mockImplementation((_cell, { period }) =>
        Promise.resolve({ data: period === 'week' ? devices : ROKU_HEVC_DEVICES })
      );
      const user = renderPage();
      await user.click(await matrixCell('Roku, HEVC'));
      await user.click(screen.getByRole('link', { name: '7 days' }));
      await waitFor(() => expect(cellDevices).toHaveBeenCalledTimes(2));
      await cellDevices.mock.results[1]?.value;

      await waitFor(() => expect(skeletons().length).toBeGreaterThan(1));
      expect(screen.getByText('Video transcoded on 78 of 101 plays')).toBeInTheDocument();
      expect(screen.queryByText(/^Mostly|^No video|340 of 400/)).not.toBeInTheDocument();

      answer({ data: [{ ...ROKU_HEVC, plays: 410, videoTranscoded: 340 }] });
      expect(await screen.findByText('Video transcoded on 340 of 410 plays')).toBeInTheDocument();
      expect(screen.queryByText(/^No video/)).not.toBeInTheDocument();
      expect(skeletons()).toHaveLength(0);
    }
  );

  it('claims nothing about a picked cell while the server is out of reach', async () => {
    const user = renderPage();
    const cell = await matrixCell('Roku, HEVC');
    onlineManager.setOnline(false);
    await user.click(cell);

    expect(screen.getByText('Video transcoded on 78 of 101 plays')).toBeInTheDocument();
    expect(screen.queryByText(/^No video/)).not.toBeInTheDocument();
    expect(skeletons().length).toBeGreaterThan(1);
  });

  it('claims no empty range while the server is out of reach', async () => {
    onlineManager.setOnline(false);
    renderPage();

    expect(screen.queryByText(/^No /)).not.toBeInTheDocument();
    expect(skeletons().length).toBeGreaterThan(2);
  });

  it('does not call a new range empty because the last one was', async () => {
    const { meta } = await hours({ period: 'month' }, []);
    formats.mockResolvedValueOnce({ data: [] });
    transcoding.mockResolvedValueOnce({ data: [] });
    hours.mockResolvedValueOnce({ data: [], meta });
    const user = renderPage();
    expect(await screen.findByText('No play data available')).toBeInTheDocument();
    expect(await screen.findByText('No device data in this period')).toBeInTheDocument();
    expect(await screen.findByText('No video was transcoded in this period')).toBeInTheDocument();

    for (const read of [formats, transcoding, hours]) read.mockImplementation(never);
    await user.click(screen.getByRole('link', { name: '7 days' }));

    expect(screen.queryByText(/^No /)).not.toBeInTheDocument();
  });

  it('says that nothing was transcoded in a cell that played directly', async () => {
    const user = renderPage();
    await user.click(await matrixCell('tvOS, H.264'));

    expect(await title('tvOS, H.264')).toBeInTheDocument();
    expect(screen.getByText('No video was transcoded here')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(cellDevices).not.toHaveBeenCalled();
  });

  it('shows the count of a picked cell while its devices load, and a retry when they fail', async () => {
    let fail: (error: Error) => void = () => undefined;
    cellDevices.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));

    expect(screen.getByText('Video transcoded on 78 of 101 plays')).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();

    fail(new Error('boom'));
    expect(await screen.findByText('boom')).toBeInTheDocument();
    expect(screen.getByText('Video transcoded on 78 of 101 plays')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText('Kemi')).toBeInTheDocument();
    expect(screen.queryByText('boom')).not.toBeInTheDocument();
  });

  it.each([
    ['hours', hours, ['Roku', 'Luca']],
    ['matrix', formats, ['Hours played per week', 'Luca']],
    ['devices', transcoding, ['Hours played per week', 'Roku']],
  ] as const)('shows the other cards when the %s fail', async (_, read, others) => {
    read.mockRejectedValue(new Error('boom'));
    renderPage();

    expect(await screen.findByText('boom')).toBeInTheDocument();
    for (const text of others) expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Try Again' })).toHaveLength(1);
  });

  it.each([
    ['hours', hours, 'Hours played per week'],
    ['matrix', formats, 'Video direct play by device and format'],
  ] as const)('keeps focus in the card after a retry of the %s', async (_, read, name) => {
    read.mockRejectedValueOnce(new Error('boom'));
    const user = renderPage();
    await user.click(await screen.findByRole('button', { name: 'Try Again' }));

    expect(await title(name)).toHaveFocus();
  });

  it.each([
    ['moves to the picked cell where the cards are stacked', false, 1],
    ['stays where it is beside the matrix', true, 0],
  ])('%s', async (_, wide, scrolls) => {
    stubWidth(wide);
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));

    expect(scroll).toHaveBeenCalledTimes(scrolls);
    const heading = await title('Roku, HEVC');
    expect(document.activeElement === heading).toBe(!wide);
  });

  it('does not move the page when a failed matrix comes back with the picked cell', async () => {
    stubWidth(false);
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));
    expect(scroll).toHaveBeenCalledTimes(1);

    formats.mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByRole('link', { name: '7 days' }));
    await user.click(await screen.findByRole('button', { name: 'Try Again' }));
    await matrixCell('Roku, HEVC');

    expect(scroll).toHaveBeenCalledTimes(1);
    expect(await title('Roku, HEVC')).not.toHaveFocus();
  });

  it('says so in every card when the range has no plays', async () => {
    formats.mockResolvedValue({ data: [] });
    transcoding.mockResolvedValue({ data: [] });
    const { meta } = await hours({ period: 'month' }, []);
    hours.mockResolvedValue({ data: [], meta });
    renderPage();

    expect(await screen.findByText('No play data available')).toBeInTheDocument();
    expect(await screen.findByText('No device data in this period')).toBeInTheDocument();
    expect(await screen.findByText('No video was transcoded in this period')).toBeInTheDocument();
  });

  it('marks the picked cell as pressed and is reachable by keyboard', async () => {
    const user = renderPage();
    const cell = await matrixCell('Roku, HEVC');
    expect(cell).toHaveAttribute('aria-pressed', 'false');

    await user.tab();
    while (document.activeElement !== cell) await user.tab();
    await user.keyboard('{Enter}');

    expect(cell).toHaveAttribute('aria-pressed', 'true');
    expect(await matrixCell('Roku, H.264')).toHaveAttribute('aria-pressed', 'false');
    expect(await title('Roku, HEVC')).toBeInTheDocument();
  });

  it('shows no devices of the last cell while the next one loads', async () => {
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));
    expect(await screen.findByText('Kemi')).toBeInTheDocument();

    cellDevices.mockImplementation(never);
    await user.click(await matrixCell('tvOS, HEVC'));

    await waitFor(() => expect(cellDevices).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Video transcoded on 9 of 233 plays')).toBeInTheDocument();
    expect(screen.queryByText('Kemi')).not.toBeInTheDocument();
    expect(screen.queryByText(/^Mostly/)).not.toBeInTheDocument();
  });

  it('keeps the picked cell when the page is opened again with its URL, without moving focus', async () => {
    stubWidth(false);
    const user = renderPage();
    await user.click(await matrixCell('Roku, HEVC'));
    expect(pickInUrl()).toEqual(['Roku', 'HEVC']);
    const link = await screen.findByRole('link', { name: /^Kemi 4K sent as 1080p/ });
    expect(link).toHaveAttribute('href', expect.stringMatching(/^\/history\?.*formats=HEVC/));
    cleanup();
    scroll.mockClear();

    renderPage('&device=Roku&format=HEVC');

    expect(await screen.findByText('Kemi')).toBeInTheDocument();
    expect(await matrixCell('Roku, HEVC')).toHaveAttribute('aria-pressed', 'true');
    expect(document.body).toHaveFocus();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('opens a cell of several stored codecs by its name or by one of them', async () => {
    formats.mockResolvedValue({
      data: [
        { ...ROKU_HEVC, codec: 'WMV3', plays: 6, videoTranscoded: 6 },
        { ...ROKU_HEVC, codec: 'VC1', plays: 4, videoTranscoded: 0 },
      ],
    });
    renderPage('&device=Roku&format=WMV3');

    expect(await title('Roku, VC-1')).toBeInTheDocument();
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
    expect(await matrixCell('Roku, VC-1')).toHaveTextContent('40%10');
    expect(cellDevices.mock.calls[0]?.[0]).toMatchObject({ rawCodecs: ['VC1', 'WMV3'] });
    expect(await screen.findByRole('link', { name: /^Kemi 4K sent/ })).toHaveAttribute(
      'href',
      expect.stringMatching(/formats=VC1%2CWMV3/)
    );
  });

  it('drops device and format from the URL when the pick is cleared or its cell is gone', async () => {
    const user = renderPage();
    const cell = await matrixCell('Roku, HEVC');
    await user.click(cell);
    await user.click(cell);
    expect(pickInUrl()).toEqual([null, null]);

    await user.click(cell);
    expect(pickInUrl()).toEqual(['Roku', 'HEVC']);
    formats.mockResolvedValue({ data: [TVOS_HEVC] });
    await user.click(screen.getByRole('link', { name: '7 days' }));
    await waitFor(() => expect(pickInUrl()).toEqual([null, null]));
    expect(screen.getByTestId('search')).toHaveTextContent('?period=week');
  });

  it('replaces the entry when a cell is picked, so back leaves the page', async () => {
    const router = createMemoryRouter(
      [
        { path: '/', element: 'Dashboard' },
        { path: '/stats/devices', element: <StatsDevices /> },
      ],
      { initialEntries: ['/', '/stats/devices'] }
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    );
    await userEvent.click(await matrixCell('Roku, HEVC'));
    await act(() => router.navigate(-1));

    expect(screen.getByText('Dashboard')).toBeInTheDocument();
  });

  it('moves only the table when a cell under its first column gets keyboard focus', async () => {
    const user = renderPage();
    const cell = await matrixCell('Roku, HEVC');
    const table = cell.closest<HTMLElement>('[data-slot="table-container"]')!;
    const place = (element: Element, left: number, right: number) =>
      vi
        .spyOn(element, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(left, 0, right - left));
    place(table, 0, 300);
    place(cell.closest('tr')!.cells[0]!, 0, 120);
    place(cell, 40, 120);
    table.scrollLeft = 200;

    while (document.activeElement !== cell) await user.tab();

    expect(table.scrollLeft).toBe(120);
    expect(scroll).not.toHaveBeenCalled();
  });
});
