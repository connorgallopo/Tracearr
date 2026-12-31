import type { ComponentProps } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { initI18n } from '@tracearr/translations';
import type {
  DeviceChange,
  FormatDevice,
  PlaybackDevice,
  TranscodingDevice,
} from '@tracearr/shared';
import { devicePlaysHref } from '@/lib/deviceStats';
import { TranscodingDevices } from './TranscodingDevices';

const HOUR = 3_600_000;

function device(name: string, overrides: Partial<PlaybackDevice> = {}): PlaybackDevice {
  return {
    person: {
      userId: `user-${name}`,
      serverUserId: `${name}-plex`,
      serverUserIds: [`${name}-plex`, `${name}-emby`],
      name,
      thumbUrl: null,
      serverId: null,
    },
    deviceKey: `${name}-tv`,
    deviceId: `${name}-tv`,
    deviceName: 'Living Room',
    product: 'Plex for Roku',
    lastTranscodedAt: '2026-12-14T20:00:00.000Z',
    ...overrides,
  };
}

const watched = (
  name: string,
  transcodedMs: number,
  overrides?: Partial<PlaybackDevice>
): TranscodingDevice => ({ ...device(name, overrides), transcodedMs });

const inCell = (
  name: string,
  plays: number,
  changes: DeviceChange[],
  overrides?: Partial<PlaybackDevice>
): FormatDevice => ({
  ...device(name, overrides),
  plays,
  videoTranscoded: changes.reduce((sum, change) => sum + change.plays, 0),
  changes,
});

const ROKU_HEVC = { device: 'Roku', codec: 'HEVC', rawCodecs: ['HEVC'] };
const ROKU_PLAYS = { platform: 'Roku', codec: 'HEVC', plays: 101, audioOnly: 0 };
const cellOf = (videoTranscoded: number, audioOnly = 0) => ({
  cell: ROKU_HEVC,
  plays: { ...ROKU_PLAYS, videoTranscoded, audioOnly },
});

type Props = ComponentProps<typeof TranscodingDevices>;

const card = (props: Partial<Props>) => (
  <MemoryRouter initialEntries={['/stats/devices?period=week']}>
    <TranscodingDevices
      devices={undefined}
      cell={null}
      onClear={vi.fn()}
      isLoading={false}
      error={null}
      onRetry={vi.fn()}
      {...props}
    />
  </MemoryRouter>
);

const rows = () => screen.getAllByRole('listitem');
const barWidths = () =>
  rows().map(
    (row) => row.querySelector<HTMLElement>('[data-slot="share-fill"]')?.style.width ?? null
  );

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

