/**
 * A media server that stops answering, or answers slowly, beside servers that keep up: their
 * plays and stops are still stored on every tick, and its own polls keep the rules of the tick.
 * Reads are held open by the test, and the clock moves only when a test moves it.
 *
 * Run with: pnpm --filter @tracearr/server test:integration pollerFrozenServer
 */

import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import type * as LeaderLeaseModule from '../../src/services/leaderLease.js';
import type * as MediaServerModule from '../../src/services/mediaServer/index.js';
import type { MediaSession } from '../../src/services/mediaServer/types.js';
import { db } from '../../src/db/client.js';
import { servers, sessions } from '../../src/db/schema.js';
import {
  invalidateAutomationsCache,
  invalidateServersCache,
} from '../../src/jobs/poller/database.js';
import {
  initializePoller,
  stopPoller,
  triggerPoll,
  triggerReconciliationPoll,
  triggerServerPoll,
} from '../../src/jobs/poller/index.js';
import { createCacheService, createPubSubService } from '../../src/services/cache.js';
import { startOutageRecorder, stopOutageRecorder } from '../../src/services/serverOutages.js';
import { sseManager } from '../../src/services/sseManager.js';
import { terminateSession } from '../../src/services/termination.js';
import { fakePlexClient } from '../../src/test/mediaServerFakes.js';

const { readServer } = vi.hoisted(() => ({
  readServer: vi.fn<(url: string) => Promise<MediaSession[]>>(),
}));

vi.mock('../../src/services/mediaServer/index.js', async (importOriginal) => {
  const { fakePlexClient: fake } = await import('../../src/test/mediaServerFakes.js');
  return {
    ...(await importOriginal<typeof MediaServerModule>()),
    createMediaServerClient: ({ url }: { url: string }) =>
      fake({ getSessions: () => readServer(url) }),
  };
});

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderLeaseModule>()),
  isLeader: () => true,
}));

const SECOND = 1000;
/** Far more than anything here takes on a busy machine. A held read never ends by itself. */
const PATIENCE = 15 * SECOND;
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
const cache = createCacheService(redis);

interface HeldRead {
  answer: (list: MediaSession[]) => void;
  fail: () => void;
}

/** One media server as the poller sees it: what it lists, and how it answers a read. */
interface FakeServer {
  id: string;
  playing: MediaSession[];
  mode: 'answers' | 'fails' | 'held';
  reads: number;
  /** Reads after this many are held, whatever the mode was. */
  heldAfter: number;
  held: HeldRead[];
}

let fleet: Map<string, FakeServer>;
let published: { event: string; data: unknown }[];
let ticks: Promise<void>[];
let slowestTickMs: number;
let everyHeldRead: HeldRead[];

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const eventsNamed = (name: string) => published.filter(({ event }) => event === name);
const activeIds = async () => (await cache.getAllActiveSessions()).map((s) => s.id);
const storedPlays = (server: FakeServer) =>
  db.select().from(sessions).where(eq(sessions.serverId, server.id));

async function addServer(name: string): Promise<FakeServer> {
  const url = `http://${name}.test:32400`;
  const { id } = await createTestServer({ name, type: 'plex', url });
  const user = await createTestUser();
  await createTestServerUser({ serverId: id, userId: user.id, externalId: 'viewer' });
  const server: FakeServer = {
    id,
    playing: [],
    mode: 'answers',
    reads: 0,
    heldAfter: Infinity,
    held: [],
  };
  fleet.set(url, server);
  invalidateServersCache();
  return server;
}

async function play(sessionKey: string): Promise<MediaSession> {
  const [recorded] = await fakePlexClient().getSessions();
  if (!recorded) throw new Error('the recording is missing a play');
  return {
    ...recorded,
    sessionKey,
    mediaId: `item-${sessionKey}`,
    user: { ...recorded.user, id: 'viewer' },
  };
}

/** Unlike vi.waitFor, this leaves the faked clock alone while it waits. */
async function until<T>(check: () => T | Promise<T>): Promise<T> {
  const deadline = performance.now() + PATIENCE;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await wait(10);
    }
  }
}

function startTick(): Promise<void> {
  const running = triggerPoll();
  ticks.push(running);
  return running;
}

const finishes = (tickRunning: Promise<void>): Promise<boolean> =>
  Promise.race([tickRunning.then(() => true), wait(PATIENCE, false)]);

