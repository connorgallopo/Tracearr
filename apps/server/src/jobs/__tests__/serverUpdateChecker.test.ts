import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as ServerVersionsModule from '../../utils/serverVersions.js';

const {
  mockGetSettings,
  mockServerRows,
  mockUpdate,
  mockGetSoftwareVersion,
  mockCreateClient,
  mockGetUpdateVersion,
  mockRecordVersion,
} = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockServerRows: vi.fn(),
  mockUpdate: vi.fn(),
  mockGetSoftwareVersion: vi.fn(),
  mockCreateClient: vi.fn(),
  mockGetUpdateVersion: vi.fn(),
  mockRecordVersion: vi.fn(),
}));

vi.mock('../../services/settings.js', () => ({ getSettings: mockGetSettings }));
vi.mock('../../services/liveServers.js', () => ({
  liveServers: mockServerRows,
  liveServerCondition: undefined,
}));
vi.mock('../../services/serverVersionHistory.js', () => ({
  recordServerVersion: mockRecordVersion,
}));
vi.mock('../../db/client.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => mockServerRows() }) }),
    update: () => ({
      set: (patch: unknown) => {
        mockUpdate(patch);
        return { where: () => Promise.resolve() };
      },
    }),
  },
}));
vi.mock('../../services/mediaServer/index.js', () => ({
  createMediaServerClient: mockCreateClient,
  TofaClient: vi.fn(function () {
    return { getUpdateVersion: mockGetUpdateVersion };
  }),
}));

vi.mock('../../utils/serverVersions.js', async (importActual) => {
  const actual = await importActual<typeof ServerVersionsModule>();
  return { ...actual, latestVersionFor: vi.fn() };
});

const mockDispatchServerUpdate = vi.fn().mockResolvedValue(undefined);
vi.mock('../../services/automations/events/producers.js', () => ({
  dispatchServerUpdate: (...args: unknown[]) => mockDispatchServerUpdate(...args),
}));

import { latestVersionFor } from '../../utils/serverVersions.js';
import {
  _resetServerUpdateStateForTests,
  refreshServerVersion,
  runServerUpdateCheck,
  startServerUpdateChecker,
  stopServerUpdateChecker,
} from '../serverUpdateChecker.js';
import {
  fakeJellyfinClient,
  fakePlexClient,
  fakeSiloClient,
  fakeTofaClient,
} from '../../test/mediaServerFakes.js';

const mockLatestVersionFor = vi.mocked(latestVersionFor);
const fakeClients = {
  plex: fakePlexClient,
  jellyfin: fakeJellyfinClient,
  tofa: fakeTofaClient,
  silo: fakeSiloClient,
};

const JELLYFIN = {
  id: 's1',
  name: 'JF',
  type: 'jellyfin' as const,
  url: 'http://jf.local',
  token: 't',
};
const PLEX = {
  id: 's2',
  name: 'Plex',
  type: 'plex' as const,
  url: 'http://plex.local',
  token: 't',
};

