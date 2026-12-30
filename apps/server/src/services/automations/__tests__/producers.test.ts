/**
 * Producer helper tests
 *
 * The dispatch side of the seam: a stop always cancels wakes but only reads an
 * account context when an automation listens, server events assemble their
 * context from the row (or by id, for the SSE fallback), and a server.down
 * driven the way the poller drives it reaches the recorder as a server subject.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveSession,
  EngineAutomation,
  NonMainProfile,
  Session,
  TriggerNode,
} from '@tracearr/shared';
import type { EvaluationServer } from '../events/types.js';

// ============================================================================
// Module Mocks
// ============================================================================

const mockGetActiveAutomations = vi.fn();
vi.mock('../../../jobs/poller/database.js', () => ({
  getActiveAutomations: (...args: unknown[]) => mockGetActiveAutomations(...args),
  batchGetRecentUserSessions: vi.fn().mockResolvedValue(new Map()),
  mergeRecentSessionsForIdentity: () => [],
  maxWindowHoursFromAutomations: () => 24,
}));

const mockServerRows = vi.fn();
const mockTransaction = vi.fn();
vi.mock('../../../db/client.js', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(mockServerRows()) }) }),
    }),
    transaction: (...args: unknown[]) => mockTransaction(...args),
  },
}));

const mockPublish = vi.fn().mockResolvedValue(undefined);
vi.mock('../../cache.js', () => ({ getPubSubService: () => ({ publish: mockPublish }) }));
const mockIsLiveServer = vi.fn().mockResolvedValue(true);
vi.mock('../../liveServers.js', () => ({
  isLiveServer: (...args: unknown[]) => mockIsLiveServer(...args),
}));

const mockLoadEvaluationContext = vi.fn();
vi.mock('../events/contextAssembly.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadEvaluationContext: (...args: unknown[]) => mockLoadEvaluationContext(...args),
}));

const mockReadCurrentProfiles = vi.fn();
vi.mock('../../profiles.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readCurrentProfiles: (...args: unknown[]) => mockReadCurrentProfiles(...args),
}));

const mockCountDownloads = vi.fn();
vi.mock('../../downloads/queries.js', () => ({
  countDownloads: (...args: unknown[]) => mockCountDownloads(...args),
}));

const mockEvaluateRulesAsync = vi.fn();
vi.mock('../engine.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  evaluateRulesAsync: (...args: unknown[]) => mockEvaluateRulesAsync(...args),
}));

const mockRecordRun = vi.fn();
vi.mock('../runRecorder.js', () => ({
  recordRun: (...args: unknown[]) => mockRecordRun(...args),
  appendRunSteps: vi.fn(),
  noteRunFailure: vi.fn(),
  recordNearMiss: vi.fn(),
  automationCoolingDown: vi.fn().mockResolvedValue(false),
  publishRunFinished: vi.fn(),
  runFinishedOf: (row: { id: string }) => ({ id: row.id }),
  subjectKeyOf: (scope: {
    kind: string;
    sessionId?: string;
    libraryItemId?: string;
    serverId?: string;
  }) => {
    if (scope.kind === 'session') return scope.sessionId;
    if (scope.kind === 'media') return `media:${scope.libraryItemId ?? ''}`;
    if (scope.kind === 'server') return `server:${scope.serverId ?? ''}`;
    return 'install';
  },
}));

vi.mock('../../userService.js', () => ({
  getIdentityServerUserIds: vi.fn().mockResolvedValue(['su-1']),
}));

vi.mock('../executors/index.js', () => ({ executeActions: vi.fn().mockResolvedValue([]) }));
vi.mock('../v2Integration.js', () => ({ storeActionResults: vi.fn() }));
vi.mock('../../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  automationsLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setContextAssemblyDeps } from '../events/contextAssembly.js';
import { resetDispatcherForTests, subscribe } from '../events/dispatcher.js';
import {
  DISPATCH_FRESHNESS_MS,
  dispatchMediaAdded,
  dispatchMediaDownloaded,
  dispatchMediaUpgraded,
  dispatchNewsletterSend,
  dispatchPluginUpdate,
  dispatchServerHealth,
  dispatchServerHealthById,
  dispatchServerUpdate,
  dispatchSessionFirstSeen,
  dispatchSessionStopped,
  dispatchTracearrUpdate,
  dispatchTrustChanged,
  mediaAddedRules,
  mediaListeners,
} from '../events/producers.js';
import { registerRuleSubscribers, resetRuleSubscribersForTests } from '../events/subscribers.js';
import type { RuleEvent } from '../events/types.js';

// ============================================================================
// Helpers
// ============================================================================

const server: EvaluationServer = { id: 'server-1', name: 'Test Plex', type: 'plex' };

const serverRow = {
  id: 'server-1',
  name: 'Test Plex',
  type: 'plex' as const,
  url: 'http://localhost:32400',
};

function automation(
  triggers: TriggerNode[],
  overrides: Partial<EngineAutomation> = {}
): EngineAutomation {
  return {
    id: 'a1',
    name: 'a1',
    description: null,
    serverId: null,
    serverUserId: null,
    userId: null,
    enforceAcrossServers: false,
    isActive: true,
    severity: 'warning',
    kind: 'notification',
    cooldownMinutes: null,
    currentVersionId: null,
    conditions: { groups: [] },
    actions: { actions: [] },
    createdAt: new Date(),
    updatedAt: new Date(),
    triggers,
    ...overrides,
  };
}

type ParamlessTrigger = Exclude<
  TriggerNode['type'],
  'session.held_for' | 'session.played_for' | 'account.inactive_for'
>;

const node = (type: ParamlessTrigger): TriggerNode => ({ id: `${type}-node`, type, enabled: true });

const KIDS: NonMainProfile = { name: 'Kids', thumbUrl: null, removed: false };

function stoppedSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    serverId: 'server-1',
    serverUserId: 'su-1',
    state: 'stopped',
    mediaTitle: 'Test Movie',
    profileId: null,
    ...overrides,
  } as Session;
}

/** Captures what the seam handed each subscriber, with the real dispatcher in place. */
function captureEvents(...types: Array<RuleEvent['type']>) {
  const seen: Array<{ event: RuleEvent; inputs: unknown }> = [];
  for (const type of types) {
    subscribe(type, 'spy', async (event, inputs) => {
      seen.push({ event, inputs });
    });
  }
  return seen;
}