/** Whether a tick is still open after several times as long as the slowest whole tick so far. */
const keepsWaiting = (tickRunning: Promise<void>): Promise<boolean> =>
  Promise.race([
    tickRunning.then(() => false),
    wait(Math.min(250 + 4 * slowestTickMs, 5 * SECOND), true),
  ]);

async function tick(): Promise<void> {
  const startedAt = performance.now();
  if (!(await finishes(startTick()))) throw new Error('the tick is still waiting for a server');
  slowestTickMs = Math.max(slowestTickMs, performance.now() - startedAt);
}

const nextHeldRead = (server: FakeServer): Promise<HeldRead> =>
  until(() => {
    const read = server.held.shift();
    if (!read) throw new Error('no read is open');
    return read;
  });

/** Ticks until one reads this server, which it may skip while an earlier read's lock is held. */
const tickThatReads = (server: FakeServer): Promise<{ running: Promise<void> }> =>
  until(async () => {
    let settled = false;
    const running = startTick();
    void running.then(() => {
      settled = true;
    });
    while (!settled && server.held.length === 0) await wait(5);
    if (server.held.length === 0) throw new Error('the tick skipped the server');
    return { running };
  });

async function answerFast(server: FakeServer, times: number): Promise<void> {
  server.mode = 'answers';
  const target = server.reads + times;
  server.heldAfter = target;
  await until(async () => {
    if (server.reads < target) await tick();
    expect(server.reads).toBeGreaterThanOrEqual(target);
  });
  server.mode = 'held';
}

/** Call before the poll: resolves once that poll has done the server's own work and has its result. */
function nextPollHandled(server: FakeServer): Promise<void> {
  const reset = vi.spyOn(cache, 'resetServerFailCount');
  return until(async () => {
    const call = reset.mock.calls.findIndex(([id]) => id === server.id);
    if (call < 0) throw new Error('the server is still being worked on');
    await reset.mock.results[call]?.value;
    await wait(0);
  });
}

/** Resolves once the read just answered is dealt with: only then can the server be read again. */
async function readyForAnotherRead(server: FakeServer): Promise<void> {
  const { reads } = server;
  server.mode = 'held';
  await until(() => {
    if (server.reads > reads) return;
    ticks.push(triggerServerPoll(server.id));
    throw new Error('the last read is still being dealt with');
  });
}

/** Polls until the play has been listed for longer than the 30 s it takes to be stored. */
async function storePlay(server: FakeServer) {
  await tick();
  advance(31 * SECOND);
  await tick();
  const [row] = await storedPlays(server);
  if (!row) throw new Error('the play was not stored');
  return row;
}

