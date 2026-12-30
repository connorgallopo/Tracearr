/** Real i18n: the sentences are the point, and echoing keys would prove nothing. */
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { initI18n } from '@tracearr/translations';
import { ServerHealthBanner } from './ServerHealthBanner';

const mockUseSocket = vi.fn();
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => mockUseSocket() }));

const at = (local: string) => new Date(local).toISOString();
const jellyfin = { serverId: 's1', serverName: 'Jellyfin', since: at('2026-12-30T08:18:00') };
const tofa = { serverId: 's2', serverName: 'tofa', since: at('2026-12-30T08:20:00') };

function sentence(...unhealthyServers: object[]): string | null {
  mockUseSocket.mockReturnValue({
    unhealthyServers: unhealthyServers.map((server) => ({ since: null, playing: 0, ...server })),
  });
  const { container, unmount } = render(<ServerHealthBanner />);
  const text = container.textContent;
  unmount();
  return text;
}

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-30T12:00:00') });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ServerHealthBanner', () => {
  it('says since when one server is down and how many streams were playing', () => {
    expect(sentence({ ...jellyfin, playing: 3 })).toBe(
      'Jellyfin has been unreachable since 8:18 AM. 3 streams were playing.'
    );
    expect(sentence({ ...jellyfin, playing: 1 })).toBe(
      'Jellyfin has been unreachable since 8:18 AM. 1 stream was playing.'
    );
    expect(sentence(jellyfin)).toBe('Jellyfin has been unreachable since 8:18 AM.');
  });

  it('adds the date when the server went down on another day', () => {
    expect(sentence({ ...jellyfin, since: at('2026-12-29T20:18:00') })).toBe(
      'Jellyfin has been unreachable since Dec 29, 8:18 PM.'
    );
  });

  it('says that the token was rejected', () => {
    expect(sentence({ ...jellyfin, reason: 'unauthorized' })).toBe(
      "Jellyfin has rejected Tracearr's token since 8:18 AM."
    );
  });

  it('leaves the time out when the outage is not on record', () => {
    expect(sentence({ ...jellyfin, since: null })).toBe('Jellyfin is unreachable');
    expect(sentence({ ...jellyfin, since: null, reason: 'unauthorized' })).toBe(
      "Jellyfin rejected Tracearr's token"
    );
  });

  it('lists several servers by when they went down and adds up their streams', () => {
    expect(sentence({ ...tofa, playing: 1 }, { ...jellyfin, playing: 2 })).toBe(
      '2 servers unreachable: Jellyfin since 8:18 AM, tofa since 8:20 AM. 3 streams were playing.'
    );
    expect(sentence({ ...tofa, since: null }, { ...jellyfin, since: null })).toBe(
      '2 servers unreachable: tofa, Jellyfin'
    );
  });

  it('names no servers from four on, and says that the time is that of the first', () => {
    const servers = Array.from({ length: 4 }, (_, i) => ({
      ...tofa,
      serverId: `more-${i}`,
      playing: 1,
    }));
    expect(sentence(...servers.slice(1), jellyfin)).toBe(
      '4 servers are unreachable, the first since 8:18 AM. 3 streams were playing.'
    );
    // The one without a start may have gone first
    expect(sentence(...servers.slice(1), { ...jellyfin, since: null })).toBe(
      '4 servers are unreachable. 3 streams were playing.'
    );
    expect(sentence(...servers.map((server) => ({ ...server, since: null, playing: 0 })))).toBe(
      '4 servers are unreachable.'
    );
  });

  it('never counts a server that answers as unreachable', () => {
    expect(sentence(jellyfin, { ...tofa, reason: 'unauthorized' })).toBe(
      "Jellyfin has been unreachable since 8:18 AM.tofa has rejected Tracearr's token since 8:20 AM."
    );
  });
});