// ============================================================================
// Tests
// ============================================================================

// A health change with nothing on record about the outage
const unrecorded = { outage: null, runAutomations: true };

describe('dispatchTrustChanged', () => {
  const trustRules = () => [automation([node('account.trust_changed')])];

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    mockGetActiveAutomations.mockResolvedValue([]);
  });

  it('a write that landed on the stored value is not a change', async () => {
    const seen = captureEvents('account.trust_changed');

    await dispatchTrustChanged({
      serverId: 'server-1',
      serverUserId: 'su-1',
      previous: 100,
      next: 100,
      reason: 'Reset trust',
    });

    expect(seen).toHaveLength(0);
    expect(mockGetActiveAutomations).not.toHaveBeenCalled();
    expect(mockLoadEvaluationContext).not.toHaveBeenCalled();
  });

  it('reads no context when nothing listens', async () => {
    const seen = captureEvents('account.trust_changed');

    await dispatchTrustChanged({
      serverId: 'server-1',
      serverUserId: 'su-1',
      previous: 90,
      next: 40,
      reason: null,
    });

    expect(seen).toHaveLength(0);
    expect(mockLoadEvaluationContext).not.toHaveBeenCalled();
  });

  it('carries both sides and the reason, on a context holding the score the write left', async () => {
    const rules = trustRules();
    mockGetActiveAutomations.mockResolvedValue(rules);
    // The producer loads this fresh, so trustScore is the new value rather than the old one.
    const serverUser = {
      id: 'su-1',
      userId: 'u-1',
      trustScore: 40,
      identityServerUserIds: ['su-1'],
    };
    const inputs = { activeAutomations: rules, activeSessions: [], recentSessions: [] };
    mockLoadEvaluationContext.mockResolvedValue({ server, serverUser, inputs });
    const seen = captureEvents('account.trust_changed');

    await dispatchTrustChanged({
      serverId: 'server-1',
      serverUserId: 'su-1',
      previous: 90,
      next: 40,
      reason: 'Too many devices',
    });

    expect(mockLoadEvaluationContext).toHaveBeenCalledWith('server-1', 'su-1', rules);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toMatchObject({
      type: 'account.trust_changed',
      server,
      serverUser: { id: 'su-1', trustScore: 40 },
      session: null,
      previous: 90,
      next: 40,
      reason: 'Too many devices',
    });
    expect(seen[0]?.inputs).toBe(inputs);
  });

  it('says nothing when the account is gone by the time the context is read', async () => {
    mockGetActiveAutomations.mockResolvedValue(trustRules());
    mockLoadEvaluationContext.mockResolvedValue(null);
    const seen = captureEvents('account.trust_changed');

    await dispatchTrustChanged({
      serverId: 'server-1',
      serverUserId: 'su-1',
      previous: 90,
      next: 40,
      reason: null,
    });

    expect(seen).toHaveLength(0);
  });
});

