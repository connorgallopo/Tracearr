/**
 * processPollResults Tests
 *
 * Verifies the per-tick fan-out behavior:
 * - session:updated collapses to a single publish per tick (the socket relay
 *   and the public channel read it; sessions:progress carries every updated session)
 * - session:started / session:stopped remain one publish per session
 * - a session taken off the active list since the poll read it is not put back
 */

import { describe, it, expect, vi } from 'vitest';
import type { ActiveSession } from '@tracearr/shared';

const { readOpenRows } = vi.hoisted(() => ({
  readOpenRows: vi.fn<() => Promise<{ id: string }[]>>(),
}));
vi.mock('../../../db/client.js', () => ({
  db: { select: () => ({ from: () => ({ where: readOpenRows }) }) },
}));

vi.mock('../../../db/schema.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual };
});

import { processPollResults } from '../sessionLifecycle.js';

function makeSession(id: string, overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    id,
    serverId: 'server-1',
    serverUserId: 'server-user-1',
    sessionKey: `key-${id}`,
    startedAt: new Date('2026-07-15T00:00:00.000Z'),
    ...overrides,
  } as ActiveSession;
}

describe('processPollResults', () => {
  it('publishes exactly one session:updated for a tick with multiple updated sessions', async () => {
    const updatedSessions = [
      {
        ...makeSession('s1'),
        serverId: 'srv-1',
        state: 'playing',
        progressMs: 61_000,
        bitrate: 8000,
      },
      {
        ...makeSession('s2'),
        serverId: 'srv-1',
        state: 'paused',
        progressMs: 90_000,
        bitrate: null,
      },
      {
        ...makeSession('s3'),
        serverId: 'srv-2',
        state: 'playing',
        progressMs: null,
        bitrate: 1500,
      },
    ] as ActiveSession[];
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn(),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions: [],
      stoppedKeys: [],
      updatedSessions,
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService,
    });

    const updatedPublishes = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'session:updated'
    );
    expect(updatedPublishes).toHaveLength(1);
    expect(updatedPublishes[0]?.[1]).toBe(updatedSessions[0]);

    const progress = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'sessions:progress'
    );
    expect(progress).toHaveLength(1);
    expect(progress[0]?.[1]).toEqual({
      sessions: [
        { id: 's1', serverId: 'srv-1', state: 'playing', progressMs: 61_000, bitrate: 8000 },
        { id: 's2', serverId: 'srv-1', state: 'paused', progressMs: 90_000, bitrate: null },
        { id: 's3', serverId: 'srv-2', state: 'playing', progressMs: 0, bitrate: 1500 },
      ],
    });
  });

  it('does not publish session:updated when nothing was updated', async () => {
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn(),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions: [],
      stoppedKeys: [],
      updatedSessions: [],
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService,
    });

    expect(pubSubService.publish.mock.calls.some(([event]) => event === 'session:updated')).toBe(
      false
    );
    expect(pubSubService.publish.mock.calls.some(([event]) => event === 'sessions:progress')).toBe(
      false
    );
  });

  it('still publishes one session:started per new session', async () => {
    const newSessions = [makeSession('new-1'), makeSession('new-2')];
    readOpenRows.mockResolvedValue(newSessions);
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn(),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions,
      stoppedKeys: [],
      updatedSessions: [],
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService,
    });

    const startedPublishes = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'session:started'
    );
    expect(startedPublishes).toHaveLength(2);
  });

  it('skips the session:started publish for sessions confirmed from a pending entry', async () => {
    const newSessions = [makeSession('fresh-1'), makeSession('confirmed-1')];
    readOpenRows.mockResolvedValue(newSessions);
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn(),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions,
      stoppedKeys: [],
      updatedSessions: [],
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService,
      confirmedFromPendingIds: new Set(['confirmed-1']),
    });

    const startedPublishes = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'session:started'
    );
    expect(startedPublishes).toHaveLength(1);
    expect(startedPublishes[0]?.[1]).toBe(newSessions[0]);
  });

  it('still publishes one session:stopped per stopped session', async () => {
    const cachedSessions = [makeSession('stopped-1'), makeSession('stopped-2')];
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn(),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions: [],
      stoppedKeys: ['server-1:key-stopped-1', 'server-1:key-stopped-2'],
      updatedSessions: [],
      watchedTransitionOccurred: false,
      cachedSessions,
      cacheService,
      pubSubService,
    });

    const stoppedPublishes = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'session:stopped'
    );
    expect(stoppedPublishes).toHaveLength(2);
  });

  it('leaves out a session taken off the active list since the poll read it', async () => {
    const [stoppedHere, confirmedThenStopped, playing] = [
      makeSession('stopped-here'),
      makeSession('confirmed-then-stopped'),
      makeSession('playing'),
    ];
    const recovered = makeSession('recovered');
    readOpenRows.mockResolvedValue([recovered]);
    const cacheService = {
      incrementalSyncActiveSessions: vi.fn(),
      getActiveSessionIds: vi.fn().mockResolvedValue(['playing']),
    };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions: [confirmedThenStopped],
      stoppedKeys: [],
      updatedSessions: [stoppedHere, playing, recovered],
      watchedTransitionOccurred: false,
      cachedSessions: [stoppedHere, confirmedThenStopped, playing],
      cacheService,
      pubSubService,
      confirmedFromPendingIds: new Set(['confirmed-then-stopped']),
    });

    expect(cacheService.incrementalSyncActiveSessions).toHaveBeenCalledWith(
      [],
      [],
      [playing, recovered],
      false
    );
    expect(pubSubService.publish).toHaveBeenCalledWith('session:updated', playing);
  });

  it('leaves out a play created by this poll whose row is closed again', async () => {
    const [created, closed] = [makeSession('created'), makeSession('closed')];
    const pending = makeSession('pending', { pending: true });
    readOpenRows.mockResolvedValue([created]);
    const cacheService = { incrementalSyncActiveSessions: vi.fn(), getActiveSessionIds: vi.fn() };
    const pubSubService = { publish: vi.fn() };

    await processPollResults({
      newSessions: [created, closed],
      stoppedKeys: [],
      updatedSessions: [pending],
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService,
    });

    expect(cacheService.incrementalSyncActiveSessions).toHaveBeenCalledWith(
      [created],
      [],
      [pending],
      false
    );
    const started = pubSubService.publish.mock.calls.filter(
      ([event]) => event === 'session:started'
    );
    expect(started).toEqual([['session:started', created]]);
  });

  it('reads no rows while every session was already on the active list', async () => {
    const playing = makeSession('playing');
    readOpenRows.mockClear();

    await processPollResults({
      newSessions: [],
      stoppedKeys: [],
      updatedSessions: [playing],
      watchedTransitionOccurred: false,
      cachedSessions: [playing],
      cacheService: {
        incrementalSyncActiveSessions: vi.fn(),
        getActiveSessionIds: vi.fn().mockResolvedValue(['playing']),
      },
      pubSubService: null,
    });

    expect(readOpenRows).not.toHaveBeenCalled();
  });

  it('saves the results when the rows cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const created = makeSession('created');
    readOpenRows.mockRejectedValue(new Error('connection lost'));
    const cacheService = { incrementalSyncActiveSessions: vi.fn(), getActiveSessionIds: vi.fn() };

    await processPollResults({
      newSessions: [created],
      stoppedKeys: [],
      updatedSessions: [],
      watchedTransitionOccurred: false,
      cachedSessions: [],
      cacheService,
      pubSubService: null,
    });

    expect(cacheService.incrementalSyncActiveSessions).toHaveBeenCalledWith(
      [created],
      [],
      [],
      false
    );
  });
});
