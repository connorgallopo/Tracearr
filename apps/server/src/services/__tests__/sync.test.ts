import { describe, expect, it, vi, beforeEach } from 'vitest';

const { mockLimit, mockReturning, mockGetUsers, mockGetLibraries, mockCreateClient } = vi.hoisted(
  () => ({
    mockLimit: vi.fn(),
    mockReturning: vi.fn(),
    mockGetUsers: vi.fn(),
    mockGetLibraries: vi.fn(),
    mockCreateClient: vi.fn(),
  })
);

vi.mock('../../db/client.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: mockLimit }) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: mockReturning }) }) }),
  },
  createRawPgClient: () => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(async () => {}) }),
}));
vi.mock('../mediaServer/index.js', () => ({
  createMediaServerClient: mockCreateClient,
  PlexClient: class {},
}));
vi.mock('../userService.js', () => ({
  loadServerAccounts: vi.fn(),
  recomputeIdentityAggregates: vi.fn(),
  syncUserFromMediaServer: vi.fn(),
}));
vi.mock('../serverIdentity.js', () => ({ ensureServerIdentifier: vi.fn() }));
vi.mock('../../lib/revoke.js', () => ({
  revokeSessionsForServerUsers: vi.fn(),
  revokeSessionsForUsers: vi.fn(),
}));
vi.mock('../../lib/scope.js', () => ({ clearScope: vi.fn() }));
vi.mock('../profiles.js', () => ({ syncAccountProfiles: vi.fn() }));

import { revokeSessionsForServerUsers } from '../../lib/revoke.js';
import { clearScope } from '../../lib/scope.js';
import { syncAccountProfiles } from '../profiles.js';
import { syncUserFromMediaServer } from '../userService.js';
import { syncServer } from '../sync.js';
import { fakeJellyfinClient, fakeSiloClient } from '../../test/mediaServerFakes.js';
import { HttpClientError, isHttpStatus } from '../../utils/http.js';

const SERVER = {
  id: 'srv-1',
  type: 'jellyfin',
  url: 'http://jf.local',
  token: 'tok',
  machineIdentifier: 'mid',
  historicalAt: null,
};

function synced(id: string, lostAccess: boolean) {
  return { serverUser: { id }, user: {}, created: false, lostAccess } as never;
}

describe('syncServer revocation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateClient.mockImplementation(() =>
      fakeJellyfinClient({ getUsers: mockGetUsers, getLibraries: mockGetLibraries })
    );
    mockLimit.mockResolvedValue([SERVER]);
    mockGetUsers.mockResolvedValue([{ id: 'ext-1' }, { id: 'ext-2' }]);
    mockGetLibraries.mockResolvedValue([]);
  });

  it('revokes an account the sync just saw disabled', async () => {
    vi.mocked(syncUserFromMediaServer)
      .mockResolvedValueOnce(synced('su-1', true))
      .mockResolvedValueOnce(synced('su-2', false));
    mockReturning.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(revokeSessionsForServerUsers).toHaveBeenCalledExactlyOnceWith(['su-1']);
  });

  it('revokes an account missing from the server response', async () => {
    vi.mocked(syncUserFromMediaServer).mockResolvedValue(synced('su-1', false));
    mockReturning.mockResolvedValueOnce([{ id: 'su-gone' }]).mockResolvedValueOnce([]);

    await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(revokeSessionsForServerUsers).toHaveBeenCalledExactlyOnceWith(['su-gone']);
  });

  it('does not revoke a restored account, and widens its owner scope', async () => {
    vi.mocked(syncUserFromMediaServer).mockResolvedValue(synced('su-1', false));
    mockReturning
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ userId: 'u-back' }, { userId: 'u-back' }]);

    await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(revokeSessionsForServerUsers).not.toHaveBeenCalled();
    expect(clearScope).toHaveBeenCalledExactlyOnceWith('u-back');
  });

  it('names every account the server listed, one it could not store included', async () => {
    vi.mocked(syncUserFromMediaServer)
      .mockRejectedValueOnce(new Error('duplicate key'))
      .mockResolvedValueOnce(synced('su-2', false));
    mockReturning.mockResolvedValue([]);

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(result).toMatchObject({ usersRead: true, listedUserIds: ['ext-1', 'ext-2'] });
    expect(result.errors).toHaveLength(1);
  });

  it('reports a failed user write as a sync error instead of rejecting', async () => {
    vi.mocked(syncUserFromMediaServer).mockResolvedValue(synced('su-1', false));
    mockReturning.mockRejectedValueOnce(new Error('connection terminated'));

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(result.errors).toEqual([expect.stringContaining('connection terminated')]);
  });
});