describe('dispatchMediaDownloaded', () => {
  const download = (ageMs: number) => ({
    serverId: 'server-1',
    serverUserId: 'su-1',
    title: 'Dune: Part Two',
    app: 'Jellyfin Android',
    device: 'Pixel 8',
    firstSeenAt: new Date(Date.now() - ageMs),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    const rules = [automation([node('account.media_downloaded')])];
    mockGetActiveAutomations.mockResolvedValue(rules);
    const serverUser = { id: 'su-1', userId: 'u-1', identityServerUserIds: ['su-1', 'su-2'] };
    const inputs = { activeAutomations: rules, activeSessions: [], recentSessions: [] };
    mockLoadEvaluationContext.mockResolvedValue({ server, serverUser, inputs });
    mockCountDownloads.mockImplementation((_ids: string[], _since: Date, serverId?: string) =>
      Promise.resolve(serverId ? 4 : 7)
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never dispatches a download first seen past the freshness window', async () => {
    const seen = captureEvents('account.media_downloaded');

    await dispatchMediaDownloaded(download(11 * 60 * 1000));

    expect(DISPATCH_FRESHNESS_MS).toBe(10 * 60 * 1000);
    expect(seen).toHaveLength(0);
    expect(mockGetActiveAutomations).not.toHaveBeenCalled();
  });

  it('carries the item and both 24 hour counts, with no session', async () => {
    const now = new Date('2026-10-20T15:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const seen = captureEvents('account.media_downloaded');

    await dispatchMediaDownloaded(download(60 * 1000));

    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    expect(mockCountDownloads).toHaveBeenCalledWith(['su-1', 'su-2'], cutoff);
    expect(mockCountDownloads).toHaveBeenCalledWith(['su-1', 'su-2'], cutoff, 'server-1');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toMatchObject({
      type: 'account.media_downloaded',
      server,
      serverUser: { id: 'su-1' },
      session: null,
      download: {
        title: 'Dune: Part Two',
        app: 'Jellyfin Android',
        device: 'Pixel 8',
        last24h: 7,
        last24hOnServer: 4,
      },
    });
  });
});

describe('dispatchSessionStopped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    mockGetActiveAutomations.mockResolvedValue([]);
  });

  it('cancels wakes through the ref event and reads no context when nothing listens', async () => {
    const seen = captureEvents('session.ended', 'session.stopped');
    const at = new Date('2026-08-21T10:00:00Z');

    await dispatchSessionStopped(stoppedSession({ profileId: 'p-1' }), 60_000, at);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toEqual({
      type: 'session.ended',
      at,
      sessionId: 'session-1',
      serverId: 'server-1',
    });
    expect(mockLoadEvaluationContext).not.toHaveBeenCalled();
    expect(mockReadCurrentProfiles).not.toHaveBeenCalled();
  });

  it('carries server, account, session and durationMs once an automation listens', async () => {
    const rules = [automation([node('session.stopped')])];
    mockGetActiveAutomations.mockResolvedValue(rules);
    const serverUser = { id: 'su-1', userId: 'u-1', identityServerUserIds: ['su-1'] };
    const inputs = { activeAutomations: rules, activeSessions: [], recentSessions: [] };
    mockLoadEvaluationContext.mockResolvedValue({ server, serverUser, inputs });
    const seen = captureEvents('session.ended', 'session.stopped');
    const at = new Date('2026-08-21T10:00:00Z');

    await dispatchSessionStopped(stoppedSession(), 60_000, at);

    expect(mockLoadEvaluationContext).toHaveBeenCalledWith('server-1', 'su-1', rules);
    expect(seen.map(({ event }) => event.type)).toEqual(['session.ended', 'session.stopped']);
    expect(seen[1]?.event).toMatchObject({
      type: 'session.stopped',
      at,
      server,
      serverUser,
      durationMs: 60_000,
      session: { id: 'session-1' },
    });
    expect(seen[1]?.inputs).toBe(inputs);
  });

  it.each(['quality_change', 'media_change'] as const)(
    'a %s continuation cancels the wake and ends no stream',
    async (reason) => {
      mockGetActiveAutomations.mockResolvedValue([automation([node('session.stopped')])]);
      const seen = captureEvents('session.ended', 'session.stopped');
      const at = new Date('2026-08-21T10:00:00Z');

      await dispatchSessionStopped(stoppedSession(), 60_000, at, reason);

      expect(seen.map(({ event }) => event.type)).toEqual(['session.ended']);
      expect(mockLoadEvaluationContext).not.toHaveBeenCalled();
    }
  );

  it('still cancels the wake when the account context is gone', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('session.stopped')])]);
    mockLoadEvaluationContext.mockResolvedValue(null);
    const seen = captureEvents('session.ended', 'session.stopped');

    await dispatchSessionStopped(stoppedSession(), 1_000, new Date());

    expect(seen.map(({ event }) => event.type)).toEqual(['session.ended']);
  });

  it('logs and returns when the context read throws, leaving the caller intact', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('session.stopped')])]);
    mockLoadEvaluationContext.mockRejectedValue(new Error('db down'));
    const seen = captureEvents('session.ended', 'session.stopped');

    await expect(
      dispatchSessionStopped(stoppedSession(), 1_000, new Date())
    ).resolves.toBeUndefined();
    expect(seen.map(({ event }) => event.type)).toEqual(['session.ended']);
  });

  describe('with an automation listening', () => {
    beforeEach(() => {
      const rules = [automation([node('session.stopped')])];
      mockGetActiveAutomations.mockResolvedValue(rules);
      mockLoadEvaluationContext.mockResolvedValue({
        server,
        serverUser: { id: 'su-1', userId: 'u-1', identityServerUserIds: ['su-1'] },
        inputs: { activeAutomations: rules, activeSessions: [], recentSessions: [] },
      });
    });

    it('names the non-main profile of a stopped play from one read of its profile', async () => {
      mockReadCurrentProfiles.mockResolvedValue(
        new Map([['p-1', { name: 'Kids', nonMainProfile: { ...KIDS, removed: true } }]])
      );
      const seen = captureEvents('session.ended', 'session.stopped');

      await dispatchSessionStopped(stoppedSession({ profileId: 'p-1' }), 60_000, new Date());

      expect(mockReadCurrentProfiles).toHaveBeenCalledTimes(1);
      expect(mockReadCurrentProfiles.mock.calls[0]?.[1]).toEqual(['p-1']);
      expect(seen[1]?.event).toMatchObject({
        session: { nonMainProfile: { name: 'Kids', thumbUrl: null, removed: true } },
      });
    });

    it('sends no profile read for a play with no profile', async () => {
      const seen = captureEvents('session.ended', 'session.stopped');

      await dispatchSessionStopped(stoppedSession(), 60_000, new Date());

      expect(mockReadCurrentProfiles).not.toHaveBeenCalled();
      expect(seen.map(({ event }) => event.type)).toEqual(['session.ended', 'session.stopped']);
    });

    it('leaves the profile off when its row is gone', async () => {
      mockReadCurrentProfiles.mockResolvedValue(new Map());
      const seen = captureEvents('session.ended', 'session.stopped');

      await dispatchSessionStopped(stoppedSession({ profileId: 'p-gone' }), 60_000, new Date());

      const stop = seen[1]?.event;
      if (stop?.type !== 'session.stopped') throw new Error('expected a session.stopped event');
      expect(stop.session.nonMainProfile).toBeUndefined();
    });
  });
});