beforeAll(() => {
  const publisher = {
    publish: async (channel: string, message: string) => {
      if (!channel.includes('public')) {
        published.push(JSON.parse(message) as { event: string; data: unknown });
      }
      return 1;
    },
  };
  const pubSub = createPubSubService(
    publisher as unknown as Redis,
    { on: () => undefined } as unknown as Redis
  );
  initializePoller(cache, pubSub);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await redis.flushdb();
  await startOutageRecorder();
  invalidateAutomationsCache();
  fleet = new Map();
  published = [];
  ticks = [];
  slowestTickMs = 0;
  everyHeldRead = [];
  readServer.mockImplementation((url) => {
    const server = fleet.get(url);
    if (!server) throw new Error(`no server at ${url}`);
    server.reads += 1;
    if (server.reads > server.heldAfter) server.mode = 'held';
    if (server.mode === 'answers') return Promise.resolve(server.playing);
    if (server.mode === 'fails') return Promise.reject(new Error('timed out after 10s'));
    return new Promise((resolve, reject) => {
      const read = { answer: resolve, fail: () => reject(new Error('timed out after 10s')) };
      server.held.push(read);
      everyHeldRead.push(read);
    });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  stopPoller();
  for (const server of fleet.values()) {
    server.heldAfter = Infinity;
    server.mode = 'fails';
  }
  for (const read of everyHeldRead) read.fail();
  // A tick that is still open would make the next test's ticks return without polling.
  await Promise.all(ticks);
  await stopOutageRecorder();
  vi.useRealTimers();
});

afterAll(async () => {
  await redis.quit();
});

describe('a server that never answers', () => {
  it("does not hold up another server's new play or its stop", async () => {
    const frozen = await addServer('frozen');
    const healthy = await addServer('healthy');
    frozen.mode = 'fails';
    await tick();
    frozen.mode = 'held';

    healthy.playing = [await play('7')];
    await tick();
    expect(await cache.getAllActiveSessions()).toMatchObject([
      { serverId: healthy.id, sessionKey: '7' },
    ]);
    const row = await storePlay(healthy);
    expect(row.stoppedAt).toBeNull();

    healthy.playing = [];
    await tick();
    await tick();
    expect((await storedPlays(healthy))[0]?.stoppedAt).not.toBeNull();
    expect(await activeIds()).toEqual([]);
  });

  it('is never read twice at once, whatever asks for the poll', async () => {
    const frozen = await addServer('frozen');
    frozen.mode = 'fails';
    await tick();
    frozen.mode = 'held';
    await tick();
    const read = await nextHeldRead(frozen);

    await tick();
    await triggerServerPoll(frozen.id);
    vi.spyOn(sseManager, 'isInFallback').mockReturnValue(false);
    await triggerReconciliationPoll();
    expect(frozen.reads).toBe(2);

    vi.mocked(sseManager.isInFallback).mockReturnValue(true);
    read.fail();
    await until(async () => {
      await tick();
      expect(frozen.reads).toBe(3);
    });
  });

  it('is announced down on its third failed read in a row, and up on the first good one', async () => {
    const frozen = await addServer('frozen');
    frozen.mode = 'fails';
    await tick();
    frozen.mode = 'held';

    await tick();
    (await nextHeldRead(frozen)).fail();
    await until(async () => {
      await tick();
      expect(frozen.reads).toBe(3);
    });
    expect(eventsNamed('server:down')).toEqual([]);

    (await nextHeldRead(frozen)).fail();
    await until(() => expect(eventsNamed('server:down')).toHaveLength(1));

    await until(async () => {
      await tick();
      expect(frozen.reads).toBe(4);
    });
    expect(eventsNamed('server:up')).toEqual([]);
    (await nextHeldRead(frozen)).answer([]);
    await until(() => expect(eventsNamed('server:up')).toHaveLength(1));
    expect(eventsNamed('server:down')).toHaveLength(1);
  });

  it('does not bring back a stream an admin stops while the tick waits for it', async () => {
    const frozen = await addServer('frozen');
    const healthy = await addServer('healthy');
    healthy.playing = [await play('7')];
    const row = await storePlay(healthy);
    expect(await activeIds()).toEqual([row.id]);

    frozen.mode = 'held';
    const handled = nextPollHandled(healthy);
    const waiting = startTick();
    const read = await nextHeldRead(frozen);
    await handled;
    expect(healthy.reads).toBe(3);
    await terminateSession({ sessionId: row.id, trigger: 'manual' });
    published = [];
    read.fail();
    await waiting;

    expect(await activeIds()).toEqual([]);
    expect(eventsNamed('session:updated')).toEqual([]);
    await tick();
    expect(await activeIds()).toEqual([]);
  });

  it.each(['has just moved to its next episode', 'had dropped out of the cache'])(
    'does not bring back a stream stopped during the wait that %s',
    async (how) => {
      const frozen = await addServer('frozen');
      const healthy = await addServer('healthy');
      healthy.playing = [await play('7')];
      const stored = await storePlay(healthy);
      if (how === 'had dropped out of the cache') await cache.removeActiveSession(stored.id);
      else healthy.playing = [{ ...(await play('7')), mediaId: 'item-8' }];

      frozen.mode = 'held';
      const handled = nextPollHandled(healthy);
      const waiting = startTick();
      const read = await nextHeldRead(frozen);
      await handled;
      const row = (await storedPlays(healthy)).find((play) => play.stoppedAt === null);
      if (!row) throw new Error('no open play');
      await terminateSession({ sessionId: row.id, trigger: 'manual' });
      published = [];
      read.fail();
      await waiting;

      expect(await activeIds()).toEqual([]);
      expect(published.map(({ event }) => event)).toEqual([]);
    }
  );
});

describe('a server that answers in 8 seconds', () => {
  const answerSlowly = async (server: FakeServer) => {
    const read = await nextHeldRead(server);
    advance(8 * SECOND);
    read.answer(server.playing);
  };

  it('does not hold the tick, keeps its own plays current, and is never called down', async () => {
    const slow = await addServer('slow');
    slow.playing = [await play('9')];
    slow.mode = 'held';
    const first = startTick();
    await answerSlowly(slow);
    await first;

    for (let reads = 2; reads <= 6; reads++) {
      await until(async () => {
        await tick();
        expect(slow.reads).toBe(reads);
      });
      await answerSlowly(slow);
    }

    // By now the play has been listed for 40 s: it has one row, and the active list shows that
    // row's stream instead of the one still waiting to be stored.
    await until(async () => {
      const active = await cache.getAllActiveSessions();
      expect(active.map((s) => [s.sessionKey, s.pending ?? false])).toEqual([['9', false]]);
    });
    expect((await storedPlays(slow)).map((row) => row.id)).toEqual(await activeIds());
    expect(eventsNamed('server:down')).toEqual([]);
  });

  it('is waited for again after five fast answers in a row, and not before', async () => {
    const slow = await addServer('slow');
    slow.mode = 'fails';
    await tick();

    await answerFast(slow, 4);
    expect(await finishes((await tickThatReads(slow)).running)).toBe(true);
    await answerSlowly(slow);

    await answerFast(slow, 4);
    expect(await finishes((await tickThatReads(slow)).running)).toBe(true);
    (await nextHeldRead(slow)).answer([]);

    const rejoined = await tickThatReads(slow);
    expect(await keepsWaiting(rejoined.running)).toBe(true);
    (await nextHeldRead(slow)).answer([]);
    expect(await finishes(rejoined.running)).toBe(true);
  });

  it.each([
    [
      'its live connection opened',
      async () => {
        vi.spyOn(sseManager, 'isInFallback').mockReturnValue(false);
        await tick();
        vi.mocked(sseManager.isInFallback).mockReturnValue(true);
      },
    ],
    [
      'it was switched to historical',
      async (server: FakeServer) => {
        const setHistorical = async (historicalAt: Date | null) => {
          await db.update(servers).set({ historicalAt }).where(eq(servers.id, server.id));
          invalidateServersCache();
        };
        await setHistorical(new Date());
        await tick();
        await setHistorical(null);
      },
    ],
    [
      'the poller stopped during a read',
      async (server: FakeServer) => {
        server.mode = 'held';
        await tick();
        const read = await nextHeldRead(server);
        stopPoller();
        read.fail();
      },
    ],
  ])('starts over in the tick once %s', async (_reason, leave) => {
    const slow = await addServer('slow');
    slow.mode = 'fails';
    await tick();

    await leave(slow);

    slow.mode = 'held';
    expect(await keepsWaiting((await tickThatReads(slow)).running)).toBe(true);
  });
});

describe('stopping the poller while a read is open', () => {
  it.each(['the tick waits for', 'polled beside the tick'])(
    'writes and announces nothing for a server %s',
    async (how) => {
      const server = await addServer('server');
      server.playing = [await play('7')];
      const row = await storePlay(server);
      if (how === 'polled beside the tick') {
        server.mode = 'fails';
        await tick();
      }
      server.mode = 'held';
      const running = startTick();
      const read = await nextHeldRead(server);
      const before = {
        rows: await storedPlays(server),
        active: await cache.getAllActiveSessions(),
        keys: (await redis.keys('*')).sort(),
      };
      published = [];

      stopPoller();
      advance(40 * SECOND);
      read.answer([
        {
          ...(await play('7')),
          playback: { state: 'paused', positionMs: 600_000, progressPercent: 25 },
        },
        await play('8'),
      ]);
      await running;
      await readyForAnotherRead(server);

      expect(await storedPlays(server)).toEqual(before.rows);
      expect(await cache.getAllActiveSessions()).toEqual(before.active);
      expect((await redis.keys('*')).sort()).toEqual(before.keys);
      expect(published).toEqual([]);
      expect(row.stoppedAt).toBeNull();
    }
  );

  it('reads none of the servers still waiting for their turn', async () => {
    const waiting: FakeServer[] = [];
    for (let i = 0; i < 7; i++) waiting.push(await addServer(`server-${i}`));
    for (const server of waiting) server.mode = 'held';
    const running = startTick();
    const reads = await Promise.all(waiting.slice(0, 5).map(nextHeldRead));

    stopPoller();
    for (const read of reads) read.answer([]);

    expect(await finishes(running)).toBe(true);
    expect(waiting.map((server) => server.reads)).toEqual([1, 1, 1, 1, 1, 0, 0]);
  });

  it('does not count a read that fails afterwards toward the down alert', async () => {
    const frozen = await addServer('frozen');
    frozen.mode = 'fails';
    frozen.heldAfter = 2;
    await until(async () => {
      await tick();
      expect(frozen.reads).toBe(3);
    });
    const read = await nextHeldRead(frozen);

    stopPoller();
    read.fail();
    await readyForAnotherRead(frozen);

    expect(eventsNamed('server:down')).toEqual([]);
    expect(await cache.getServerHealth(frozen.id)).not.toBe(false);
  });
});