describe('syncServer library access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateClient.mockImplementation(() =>
      fakeJellyfinClient({ getUsers: mockGetUsers, getLibraries: mockGetLibraries })
    );
    mockLimit.mockResolvedValue([SERVER]);
    mockReturning.mockResolvedValue([]);
    vi.mocked(syncUserFromMediaServer).mockResolvedValue(synced('su-1', false));
  });

  it('names enabled folders by library id, matching Emby folders by Guid only', async () => {
    mockGetLibraries.mockResolvedValue([
      { id: '3', guid: 'cf6657dae4df49e59f5a67056f48200e', name: 'Movies', type: 'movies' },
      { id: '63851', guid: '0ebdcea572eb4ab6b517d127bb0d54b8', name: 'TV', type: 'tvshows' },
      { id: 'f137a2dd21bbc1b99aa5c0f6bf02a805', name: 'Films', type: 'movies' },
    ]);
    mockGetUsers.mockResolvedValue([
      { id: 'emby', sharedLibraries: ['cf6657dae4df49e59f5a67056f48200e', '63851'] },
      { id: 'jellyfin', sharedLibraries: ['f137a2dd21bbc1b99aa5c0f6bf02a805', 'deleted'] },
      { id: 'everything' },
    ]);

    await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(
      vi.mocked(syncUserFromMediaServer).mock.calls.map(([, user]) => user.sharedLibraries)
    ).toEqual([['3'], ['f137a2dd21bbc1b99aa5c0f6bf02a805'], undefined]);
  });

  it('still syncs users when the library list fails, mapping limits to no libraries', async () => {
    mockGetLibraries.mockRejectedValue(new Error('403'));
    mockGetUsers.mockResolvedValue([
      { id: 'limited', sharedLibraries: ['f137a2dd21bbc1b99aa5c0f6bf02a805'] },
      { id: 'everything' },
    ]);

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(result.errors).toEqual([]);
    expect(
      vi.mocked(syncUserFromMediaServer).mock.calls.map(([, user]) => user.sharedLibraries)
    ).toEqual([[], undefined]);
  });

  it.each([
    [401, true],
    [403, true],
    [500, false],
  ])('keeps the status of a Plex server answering %i to the user sync', async (status, refused) => {
    mockLimit.mockResolvedValue([{ ...SERVER, type: 'plex', url: 'http://plex.local:32400' }]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });
    vi.unstubAllGlobals();

    expect(result.usersRead).toBe(false);
    expect(result.usersError).toBeInstanceOf(HttpClientError);
    expect(isHttpStatus(result.usersError, 401, 403)).toBe(refused);
    expect(result.errors).toEqual([
      expect.stringMatching(
        new RegExp(`^Plex user sync failed: Plex server request failed: ${status}`)
      ),
    ]);
  });

  it('keeps the error that stopped the user list from being read', async () => {
    const refused = new Error('jellyfin request failed: 401 Unauthorized');
    mockGetUsers.mockRejectedValue(refused);
    mockGetLibraries.mockResolvedValue([]);

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(result).toMatchObject({
      usersRead: false,
      usersError: refused,
      errors: ['Jellyfin user sync failed: jellyfin request failed: 401 Unauthorized'],
    });
  });
});

describe('syncServer for Silo', () => {
  it("syncs a Silo server's accounts, then each account's profiles", async () => {
    vi.clearAllMocks();
    const client = fakeSiloClient();
    mockCreateClient.mockReturnValue(client);
    mockLimit.mockResolvedValue([{ ...SERVER, type: 'silo' }]);
    mockReturning.mockResolvedValue([]);
    vi.mocked(syncUserFromMediaServer).mockResolvedValue(synced('su-1', false));

    const result = await syncServer('srv-1', { syncUsers: true, syncLibraries: false });

    expect(result.errors).toEqual([]);
    expect(syncAccountProfiles).toHaveBeenCalledExactlyOnceWith('srv-1', client, ['1', '34']);
  });
});