describe('dispatchSessionFirstSeen', () => {
  const serverUser = {
    id: 'su-1',
    userId: 'u-1',
    username: 'alice',
    thumbUrl: null,
    identityName: null,
    trustScore: 100,
    lastActivityAt: null,
    createdAt: new Date(),
    identityServerUserIds: ['su-1'],
  };

  function pendingSession(): Session {
    return {
      id: 'session-1',
      serverId: 'server-1',
      serverUserId: 'su-1',
      state: 'playing',
      mediaTitle: 'Test Movie',
    } as Session;
  }

  const sessions = vi.fn().mockResolvedValue([]);

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    mockGetActiveAutomations.mockResolvedValue([]);
    sessions.mockResolvedValue([]);
    setContextAssemblyDeps({
      getAllActiveSessions: sessions,
      gracePeriodSessionIds: () => new Set<string>(),
    });
  });

  it('reads no context when nothing listens', async () => {
    const seen = captureEvents('session.first_seen');

    await dispatchSessionFirstSeen({
      session: pendingSession(),
      server,
      serverUser,
      at: new Date(),
    });

    expect(seen).toEqual([]);
    expect(sessions).not.toHaveBeenCalled();
  });

  it('carries server, account and the pending session on freshly assembled inputs', async () => {
    const rules = [automation([node('session.first_seen')])];
    mockGetActiveAutomations.mockResolvedValue(rules);
    const seen = captureEvents('session.first_seen');
    const at = new Date('2026-08-31T10:00:00Z');

    await dispatchSessionFirstSeen({ session: pendingSession(), server, serverUser, at });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toMatchObject({
      type: 'session.first_seen',
      at,
      server,
      serverUser,
      session: { id: 'session-1' },
    });
    const inputs = seen[0]?.inputs as { activeAutomations: EngineAutomation[] };
    expect(inputs.activeAutomations).toBe(rules);
  });

  it('logs and returns when the input assembly throws, leaving the caller intact', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('session.first_seen')])]);
    sessions.mockRejectedValue(new Error('redis down'));
    const seen = captureEvents('session.first_seen');

    await expect(
      dispatchSessionFirstSeen({ session: pendingSession(), server, serverUser, at: new Date() })
    ).resolves.toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe('a first sight reaches the recorder as a fresh session subject', () => {
  const serverUser = {
    id: 'su-1',
    userId: 'u-1',
    username: 'alice',
    thumbUrl: null,
    identityName: null,
    trustScore: 100,
    lastActivityAt: null,
    createdAt: new Date(),
    identityServerUserIds: ['su-1'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    resetRuleSubscribersForTests();
    registerRuleSubscribers();
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [],
      gracePeriodSessionIds: () => new Set<string>(),
    });
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn({}));
    mockRecordRun.mockResolvedValue({ id: 'run-1', automationId: 'a1' });
    mockEvaluateRulesAsync.mockResolvedValue([
      { ruleId: 'a1', ruleName: 'a1', matched: false, matchedGroups: [], actions: [] },
    ]);
  });

  it('records the run fresh against the pending id, unkeyed on any edge', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('session.first_seen')])]);
    const session = {
      id: 'session-1',
      serverId: 'server-1',
      serverUserId: 'su-1',
      state: 'playing',
    } as Session;

    await dispatchSessionFirstSeen({ session, server, serverUser, at: new Date() });

    expect(mockRecordRun).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: 'session', sessionId: 'session-1', fresh: true },
        trigger: expect.objectContaining({
          type: 'session.first_seen',
          nodeId: 'session.first_seen-node',
          edgeKey: null,
        }),
      })
    );
  });
});