describe('runServerUpdateCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetServerUpdateStateForTests();
    mockGetSettings.mockResolvedValue({ serverUpdateCheckEnabled: true });
    mockServerRows.mockResolvedValue([JELLYFIN]);
    mockGetSoftwareVersion.mockResolvedValue('10.11.11');
    mockCreateClient.mockImplementation((options: { type: keyof typeof fakeClients }) =>
      fakeClients[options.type]({ getSoftwareVersion: mockGetSoftwareVersion })
    );
    mockLatestVersionFor.mockResolvedValue('10.11.12');
  });

  it('reads only live servers', async () => {
    await runServerUpdateCheck();
    expect(mockServerRows).toHaveBeenCalledTimes(1);
    expect(mockServerRows).toHaveBeenCalledWith();
  });

  it('persists the installed and latest versions it read', async () => {
    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ version: '10.11.11', latestVersion: '10.11.12' })
    );
    expect(mockRecordVersion).toHaveBeenCalledWith('s1', '10.11.11', expect.any(Date));
  });

  it('dispatches once per new latest version', async () => {
    await runServerUpdateCheck();
    await runServerUpdateCheck();

    expect(mockDispatchServerUpdate).toHaveBeenCalledTimes(1);
    expect(mockDispatchServerUpdate).toHaveBeenCalledWith({
      server: { id: 's1', name: 'JF', type: 'jellyfin' },
      installedVersion: '10.11.11',
      latestVersion: '10.11.12',
      releaseUrl: 'https://github.com/jellyfin/jellyfin/releases/latest',
    });
  });

  it('reads one vendor feed per server type, not per server', async () => {
    mockServerRows.mockResolvedValue([JELLYFIN, { ...JELLYFIN, id: 's3', name: 'JF2' }, PLEX]);

    await runServerUpdateCheck();

    expect(mockLatestVersionFor.mock.calls.map(([type]) => type)).toEqual(['jellyfin', 'plex']);
  });

  it('asks a tofa server for the release its own update check found', async () => {
    mockServerRows.mockResolvedValue([
      { id: 's4', name: 'tofa', type: 'tofa' as const, url: 'http://tofa.local', token: 't' },
    ]);
    mockGetSoftwareVersion.mockResolvedValue('0.13.2');
    mockGetUpdateVersion.mockResolvedValue('0.14.0');

    await runServerUpdateCheck();

    expect(mockLatestVersionFor).not.toHaveBeenCalled();
    expect(mockDispatchServerUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        installedVersion: '0.13.2',
        latestVersion: '0.14.0',
        releaseUrl: 'https://docs.tofa.tv/keep-your-server-updated.html',
      })
    );
  });

  it('stores the build a Silo server reports as its version, with no latest version and no nudge', async () => {
    mockServerRows.mockResolvedValue([
      { id: 's5', name: 'Silo', type: 'silo' as const, url: 'http://silo.local', token: 't' },
    ]);
    mockGetSoftwareVersion.mockResolvedValue('28dd1484');

    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ version: '28dd1484' }));
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ latestVersion: expect.anything() })
    );
    expect(mockLatestVersionFor).not.toHaveBeenCalled();
    expect(mockDispatchServerUpdate).not.toHaveBeenCalled();
  });

  it('re-arms when a newer release appears', async () => {
    await runServerUpdateCheck();
    mockLatestVersionFor.mockResolvedValue('10.11.13');
    await runServerUpdateCheck();

    expect(mockDispatchServerUpdate).toHaveBeenCalledTimes(2);
  });

  it('says nothing about a server already on the latest release', async () => {
    mockGetSoftwareVersion.mockResolvedValue('10.11.12');

    await runServerUpdateCheck();

    expect(mockDispatchServerUpdate).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ version: '10.11.12', latestVersion: '10.11.12' })
    );
  });

  it('stores and compares a Plex version with its build hash stripped', async () => {
    mockServerRows.mockResolvedValue([PLEX]);
    mockGetSoftwareVersion.mockResolvedValue('1.43.3.10896-cb3ebc72d');
    mockLatestVersionFor.mockResolvedValue('1.44.0.11000');

    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ version: '1.43.3.10896', latestVersion: '1.44.0.11000' })
    );
    expect(mockDispatchServerUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        installedVersion: '1.43.3.10896',
        latestVersion: '1.44.0.11000',
        releaseUrl: 'https://plex.tv/media-server-downloads',
      })
    );
  });

  it('leaves the version column alone when the server reports something unparseable', async () => {
    mockGetSoftwareVersion.mockResolvedValue('nightly-2026-08-21');

    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ latestVersion: '10.11.12' }));
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ version: expect.anything() })
    );
    expect(mockDispatchServerUpdate).not.toHaveBeenCalled();
  });

  it('keeps the latest version when the server itself cannot be reached', async () => {
    mockGetSoftwareVersion.mockRejectedValue(new Error('offline'));

    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ latestVersion: '10.11.12' }));
    expect(mockUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ version: '10.11.11' }));
    expect(mockDispatchServerUpdate).not.toHaveBeenCalled();
  });

  it('keeps sweeping after the write fails for one server', async () => {
    mockServerRows.mockResolvedValue([JELLYFIN, PLEX]);
    mockUpdate.mockImplementationOnce(() => {
      throw new Error('deadlock detected');
    });

    await runServerUpdateCheck();

    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockDispatchServerUpdate).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when neither version can be read', async () => {
    mockGetSoftwareVersion.mockResolvedValue(null);
    mockLatestVersionFor.mockResolvedValue(null);

    await runServerUpdateCheck();

    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('with update checks off reads only what the servers themselves run', async () => {
    const tofa = { id: 's4', name: 'tofa', type: 'tofa' as const, url: 'http://t', token: 't' };
    mockServerRows.mockResolvedValue([JELLYFIN, tofa]);
    mockGetSettings.mockResolvedValue({ serverUpdateCheckEnabled: false });

    await runServerUpdateCheck();

    expect(mockRecordVersion.mock.calls.map(([id]) => id)).toEqual(['s1', 's4']);
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ latestVersion: expect.anything() })
    );
    expect(mockLatestVersionFor).not.toHaveBeenCalled();
    expect(mockGetUpdateVersion).not.toHaveBeenCalled();
    expect(mockDispatchServerUpdate).not.toHaveBeenCalled();
  });
});

describe('refreshServerVersion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetServerUpdateStateForTests();
    mockServerRows.mockResolvedValue([JELLYFIN]);
    mockGetSoftwareVersion.mockResolvedValue('10.11.12');
    mockCreateClient.mockReturnValue(
      fakeJellyfinClient({ getSoftwareVersion: mockGetSoftwareVersion })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores the version, at most once a minute for each server', async () => {
    refreshServerVersion('s1');
    refreshServerVersion('s1');
    refreshServerVersion('s2');
    await vi.advanceTimersByTimeAsync(59_000);
    refreshServerVersion('s1');
    await vi.advanceTimersByTimeAsync(0);

    expect(mockGetSoftwareVersion).toHaveBeenCalledTimes(2);
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ version: '10.11.12' }));
    expect(mockRecordVersion).toHaveBeenCalledWith('s1', '10.11.12', expect.any(Date));

    await vi.advanceTimersByTimeAsync(1_000);
    refreshServerVersion('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(mockGetSoftwareVersion).toHaveBeenCalledTimes(3);
  });

  it('asks nothing of a server that is gone or historical', async () => {
    mockServerRows.mockResolvedValue([]);

    refreshServerVersion('s1');
    await vi.advanceTimersByTimeAsync(0);

    expect(mockCreateClient).not.toHaveBeenCalled();
  });
});

describe('startServerUpdateChecker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetServerUpdateStateForTests();
    mockGetSettings.mockResolvedValue({ serverUpdateCheckEnabled: false });
    mockServerRows.mockResolvedValue([]);
  });

  afterEach(() => {
    stopServerUpdateChecker();
    vi.useRealTimers();
  });

  it('checks once after the initial delay and again on the interval', async () => {
    startServerUpdateChecker();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(mockGetSettings).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(mockGetSettings).toHaveBeenCalledTimes(2);
  });

  it('stops checking once stopped', async () => {
    startServerUpdateChecker();
    stopServerUpdateChecker();

    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);

    expect(mockGetSettings).not.toHaveBeenCalled();
  });
});
