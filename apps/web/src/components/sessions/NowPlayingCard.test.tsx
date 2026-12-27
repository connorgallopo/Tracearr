import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ActiveSession } from '@tracearr/shared';
import { NowPlayingCard } from './NowPlayingCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const auth = vi.hoisted(() => ({ role: 'member' }));
const selection = vi.hoisted(() => ({ isMultiServer: false }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: auth }) }));
vi.mock('@/hooks/useServer', () => ({
  useServer: () => ({
    isMultiServer: selection.isMultiServer,
    servers: [{ id: 'server-2', canStopStreams: false }],
  }),
}));
vi.mock('@/hooks/useServerColorMap', () => ({ useServerColorMap: () => new Map() }));

// The dialog opens a mutation on mount, which would need a query client here
vi.mock('./TerminateSessionDialog', () => ({ TerminateSessionDialog: () => null }));

function renderCard(overrides: Partial<ActiveSession>, onClick?: () => void) {
  const session = {
    id: 'session-1',
    serverId: 'server-1',
    server: { id: 'server-1', name: 'Basement', type: 'plex' },
    user: { id: 'su-1', username: 'alice', thumbUrl: null, identityName: null },
    state: 'playing',
    mediaType: 'movie',
    mediaTitle: 'Heat',
    thumbPath: null,
    progressMs: 0,
    totalDurationMs: 7_200_000,
    isTranscode: false,
    transcodeInfo: null,
    canTerminate: false,
    playerName: null,
    product: null,
    device: null,
    platform: null,
    ...overrides,
  } as unknown as ActiveSession;

  render(
    <MemoryRouter>
      <NowPlayingCard session={session} onClick={onClick} />
    </MemoryRouter>
  );
  return screen.getByTestId('device-icon');
}

describe('NowPlayingCard device icon', () => {
  it('names the client on hover', () => {
    expect(renderCard({ playerName: "Emily's Fire TV" })).toHaveAttribute(
      'title',
      "Emily's Fire TV"
    );
  });

  it('builds a name from the app and hardware when the client sent none', () => {
    expect(renderCard({ product: 'Plex for Roku', device: '50S425' })).toHaveAttribute(
      'title',
      'Plex for Roku - 50S425'
    );
  });

  it('carries no hover text when the session reports no device at all', () => {
    expect(renderCard({})).not.toHaveAttribute('title');
  });

  it.each([
    ['an iPad', { platform: 'iOS', device: 'iPad Pro' }, 'lucide-tablet'],
    ['an Android TV', { platform: 'Android TV', device: 'BRAVIA 4K' }, 'lucide-tv'],
    ['an NVIDIA Shield', { platform: 'Android TV', device: 'SHIELD Android TV' }, 'lucide-tv'],
    ['an iPhone', { platform: 'iOS', device: 'iPhone 15' }, 'lucide-smartphone'],
    ['an Android phone', { platform: 'Android', device: 'Pixel 8' }, 'lucide-smartphone'],
    ['a browser', { platform: 'Chrome', device: 'Chrome' }, 'lucide-monitor'],
  ])('draws %s with the matching icon', (_name, session, icon) => {
    const svg = renderCard(session).querySelector('svg');
    expect(svg).toHaveClass(icon);
  });
});

describe('NowPlayingCard transcoder bar and buffering', () => {
  it('draws the transcoder segment ahead of the playhead', () => {
    renderCard({ progressMs: 720_000, transcodeInfo: { maxOffsetAvailable: 1800 } });
    expect(screen.getByTestId('progress-buffered')).toHaveStyle({ width: '25%' });
  });

  it('falls back to transcode percent when the server gives no offset (Jellyfin)', () => {
    renderCard({ progressMs: 720_000, transcodeInfo: { progress: 40 } });
    expect(screen.getByTestId('progress-buffered')).toHaveStyle({ width: '40%' });
  });

  it('draws nothing for direct play', () => {
    renderCard({ progressMs: 720_000, transcodeInfo: null });
    expect(screen.queryByTestId('progress-buffered')).toBeNull();
  });

  it('draws nothing when the transcoder is behind the playhead', () => {
    renderCard({ progressMs: 720_000, transcodeInfo: { maxOffsetAvailable: 300 } });
    expect(screen.queryByTestId('progress-buffered')).toBeNull();
  });

  it('shows when a playing stream ends on hovering its remaining time', async () => {
    renderCard({ state: 'playing', progressMs: 600_000 });
    await userEvent.hover(screen.getByText(/^-\d/));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('playback.endsAt');
  });

  it('labels a buffering session', () => {
    renderCard({ state: 'playing', buffering: true });
    expect(screen.getByText('playback.buffering')).toBeInTheDocument();
  });
});