describe('server and install producers', () => {
  const cached: ActiveSession[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    cached.length = 0;
    mockIsLiveServer.mockResolvedValue(true);
    mockGetActiveAutomations.mockResolvedValue([]);
    mockServerRows.mockReturnValue([serverRow]);
    setContextAssemblyDeps({
      getAllActiveSessions: async () => cached,
      gracePeriodSessionIds: () => new Set<string>(),
    });
  });

  it('dispatches nothing when no automation listens for the health trigger', async () => {
    const seen = captureEvents('server.down', 'server.up');

    await dispatchServerHealth('server.down', server, new Date(), unrecorded);
    await dispatchServerHealth('server.up', server, new Date(), unrecorded);

    expect(seen).toEqual([]);
  });

  it('publishes no banner and dispatches nothing by id for a historical server', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    mockIsLiveServer.mockResolvedValue(false);
    const seen = captureEvents('server.down');

    await dispatchServerHealthById('server.down', 'server-1', new Date(), unrecorded);

    expect(mockPublish).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('publishes no banner and dispatches nothing from the poller row for a historical server', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    mockIsLiveServer.mockResolvedValue(false);
    const seen = captureEvents('server.down');

    await dispatchServerHealth('server.down', server, new Date(), unrecorded);

    expect(mockPublish).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('publishes the health banner with no automation listening, from the row and from the id', async () => {
    await dispatchServerHealth('server.down', server, new Date(), unrecorded);
    await dispatchServerHealthById('server.up', 'server-1', new Date(), unrecorded);

    expect(mockPublish.mock.calls).toEqual([
      ['server:down', { serverId: 'server-1', serverName: 'Test Plex' }],
      ['server:up', { serverId: 'server-1', serverName: 'Test Plex' }],
    ]);
  });

  it('tells browsers and no automation about an outage that was already announced', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    const seen = captureEvents('server.down');
    const known = { reason: 'unauthorized' as const, outage: null, runAutomations: false };

    await dispatchServerHealth('server.down', server, new Date(), known);
    await dispatchServerHealthById('server.down', 'server-1', new Date(), known);

    expect(mockPublish.mock.calls).toEqual([
      ['server:down', { serverId: 'server-1', serverName: 'Test Plex', reason: 'unauthorized' }],
      ['server:down', { serverId: 'server-1', serverName: 'Test Plex', reason: 'unauthorized' }],
    ]);
    expect(seen).toEqual([]);
  });

  it('says when automations could not be reached, so that the caller can try again', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    subscribe('server.down', 'broken', async () => {
      throw new Error('connection terminated');
    });

    expect(await dispatchServerHealth('server.down', server, new Date(), unrecorded)).toBe(false);
    expect(await dispatchServerHealthById('server.down', 'server-1', new Date(), unrecorded)).toBe(
      false
    );

    resetDispatcherForTests();
    expect(await dispatchServerHealth('server.down', server, new Date(), unrecorded)).toBe(true);
    mockIsLiveServer.mockRejectedValue(new Error('connection terminated'));
    expect(await dispatchServerHealth('server.down', server, new Date(), unrecorded)).toBe(false);
  });

  it('carries the outage on both events', async () => {
    mockGetActiveAutomations.mockResolvedValue([
      automation([node('server.down'), node('server.up')]),
    ]);
    const seen = captureEvents('server.down', 'server.up');
    const outage = {
      id: 'outage-1',
      serverId: 'server-1',
      startedAt: new Date('2026-08-21T11:00:00Z'),
      reason: 'unreachable' as const,
      playing: 2,
    };
    const closed = { ...outage, endedAt: new Date('2026-08-21T11:11:00Z'), endSeen: true };

    await dispatchServerHealth('server.down', server, new Date(), {
      outage,
      runAutomations: true,
    });
    await dispatchServerHealthById('server.up', 'server-1', new Date(), {
      outage: closed,
      runAutomations: true,
    });

    expect(seen.map(({ event }) => event)).toEqual([
      expect.objectContaining({ type: 'server.down', outage }),
      expect.objectContaining({ type: 'server.up', outage: closed }),
    ]);
    expect(mockPublish.mock.calls).toEqual([
      [
        'server:down',
        {
          serverId: 'server-1',
          serverName: 'Test Plex',
          since: '2026-08-21T11:00:00.000Z',
          playing: 2,
        },
      ],
      ['server:up', { serverId: 'server-1', serverName: 'Test Plex' }],
    ]);
  });

  it('tells browsers the reason of the outage it gives the start of', async () => {
    const outage = {
      id: 'outage-1',
      serverId: 'server-1',
      startedAt: new Date('2026-08-21T11:00:00Z'),
      playing: 0,
    };
    await dispatchServerHealth('server.down', server, new Date(), {
      reason: 'unauthorized',
      outage: { ...outage, reason: 'unreachable' },
      runAutomations: false,
    });
    await dispatchServerHealthById('server.down', 'server-1', new Date(), {
      outage: { ...outage, reason: 'unauthorized' },
      runAutomations: false,
    });

    expect(mockPublish.mock.calls.map(([, data]) => data.reason)).toEqual([
      undefined,
      'unauthorized',
    ]);
  });

  it('publishes no banner for a server row that is already gone', async () => {
    mockServerRows.mockReturnValue([]);

    await dispatchServerHealthById('server.down', 'server-1', new Date(), unrecorded);

    expect(mockPublish).not.toHaveBeenCalled();
  });

  it('dispatches the row it holds with this server active sessions', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    cached.push({ id: 'sess-here', serverId: 'server-1' } as ActiveSession);
    cached.push({ id: 'sess-elsewhere', serverId: 'server-2' } as ActiveSession);
    const seen = captureEvents('server.down');
    const at = new Date('2026-08-21T11:00:00Z');

    await dispatchServerHealth('server.down', server, at, unrecorded);

    expect(seen[0]?.event).toEqual({ type: 'server.down', at, server, outage: null });
    const inputs = seen[0]?.inputs as { activeSessions: Session[] };
    expect(inputs.activeSessions.map((s) => s.id)).toEqual(['sess-here']);
  });

  it('skips automations scoped to another server or to an account', async () => {
    mockGetActiveAutomations.mockResolvedValue([
      automation([node('server.down')], { id: 'elsewhere', serverId: 'server-2' }),
      automation([node('server.down')], { id: 'account', serverUserId: 'su-1' }),
      automation([node('server.down')], { id: 'person', userId: 'u-1' }),
    ]);
    const seen = captureEvents('server.down');

    await dispatchServerHealth('server.down', server, new Date(), unrecorded);

    expect(seen).toEqual([]);
  });

  it('keeps the automations scoped to this server', async () => {
    const here = automation([node('server.down')], { id: 'here', serverId: 'server-1' });
    mockGetActiveAutomations.mockResolvedValue([
      here,
      automation([node('server.down')], { id: 'elsewhere', serverId: 'server-2' }),
    ]);
    const seen = captureEvents('server.down');

    await dispatchServerHealth('server.down', server, new Date(), unrecorded);

    const inputs = seen[0]?.inputs as { activeAutomations: EngineAutomation[] };
    expect(inputs.activeAutomations.map((rule) => rule.id)).toEqual(['here']);
  });

  it('reads the server row by id for the SSE fallback', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.up')])]);
    const seen = captureEvents('server.up');
    const at = new Date('2026-08-21T11:05:00Z');

    await dispatchServerHealthById('server.up', 'server-1', at, unrecorded);

    expect(seen[0]?.event).toEqual({ type: 'server.up', at, server, outage: null });
  });

  it('dispatches nothing when the server row is already deleted', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    mockServerRows.mockReturnValue([]);
    const seen = captureEvents('server.down');

    await dispatchServerHealthById('server.down', 'server-1', new Date(), unrecorded);

    expect(seen).toEqual([]);
  });

  it('carries the plugin versions and the download url', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('plugin.update_available')])]);
    const seen = captureEvents('plugin.update_available');
    const jellyfin = { ...server, type: 'jellyfin' as const };

    await dispatchPluginUpdate({
      server: jellyfin,
      installedVersion: '0.2.0',
      latestVersion: '0.3.0',
      downloadUrl: 'https://example.test/releases',
    });

    expect(seen[0]?.event).toMatchObject({
      type: 'plugin.update_available',
      server: jellyfin,
      installedVersion: '0.2.0',
      latestVersion: '0.3.0',
      downloadUrl: 'https://example.test/releases',
    });
  });

  it('carries the media-server versions and the release page', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.update_available')])]);
    const seen = captureEvents('server.update_available');

    await dispatchServerUpdate({
      server,
      installedVersion: '10.11.11',
      latestVersion: '10.11.12',
      releaseUrl: 'https://example.test/releases',
    });

    expect(seen[0]?.event).toMatchObject({
      type: 'server.update_available',
      server,
      installedVersion: '10.11.11',
      latestVersion: '10.11.12',
      releaseUrl: 'https://example.test/releases',
    });
  });

  it('dispatches no media-server update when nothing listens for it', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    const seen = captureEvents('server.update_available');

    await dispatchServerUpdate({
      server,
      installedVersion: '10.11.11',
      latestVersion: '10.11.12',
      releaseUrl: 'https://example.test/releases',
    });

    expect(seen).toEqual([]);
  });

  it('carries the install versions with no server and no sessions', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('tracearr.update_available')])]);
    cached.push({ id: 'sess-here', serverId: 'server-1' } as ActiveSession);
    const seen = captureEvents('tracearr.update_available');

    await dispatchTracearrUpdate({
      current: '2.0.0',
      latest: '2.1.0',
      releaseUrl: 'https://example.test/v2.1.0',
    });

    expect(seen[0]?.event).toMatchObject({
      type: 'tracearr.update_available',
      current: '2.0.0',
      latest: '2.1.0',
      releaseUrl: 'https://example.test/v2.1.0',
    });
    const inputs = seen[0]?.inputs as { activeSessions: Session[] };
    expect(inputs.activeSessions).toEqual([]);
  });

  it('dispatches nothing when no automation listens for the install trigger', async () => {
    const seen = captureEvents('tracearr.update_available');

    await dispatchTracearrUpdate({
      current: '2.0.0',
      latest: '2.1.0',
      releaseUrl: 'https://x.test',
    });

    expect(seen).toEqual([]);
  });
});