describe('TranscodingDevices', () => {
  it('measures the bars by the longest time, and by the plays of each device in a cell', () => {
    const { rerender } = render(
      card({ devices: [watched('Luca', 20 * HOUR), watched('Mira', 5 * HOUR)] })
    );
    expect(barWidths()).toEqual(['100%', '25%']);

    const devices = [
      inCell('Luca', 10, [{ kind: 'bitrate', plays: 5 }]),
      inCell('Mira', 2, [{ kind: 'bitrate', plays: 2 }]),
    ];
    rerender(card({ cell: cellOf(7), devices }));
    expect(barWidths()).toEqual(['50%', '100%']);
  });

  it.each([
    [29.4 * HOUR, '29h'],
    [7.42 * HOUR, '7.4h'],
    [0.4 * HOUR, '24m'],
  ])('prints %d ms as %s', (transcodedMs, text) => {
    render(card({ devices: [watched('Luca', transcodedMs)] }));

    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it.each<[DeviceChange, string, string]>([
    [
      { kind: 'resolution', from: '1080p', to: '720p', plays: 4 },
      'Mostly 1080p sent as 720p',
      '1080p sent as 720p',
    ],
    [{ kind: 'bitrate', plays: 4 }, 'Mostly sent at a lower bitrate', 'Lower bitrate'],
    [{ kind: 'subtitles', plays: 4 }, 'Mostly with subtitles burned in', 'Subtitles burned in'],
    [
      { kind: 'sameQuality', plays: 4 },
      'Mostly changed to another format, same quality',
      'Other format, same quality',
    ],
  ])('names the change %o', (change, sentence, short) => {
    render(card({ cell: cellOf(4), devices: [inCell('Luca', 4, [change])] }));

    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(within(rows()[0]!).getByText(short)).toBeInTheDocument();
  });

  it('says a change is what mostly happened when it covers only part of the row', () => {
    const changes: DeviceChange[] = [
      { kind: 'resolution', from: '4K', to: '1080p', plays: 18 },
      { kind: 'subtitles', plays: 17 },
    ];
    render(card({ cell: cellOf(35), devices: [inCell('Luca', 43, changes)] }));

    const row = within(rows()[0]!);
    expect(row.getByText('Mostly 4K sent as 1080p')).toBeInTheDocument();
    expect(row.getByText('35 of 43')).toBeInTheDocument();
  });

  it('judges the main change by the devices it lists', () => {
    const devices = [
      inCell('Luca', 10, [{ kind: 'bitrate', plays: 6 }]),
      inCell('Mira', 10, [{ kind: 'unknown', plays: 8 }]),
    ];
    render(card({ cell: cellOf(9), devices }));

    expect(screen.queryByText(/^Mostly/)).not.toBeInTheDocument();
  });

  it('leaves the list out when a cell with transcodes lists no device', () => {
    render(card({ cell: cellOf(4), devices: [] }));

    expect(screen.queryByText(/^No video/)).not.toBeInTheDocument();
  });

  it('claims no change the server did not report', () => {
    render(
      card({ cell: cellOf(4), devices: [inCell('Luca', 4, [{ kind: 'unknown', plays: 4 }])] })
    );

    const row = within(rows()[0]!);
    expect(row.getAllByRole('link')[1]).toHaveAccessibleName(
      'Luca Video transcoded on 4 of 4 plays'
    );
    expect(row.getByText('4 of 4')).toBeInTheDocument();
    expect(screen.queryByText(/^Mostly/)).not.toBeInTheDocument();
  });

  it('tells two devices of one person with the same app apart', () => {
    const bedroom = { deviceKey: 'other', deviceName: 'Bedroom' };
    const { rerender } = render(
      card({ devices: [watched('Luca', HOUR), watched('Luca', HOUR, bedroom)] })
    );
    expect(rows()[0]).toHaveTextContent('Living Room');
    expect(rows()[1]).toHaveTextContent('Bedroom');

    rerender(
      card({ devices: [watched('Luca', HOUR), watched('Luca', HOUR, { deviceKey: 'other' })] })
    );
    expect(rows()[0]).toHaveTextContent('Last transcoded Dec 14, 2026');

    rerender(card({ devices: [watched('Luca', HOUR)] }));
    expect(rows()[0]).not.toHaveTextContent(/Living Room|Last transcoded/);
  });

  it('tells the apps of one person in a cell apart', () => {
    const changes: DeviceChange[] = [{ kind: 'bitrate', plays: 4 }];
    const web = (deviceKey: string, product: string) =>
      inCell('Luca', 4, changes, { deviceKey, product, deviceName: 'Chrome' });
    render(card({ cell: cellOf(8), devices: [web('a', 'Plex Web'), web('b', 'Jellyfin Web')] }));

    expect(rows()[0]).toHaveTextContent('Plex Web');
    expect(rows()[1]).toHaveTextContent('Jellyfin Web');
  });

  it('names a device without an app by its own name, once', () => {
    const unnamed = { deviceKey: 'other', product: null, deviceName: 'Bedroom' };
    render(
      card({
        devices: [
          watched('Luca', HOUR, { product: null }),
          watched('Luca', HOUR, unnamed),
          watched('Mira', HOUR, { product: null, deviceName: null }),
        ],
      })
    );

    expect(screen.getAllByText('Bedroom')).toHaveLength(1);
    expect(screen.getByText('Unknown Device')).toBeInTheDocument();
  });

  it.each([
    ['ten devices', null, 10],
    ['eight devices of a cell', cellOf(12), 8],
  ])('shows %s until asked for all', async (_, cell, shown) => {
    const devices = Array.from({ length: 12 }, (_, n) =>
      cell
        ? inCell(`Person ${n}`, 1, [{ kind: 'bitrate', plays: 1 }])
        : watched(`Person ${n}`, HOUR)
    ) as Props['devices'];
    render(card({ cell, devices }));
    expect(rows()).toHaveLength(shown);

    await userEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(rows()).toHaveLength(12);

    await userEvent.click(screen.getByRole('button', { name: 'Show Less' }));
    expect(rows()).toHaveLength(shown);
  });

  it('starts short again in another cell', async () => {
    const devices = Array.from({ length: 12 }, (_, n) =>
      inCell(`Person ${n}`, 1, [{ kind: 'bitrate', plays: 1 }])
    );
    const { rerender } = render(card({ cell: cellOf(12), devices }));
    await userEvent.click(screen.getByRole('button', { name: 'Show all 12' }));

    const other = cellOf(12);
    rerender(
      card({
        cell: { ...other, cell: { device: 'Roku', codec: 'H.264', rawCodecs: ['H264'] } },
        devices,
      })
    );

    expect(rows()).toHaveLength(8);
  });

  it('holds the place of the change and the devices of a cell while they load', () => {
    const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]');
    const { rerender } = render(card({ cell: cellOf(78), isLoading: true }));
    const summary = screen.getByText('Video transcoded on 78 of 101 plays');
    expect(summary.nextElementSibling).toHaveAttribute('data-slot', 'skeleton');
    expect(skeletons().length).toBeGreaterThan(1);

    rerender(card({ cell: cellOf(78), error: new Error('boom') }));
    expect(skeletons()).toHaveLength(0);
  });

  it('counts a cell where only the audio was transcoded', () => {
    render(card({ cell: cellOf(0, 4) }));

    expect(screen.getByText('Video transcoded on 0 of 101 plays')).toBeInTheDocument();
    expect(screen.getByText('Only the audio on 4 more')).toBeInTheDocument();
  });

  it('opens the person from the name and the plays from the rest of the row', () => {
    render(card({ devices: [watched('Luca', 29 * HOUR)] }));
    const [person, plays] = within(rows()[0]!).getAllByRole('link');

    expect(person).toHaveAttribute('href', '/users/Luca-plex');
    expect(plays).toHaveAccessibleName(/^Luca Plex for Roku ?29h$/);
    const href = devicePlaysHref(device('Luca'), null);
    expect(plays).toHaveAttribute('href', `${href}&period=week`);
  });

  it('opens the plays of the picked cell from a row in it', () => {
    render(
      card({ cell: cellOf(4), devices: [inCell('Luca', 4, [{ kind: 'bitrate', plays: 4 }])] })
    );

    const href = devicePlaysHref(device('Luca'), ROKU_HEVC);
    expect(within(rows()[0]!).getAllByRole('link')[1]).toHaveAttribute(
      'href',
      `${href}&period=week`
    );
  });

  it('counts a single play as one', () => {
    const plays = { ...ROKU_PLAYS, plays: 1, videoTranscoded: 1 };
    render(
      card({
        cell: { cell: ROKU_HEVC, plays },
        devices: [inCell('Luca', 1, [{ kind: 'bitrate', plays: 1 }])],
      })
    );

    expect(screen.getAllByText('Video transcoded on 1 of 1 play')).toHaveLength(2);
  });
});
