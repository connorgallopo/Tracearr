/** Real i18n: the sentences are the point, and echoing keys would prove nothing. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Server, ServerOutage } from '@tracearr/shared';
import { initI18n } from '@tracearr/translations';
import { setTimeFormat } from '@/lib/dateFormat';
import { ServerOutages } from './ServerOutages';

const servers = [
  { id: 'tofa', name: 'tofa' },
  { id: 'plex', name: 'Plex' },
  { id: 'emby', name: 'Emby' },
  { id: 'attic', name: 'Attic' },
  { id: 'cabin', name: 'Cabin' },
] as Server[];

let nextId = 0;
function outage(start: string, minutes: number, over: Partial<ServerOutage> = {}): ServerOutage {
  const startedAt = new Date(`2026-${start}`);
  return {
    id: `outage-${++nextId}`,
    serverId: 'tofa',
    startedAt: startedAt.toISOString(),
    endedAt: new Date(startedAt.getTime() + minutes * 60_000).toISOString(),
    endSeen: true,
    reason: 'unreachable',
    playing: 0,
    ...over,
  };
}

function renderOutages(
  outages: ServerOutage[],
  down?: React.ComponentProps<typeof ServerOutages>['down']
) {
  return render(<ServerOutages serverId="tofa" outages={outages} servers={servers} down={down} />);
}

const mondays = (minutes = 12) =>
  ['12-28', '12-21', '12-14', '12-07', '11-30'].map((day) => outage(`${day}T03:00:00`, minutes));
const show = () => screen.queryByRole('button', { name: 'Show last 30 days' });
const rows = () => screen.getAllByRole('listitem').map((row) => row.textContent);

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: new Date('2026-12-30T12:00:00') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ServerOutages', () => {
  it('looks for a repeat once per list of outages', () => {
    const outages = mondays();
    const { rerender } = renderOutages(outages);
    const dates = vi.spyOn(Date.prototype, 'setDate');

    rerender(<ServerOutages serverId="tofa" outages={outages} servers={servers} />);
    expect(dates).not.toHaveBeenCalled();

    rerender(<ServerOutages serverId="tofa" outages={[...outages]} servers={servers} />);
    expect(dates).toHaveBeenCalled();
    dates.mockRestore();
  });

  it('shows nothing for a server without outages, or with short ones alone', () => {
    const { container, rerender } = renderOutages([
      outage('12-29T08:00:00', 40, { serverId: 'plex' }),
    ]);
    expect(container).toBeEmptyDOMElement();
    rerender(
      <ServerOutages serverId="tofa" outages={mondays(1)} servers={servers} down={undefined} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('says since when the server is down, and offers the list only when it holds more', () => {
    const open = outage('12-30T08:18:00', 0, { endedAt: null, playing: 3 });
    const down = { since: open.startedAt, playing: 3 };
    const { unmount } = renderOutages([open], down);
    expect(screen.getByText('Unreachable since 8:18 AM. 3 streams were playing.')).toBeVisible();
    expect(show()).not.toBeInTheDocument();
    unmount();

    renderOutages([open, ...mondays()], down);
    fireEvent.click(show()!);
    expect(rows()[0]).toBe('Wed, Dec 30, 8:18 AM3h 42m so far');
  });

  it('keeps the list within reach when the start of the outage is not on record', () => {
    const { unmount } = renderOutages(mondays(), { since: null, playing: 0 });
    expect(screen.getByText('Unreachable')).toBeVisible();
    expect(show()).toBeVisible();
    unmount();

    const { container } = renderOutages([], { since: null, playing: 0 });
    expect(container).toBeEmptyDOMElement();
  });

  it('says since when the token is rejected', () => {
    const { container } = renderOutages([], {
      reason: 'unauthorized',
      since: new Date('2026-12-29T08:18:00').toISOString(),
      playing: 2,
    });
    expect(container).toHaveTextContent(/^Token rejected since Dec 29, 8:18 AM\.$/);
  });

  it('names a repeat by its weekday, or as every day, in the clock of the reader', () => {
    const { unmount } = renderOutages(mondays());
    expect(
      screen.getByText('Unreachable on Mondays around 3 AM, 5 times in the last 30 days')
    ).toBeVisible();
    unmount();

    setTimeFormat('24h');
    renderOutages(['12-29', '12-28', '12-27'].map((day) => outage(`${day}T03:28:00`, 12)));
    expect(
      screen.getByText('Unreachable every day around 03:30, 3 times in the last 30 days')
    ).toBeVisible();
  });

  it('falls back to the last outage, and says when its end was not seen', () => {
    const { unmount } = renderOutages([
      outage('12-10T01:03:00', 1255),
      outage('12-01T01:03:00', 9),
    ]);
    expect(screen.getByText('Last unreachable Thu, Dec 10, for 20h 55m')).toBeVisible();
    unmount();

    renderOutages([outage('12-10T01:03:00', 1255, { endSeen: false })]);
    expect(screen.getByText('Last unreachable Thu, Dec 10, for at most 20h 55m')).toBeVisible();
    fireEvent.click(show()!);
    expect(rows()).toEqual(['Thu, Dec 10, 1:03 AMAt most 20h 55m']);
  });

  it('opens and closes the list with who else was down, refused tokens and the short ones', () => {
    renderOutages([
      outage('12-28T09:00:00', 5, { reason: 'unauthorized' }),
      outage('12-27T09:00:00', 1),
      outage('12-10T01:03:00', 1255),
      outage('12-10T01:04:00', 1255, { serverId: 'plex' }),
      outage('12-09T09:00:00', 1),
    ]);
    expect(screen.getByText('Token last rejected Mon, Dec 28, for 5m')).toBeVisible();

    const button = show()!;
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveTextContent('Hide last 30 days');
    expect(rows()).toEqual([
      'Mon, Dec 28, 9:00 AMToken rejected5m',
      'Thu, Dec 10, 1:03 AMwith Plex20h 55m',
      '2 more under 2 minutes',
    ]);

    fireEvent.click(button);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('names up to three servers that went down with it, and counts them from four on', () => {
    const at = '12-10T01:03:00';
    const others = ['plex', 'emby', 'attic', 'cabin'].map((serverId) =>
      outage(at, 9, { serverId })
    );
    const { unmount } = renderOutages([outage(at, 9), ...others.slice(0, 3)]);
    fireEvent.click(show()!);
    expect(rows()).toEqual(['Thu, Dec 10, 1:03 AMwith Plex, Emby, and Attic9m']);
    unmount();

    renderOutages([outage(at, 9), ...others]);
    fireEvent.click(show()!);
    expect(rows()).toEqual(['Thu, Dec 10, 1:03 AMwith 4 other servers9m']);
  });

  it('holds every outage and can be scrolled by keyboard once it is long', () => {
    renderOutages(
      Array.from({ length: 45 }, (_, i) =>
        outage(`12-${String(29 - (i % 28)).padStart(2, '0')}T${i % 2 ? '10' : '18'}:00:00`, 7)
      )
    );
    fireEvent.click(show()!);
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(45);
    expect(list).toHaveAttribute('tabindex', '0');
  });
});