describe('a poller server.down reaches the recorder as a server subject', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    resetRuleSubscribersForTests();
    registerRuleSubscribers();
    mockServerRows.mockReturnValue([serverRow]);
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [],
      gracePeriodSessionIds: () => new Set<string>(),
    });
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn({}));
    mockRecordRun.mockResolvedValue({ id: 'run-1', automationId: 'a1' });
    mockEvaluateRulesAsync.mockResolvedValue([
      { ruleId: 'a1', ruleName: 'a1', matched: false, matchedGroups: [], actions: [] },
    ]);
  });

  it('records the run against server:<id> with the trigger node that fired', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    const at = new Date('2026-08-21T12:00:00Z');

    await dispatchServerHealth('server.down', server, at, unrecorded);

    expect(mockRecordRun).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: 'server', serverId: 'server-1' },
        serverId: 'server-1',
        serverUserId: null,
        session: null,
        trigger: expect.objectContaining({
          type: 'server.down',
          nodeId: 'server.down-node',
          edgeKey: at.toISOString(),
        }),
      })
    );
    const [context] = mockEvaluateRulesAsync.mock.calls[0] as [Record<string, unknown>];
    expect(context).toMatchObject({
      subjectKey: 'server:server-1',
      serverUser: null,
      session: null,
      server: { id: 'server-1' },
    });
  });

  it('records nothing when the only automation listens for another trigger', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('server.up')])]);

    await dispatchServerHealth('server.down', server, new Date(), unrecorded);

    expect(mockRecordRun).not.toHaveBeenCalled();
  });
});