describe('NowPlayingCard title links', () => {
  it('links the show name and the episode line to their media pages', () => {
    renderCard({
      mediaType: 'episode',
      mediaTitle: 'Pilot',
      grandparentTitle: 'Lost',
      seasonNumber: 1,
      episodeNumber: 2,
      mediaId: 'episode-1',
      showMediaId: 'show-1',
    });

    expect(screen.getByRole('link', { name: 'Lost' })).toHaveAttribute('href', '/media/show-1');
    expect(screen.getByRole('link', { name: /Pilot/ })).toHaveAttribute('href', '/media/episode-1');
  });

  it('follows the title link without opening the slide-out', () => {
    const onClick = vi.fn();
    renderCard({ mediaId: 'movie-1' }, onClick);

    fireEvent.click(screen.getByRole('link', { name: 'Heat' }));
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('alice'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('NowPlayingCard profile', () => {
  it('puts a non-main profile over the account avatar, by its initial when it has no photo', () => {
    renderCard({ nonMainProfile: { name: 'Robin', thumbUrl: null, removed: false } });

    const profile = screen.getByRole('img', { name: 'Robin' });
    expect(profile).toHaveAttribute('title', 'Robin');
    expect(profile).toHaveTextContent(/^R$/);
    expect(screen.getByTitle('alice')).toHaveTextContent(/^alice$/);
  });

  it('shows nothing of a main profile, which plays as the account', () => {
    renderCard({ profileId: 'p-morgan', profileName: 'Morgan' });

    expect(screen.queryByRole('img', { name: 'Morgan' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Morgan/)).not.toBeInTheDocument();
  });
});

describe('NowPlayingCard server name', () => {
  beforeEach(() => {
    selection.isMultiServer = true;
  });
  afterEach(() => {
    selection.isMultiServer = false;
  });

  it('prints a short name whole', () => {
    renderCard({});
    expect(screen.getByText('Basement')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Basement' })).not.toBeInTheDocument();
  });

  it('shortens a long one in the middle and opens it in full, not the slide-out', async () => {
    const name = 'Familie Oberhuber Heimserver Keller Synology DS1821+ Nr. 5';
    const onClick = vi.fn();
    renderCard({ server: { id: 'server-1', name, type: 'plex' } }, onClick);
    expect(screen.queryByText(name)).not.toBeInTheDocument();
    const label = screen.getByRole('button', { name });
    expect(label).toHaveTextContent(/ Nr\. 5$/);

    await userEvent.click(label);

    expect(screen.getByText(name)).toBeInTheDocument();
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('NowPlayingCard stop button', () => {
  beforeEach(() => {
    auth.role = 'owner';
  });
  afterEach(() => {
    auth.role = 'member';
  });

  it('holds the stop with the reason when the server key cannot stop streams', () => {
    renderCard({
      canTerminate: true,
      serverId: 'server-2',
      server: { id: 'server-2', name: 'Den', type: 'tofa' },
    });
    expect(
      screen.getByRole('button', { name: 'settings:servers.cannotStopStreams' })
    ).toBeDisabled();
    expect(screen.queryByTitle('pages:terminateStream.title')).not.toBeInTheDocument();
  });

  it('offers the stop for live TV on tofa', () => {
    renderCard({
      canTerminate: true,
      mediaType: 'live',
      serverId: 'server-3',
      server: { id: 'server-3', name: 'Attic', type: 'tofa' },
    });
    expect(screen.getByTitle('pages:terminateStream.title')).toBeEnabled();
  });

  it('offers the stop for live TV on Plex', () => {
    renderCard({ canTerminate: true, mediaType: 'live' });
    expect(screen.getByTitle('pages:terminateStream.title')).toBeEnabled();
  });
});
