import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { SessionWithDetails } from '@tracearr/shared';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SessionDetailSheet } from './SessionDetailSheet';

const auth = vi.hoisted(() => ({ user: { role: 'owner' } }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function renderSheet(overrides: Partial<SessionWithDetails>, onOpenChange = vi.fn()) {
  const session = {
    id: 'session-1',
    serverId: 'server-1',
    serverUserId: 'su-1',
    server: { id: 'server-1', name: 'Jelly', type: 'jellyfin' },
    user: { id: 'su-1', username: 'alice', thumbUrl: null, identityName: null },
    state: 'stopped',
    mediaType: 'movie',
    mediaTitle: 'Heat',
    startedAt: new Date('2024-01-01T20:00:00Z'),
    stoppedAt: new Date('2024-01-01T21:00:00Z'),
    durationMs: 3_600_000,
    progressMs: null,
    totalDurationMs: null,
    geoLat: null,
    geoLon: null,
    ...overrides,
  } as unknown as SessionWithDetails;

  return render(
    <MemoryRouter>
      <TooltipProvider>
        <SessionDetailSheet session={session} open onOpenChange={onOpenChange} />
      </TooltipProvider>
    </MemoryRouter>
  );
}

describe('SessionDetailSheet', () => {
  it('links the person to their user page for an owner, and shows them unlinked to a member', () => {
    const { unmount } = renderSheet({});
    expect(screen.getByRole('link', { name: /alice/ })).toHaveAttribute('href', '/users/su-1');
    unmount();

    auth.user.role = 'member';
    renderSheet({});
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /alice/ })).toBeNull();
    auth.user.role = 'owner';
  });

  it('shows no profile field for a main profile, which plays as the account', () => {
    renderSheet({ profileId: 'p-morgan', profileName: 'Morgan' });

    expect(screen.queryByText('labels.profile')).not.toBeInTheDocument();
    expect(screen.queryByText(/Morgan/)).not.toBeInTheDocument();
  });

  it('gives a non-main profile its own field', () => {
    renderSheet({ nonMainProfile: { name: 'Robin', thumbUrl: null, removed: false } });

    expect(screen.getByText('labels.profile').nextSibling).toHaveTextContent('Robin');
    expect(screen.getByRole('link', { name: /alice/ })).not.toHaveTextContent('Robin');
  });

  it('shows the app version in a row after the app, and no row without one', () => {
    const { unmount } = renderSheet({ product: 'Plex for Mac', playerVersion: '1.115.0' });
    const row = screen.getByText('labels.version').parentElement;
    expect(row).toHaveTextContent('labels.version1.115.0');
    expect(row?.previousSibling).toHaveTextContent('labels.productPlex for Mac');
    unmount();

    renderSheet({ product: 'Plex for Mac', playerVersion: null });
    expect(screen.queryByText('labels.version')).not.toBeInTheDocument();
  });

  it('shows no progress percentage for a play without a total', () => {
    renderSheet({ progressMs: 3_600_000, totalDurationMs: null });

    expect(screen.queryByText(/^\d+%$/)).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows no progress percentage for a play with a total but no position', () => {
    renderSheet({ progressMs: null, totalDurationMs: 5_400_000 });

    expect(screen.queryByText(/^\d+%$/)).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows 0% for a play whose position is a measured 0', () => {
    renderSheet({ progressMs: 0, totalDurationMs: 5_400_000 });

    expect(screen.getByText('0%')).toBeInTheDocument();
  });

  it('shows the progress percentage when the play has a total', () => {
    renderSheet({ progressMs: 2_700_000, totalDurationMs: 5_400_000 });

    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
  });

  it('lists the segments of a play behind their count', () => {
    const segment = (startedAt: string, minutes: number) => ({
      startedAt,
      stoppedAt: null,
      durationMs: minutes * 60_000,
      pausedDurationMs: 0,
    });
    renderSheet({
      segmentCount: 2,
      segments: [segment('2024-01-01T20:00:00Z', 1), segment('2024-01-02T20:00:00Z', 40)],
    });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'count.segment' }));

    expect(
      screen
        .getAllByRole('row')
        .slice(1)
        .map((row) => row.textContent)
    ).toEqual([expect.stringContaining('1m'), expect.stringContaining('40m')]);
  });

  it('labels the time spent as listen time for a track and watch time for a movie', () => {
    const { unmount } = renderSheet({ mediaType: 'track', mediaTitle: 'Teardrop' });
    expect(screen.getByText('common:labels.listenTime')).toBeInTheDocument();
    unmount();

    renderSheet({});
    expect(screen.getByText('common:labels.watchTime')).toBeInTheDocument();
  });

  it('links a movie title to its media page', () => {
    renderSheet({ mediaId: 'movie-1' });

    expect(screen.getByRole('link', { name: 'Heat' })).toHaveAttribute('href', '/media/movie-1');
  });

  it('links the show name to the show and the episode line to the episode', () => {
    renderSheet({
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

  it('leaves the titles as plain text when the ids are missing', () => {
    renderSheet({
      mediaType: 'episode',
      mediaTitle: 'Pilot',
      grandparentTitle: 'Lost',
      mediaId: null,
      showMediaId: null,
    });

    expect(screen.getByText('Lost').closest('a')).toBeNull();
    expect(screen.getByText(/Pilot/).closest('a')).toBeNull();
  });

  it('focuses the sheet on open rather than its first control, the IP address toggle', () => {
    renderSheet({ ipAddress: '73.25.14.11' });

    expect(screen.getByRole('dialog')).toHaveFocus();
    expect(screen.getByRole('button', { name: /labels.ipAddress/ })).not.toHaveFocus();
  });

  it('closes the sheet when a title link is followed', () => {
    const onOpenChange = vi.fn();
    renderSheet({ mediaId: 'movie-1' }, onOpenChange);

    fireEvent.click(screen.getByRole('link', { name: 'Heat' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('names tofa and labels a relayed play', () => {
    renderSheet({
      server: { id: 'server-1', name: 'Den', type: 'tofa' },
      geoCountry: 'Tofa Relay',
      sourceVideoCodec: 'hevc',
      transcodeInfo: { rebufferCount: 2, droppedFrames: 14 },
    });

    expect(screen.getByText('tofa')).toBeInTheDocument();
    expect(screen.getByText('Tofa Relay')).toBeInTheDocument();
    expect(screen.getByText('pages:history.stream.rebuffers')).toBeInTheDocument();
    expect(screen.getByText('14')).toBeInTheDocument();
  });
});