describe('media producers', () => {
  const quality = {
    resolution: '4k',
    dynamicRange: 'hdr10',
    videoCodec: 'HEVC',
    audioCodec: 'TRUEHD',
    audioChannels: 8,
    fileSize: 42_000_000_000,
  };
  const media = {
    libraryItemId: 'item-1',
    ratingKey: 'rk-1',
    mediaId: null,
    parentTitle: null,
    grandparentRatingKey: null,
    parentRatingKey: null,
    parentIndex: null,
    itemIndex: null,
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    thumbPath: null,
    title: 'Cars',
    grandparentTitle: null,
    type: 'movie',
    year: 2006,
    libraryId: '1',
    libraryName: 'Movies',
    quality,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    mockGetActiveAutomations.mockResolvedValue([]);
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [],
      gracePeriodSessionIds: () => new Set<string>(),
    });
  });

  it('reports each media trigger only once an automation on this server names it', async () => {
    const none = { added: false, upgraded: false };
    expect(await mediaListeners('server-1')).toEqual(none);

    mockGetActiveAutomations.mockResolvedValue([
      automation([node('media.upgraded')], { serverId: 'server-2' }),
    ]);
    expect(await mediaListeners('server-1')).toEqual(none);

    mockGetActiveAutomations.mockResolvedValue([automation([node('media.upgraded')])]);
    expect(await mediaListeners('server-1')).toEqual({ added: false, upgraded: true });
  });

  it('dispatches nothing when only the other media trigger is listened for', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('media.upgraded')])]);
    const seen = captureEvents('media.added');

    await dispatchMediaAdded({ server, media });

    expect(seen).toEqual([]);
  });

  it('carries the item and the server it landed on', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('media.added')])]);
    const seen = captureEvents('media.added');

    await dispatchMediaAdded({ server, media });

    expect(seen[0]?.event).toMatchObject({ type: 'media.added', server, media });
  });

  const ruleIdsOf = (inputs: unknown) =>
    (inputs as { activeAutomations: EngineAutomation[] }).activeAutomations.map((rule) => rule.id);

  it("reports each rule's wait from its first enabled media.added node", async () => {
    const added = (id: string, enabled: boolean, waitMinutes?: number): TriggerNode => ({
      id,
      type: 'media.added',
      enabled,
      ...(waitMinutes !== undefined && { params: { waitMinutes } }),
    });
    mockGetActiveAutomations.mockResolvedValue([
      automation([added('off', false, 1), added('first', true, 5), added('second', true, 0)]),
      automation([added('plain', true)], { id: 'a2' }),
    ]);

    expect(await mediaAddedRules('server-1')).toEqual([
      { automationId: 'a1', waitMs: 5 * 60_000 },
      { automationId: 'a2', waitMs: 2 * 60_000 },
    ]);
  });

  it('sends an add only to the rules it names', async () => {
    mockGetActiveAutomations.mockResolvedValue([
      automation([node('media.added')]),
      automation([node('media.added')], { id: 'a2' }),
    ]);
    const seen = captureEvents('media.added');

    await dispatchMediaAdded({ server, media, only: ['a2'] });
    await dispatchMediaAdded({ server, media, only: ['gone'] });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).not.toHaveProperty('only');
    expect(ruleIdsOf(seen[0]?.inputs)).toEqual(['a2']);
  });

  it('sends an add to every listening rule when it names none', async () => {
    mockGetActiveAutomations.mockResolvedValue([
      automation([node('media.added')]),
      automation([node('media.added')], { id: 'a2' }),
    ]);
    const seen = captureEvents('media.added');

    await dispatchMediaAdded({ server, media });

    expect(ruleIdsOf(seen[0]?.inputs)).toEqual(['a1', 'a2']);
  });

  it('leaves the active-session cache alone, once per item across a whole sync', async () => {
    mockGetActiveAutomations.mockResolvedValue([
      automation([node('media.added')]),
      automation([node('media.upgraded')], { id: 'a2' }),
    ]);
    const sessions = vi.fn().mockResolvedValue([]);
    setContextAssemblyDeps({
      getAllActiveSessions: sessions,
      gracePeriodSessionIds: () => new Set<string>(),
    });

    await dispatchMediaAdded({ server, media });
    await dispatchMediaUpgraded({ server, media, from: quality, changed: ['resolution'] });

    expect(sessions).not.toHaveBeenCalled();
  });

  it('carries the quality it came from and the fields that moved', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('media.upgraded')])]);
    const seen = captureEvents('media.upgraded');
    const from = { ...quality, resolution: '1080p' };

    await dispatchMediaUpgraded({ server, media, from, changed: ['resolution'] });

    expect(seen[0]?.event).toMatchObject({
      type: 'media.upgraded',
      server,
      media,
      from,
      changed: ['resolution'],
    });
  });
});

describe('a media add reaches the recorder as a library-item subject', () => {
  const media = {
    libraryItemId: 'item-1',
    ratingKey: 'rk-1',
    mediaId: null,
    parentTitle: null,
    grandparentRatingKey: null,
    parentRatingKey: null,
    parentIndex: null,
    itemIndex: null,
    imdbId: null,
    tmdbId: null,
    tvdbId: null,
    thumbPath: null,
    title: 'Cars',
    grandparentTitle: null,
    type: 'movie',
    year: 2006,
    libraryId: '1',
    libraryName: 'Movies',
    quality: {
      resolution: '4k',
      dynamicRange: null,
      videoCodec: 'HEVC',
      audioCodec: 'TRUEHD',
      audioChannels: 8,
      fileSize: 42_000_000_000,
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    resetRuleSubscribersForTests();
    registerRuleSubscribers();
    setContextAssemblyDeps({
      getAllActiveSessions: async () => [],
      gracePeriodSessionIds: () => new Set<string>(),
    });
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => fn({}));
    mockRecordRun.mockResolvedValue({ id: 'run-1', automationId: 'a1' });
    mockEvaluateRulesAsync.mockResolvedValue([
      { ruleId: 'a1', ruleName: 'a1', matched: false, matchedGroups: [], actions: [] },
    ]);
  });

  it('records one run per item, keyed on the library item and unkeyed on any edge', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('media.added')])]);

    await dispatchMediaAdded({ server, media });

    expect(mockRecordRun).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: 'media', libraryItemId: 'item-1' },
        serverId: 'server-1',
        serverUserId: null,
        session: null,
        trigger: expect.objectContaining({
          type: 'media.added',
          nodeId: 'media.added-node',
          edgeKey: null,
        }),
      })
    );
  });

  it('keys an upgrade on the quality it landed on, so a resync repeats nothing', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('media.upgraded')])]);

    await dispatchMediaUpgraded({
      server,
      media,
      from: { ...media.quality, resolution: '1080p' },
      changed: ['resolution'],
    });

    const [[recorded]] = mockRecordRun.mock.calls as [[{ trigger: { edgeKey: string | null } }]];
    expect(recorded.trigger.edgeKey).toBe('4k||HEVC|TRUEHD|8|42000000000');
  });
});

describe('dispatchNewsletterSend', () => {
  const fields = {
    newsletterId: 'n-1',
    sendId: 'send-1',
    name: 'Weekly',
    outcome: 'partial' as const,
    trigger: 'manual' as const,
    recipientCount: 12,
    itemCounts: { movies: 2 },
    error: null,
    windowStart: '2026-08-26T00:00:00.000Z',
    windowEnd: '2026-09-02T00:00:00.000Z',
    historyUrl: 'https://tracearr.example.com/settings/notifications/newsletters/n-1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetDispatcherForTests();
    resetRuleSubscribersForTests();
  });

  it('fires newsletter.failed for a partial outcome with the fields and empty inputs', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('newsletter.failed')])]);
    const seen = captureEvents('newsletter.failed', 'newsletter.sent');

    await dispatchNewsletterSend(fields);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toEqual({ type: 'newsletter.failed', at: expect.any(Date), ...fields });
    expect((seen[0]?.inputs as { activeSessions: unknown[] }).activeSessions).toEqual([]);
  });

  it('fires newsletter.sent for a sent outcome and nothing when no automation listens', async () => {
    mockGetActiveAutomations.mockResolvedValue([automation([node('newsletter.sent')])]);
    const seen = captureEvents('newsletter.failed', 'newsletter.sent');

    await dispatchNewsletterSend({ ...fields, outcome: 'sent' });
    expect(seen.map((s) => s.event.type)).toEqual(['newsletter.sent']);

    mockGetActiveAutomations.mockResolvedValue([automation([node('server.down')])]);
    await dispatchNewsletterSend(fields);
    expect(seen).toHaveLength(1);
  });
});
