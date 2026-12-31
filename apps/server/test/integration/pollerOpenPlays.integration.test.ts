/**
 * Plays a server keeps listing stay one stored play each, over many polls: two plays of one title
 * by one person, a live TV viewer whose channel is set up again, and viewers of a Silo that
 * restarts. The real clients read answers the test gives, and only the clock is moved.
 *
 * Run with: pnpm --filter @tracearr/server test:integration pollerOpenPlays
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  createTestAutomation,
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import type * as LeaderLeaseModule from '../../src/services/leaderLease.js';
import { db } from '../../src/db/client.js';
import { automationRuns, sessions } from '../../src/db/schema.js';
import {
  invalidateAutomationsCache,
  invalidateServersCache,
} from '../../src/jobs/poller/database.js';
import { initializePoller, stopPoller, triggerServerPoll } from '../../src/jobs/poller/index.js';
import { createCacheService, createPubSubService } from '../../src/services/cache.js';
import silo from '../../src/test/mediaServerResponses/silo.json' with { type: 'json' };
import tofa from '../../src/test/mediaServerResponses/tofa.json' with { type: 'json' };

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderLeaseModule>()),
  isLeader: () => true,
}));

const SECOND = 1000;
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
const cache = createCacheService(redis);

/** What the server answers at each API path: a body, or the status it fails with */
let answers: Record<string, object | number>;

beforeAll(() => {
  const pubSub = createPubSubService(
    { publish: async () => 1 } as unknown as Redis,
    { on: () => undefined } as unknown as Redis
  );
  initializePoller(cache, pubSub);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await redis.flushdb();
  invalidateAutomationsCache();
  invalidateServersCache();
  vi.stubGlobal('fetch', async (input: string) => {
    const answer = answers[new URL(input).pathname.replace(/^\/api\/v\d/, '')] ?? 404;
    return typeof answer === 'number'
      ? new Response('no', { status: answer })
      : Response.json(answer);
  });
  for (const level of ['error', 'warn'] as const) vi.spyOn(console, level).mockReturnValue();
});

afterEach(() => {
  stopPoller();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

afterAll(async () => {
  await redis.quit();
});

async function addServer(type: 'silo' | 'tofa', externalId: string) {
  const url = `http://${type}-${crypto.randomUUID()}.test`;
  const { id } = await createTestServer({ type, url });
  const user = await createTestUser();
  await createTestServerUser({ serverId: id, userId: user.id, externalId });
  return {
    poll: async (times = 1) => {
      for (let i = 0; i < times; i++) {
        await triggerServerPoll(id);
        vi.setSystemTime(Date.now() + 10 * SECOND);
      }
    },
    plays: () =>
      db
        .select({ sessionKey: sessions.sessionKey, stoppedAt: sessions.stoppedAt })
        .from(sessions)
        .where(eq(sessions.serverId, id))
        .orderBy(asc(sessions.sessionKey)),
    active: async () => (await cache.getAllActiveSessions()).map((s) => s.sessionKey),
  };
}

const open = (...sessionKeys: string[]) =>
  sessionKeys.sort().map((sessionKey) => ({ sessionKey, stoppedAt: null }));

const FIVE_MINUTES = 30;

const [play] = tofa.playbackSessions;
const [described] = tofa.nowPlaying.sessions;
const listOnTofa = (rows: object[]) => {
  answers = {
    '/system/playback/sessions': rows.map((fields) => ({ ...play, ...fields })),
    '/system/activity/now-playing': {
      sessions: rows.map((fields) => ({ ...described, ...fields })),
      live_sessions: [],
    },
    '/media/batch': tofa.mediaBatch,
  };
};

describe('two plays of one title by one person', () => {
  it('stay two open plays on Silo, a paused leftover and a fresh start on its device', async () => {
    const [row] = silo.sessions.items;
    const items = [
      { ...row, session_id: 'leftover', is_paused: true },
      { ...row, session_id: 'restarted', is_paused: false },
    ];
    answers = { '/admin/sessions': { items }, '/admin/tv/streams': { viewers: [] } };
    const server = await addServer('silo', row?.user_id ?? '');
    const { id } = await createTestAutomation({
      kind: 'notification',
      triggers: [{ id: crypto.randomUUID(), type: 'session.started', enabled: true }],
      actions: { actions: [] },
    });
    invalidateAutomationsCache();

    await server.poll(FIVE_MINUTES);

    expect(await server.plays()).toEqual(open('leftover', 'restarted'));
    const runs = await db.select().from(automationRuns).where(eq(automationRuns.automationId, id));
    expect(runs).toHaveLength(2);
  });

  it.each([
    ['with no device id', { device_id: null }, { device_id: null }],
    [
      'of two files on one device',
      { media_file_id: '7e0f0000-3a1c-4d2e-9b5f-0000000000a1' },
      { media_file_id: '7e0f0000-3a1c-4d2e-9b5f-0000000000a2' },
    ],
  ])('stay two open plays on tofa, %s', async (_, first, second) => {
    listOnTofa([
      { ...first, session_id: 'first' },
      { ...second, session_id: 'second' },
    ]);
    const server = await addServer('tofa', play?.user_id ?? '');

    await server.poll(FIVE_MINUTES);

    expect(await server.plays()).toEqual(open('first', 'second'));
  });
});

describe('streams at once beside a paused leftover on Silo', () => {
  const [film, episode] = silo.sessions.items;
  const leftover = { ...film, session_id: 'leftover' };
  const fresh = { ...film, session_id: 'fresh' };
  const tablet = {
    ...episode,
    session_id: 'tablet',
    user_id: film?.user_id,
    profile_id: film?.profile_id,
    device_id: 'tablet-1',
  };

  /** What each start counted, for a rule on more streams than there are, by session key */
  async function countAtEachStart(excludeSameDevice: boolean | undefined, lists: object[][]) {
    const server = await addServer('silo', film?.user_id ?? '');
    const { id } = await createTestAutomation({
      kind: 'policy',
      triggers: [{ id: crypto.randomUUID(), type: 'session.started', enabled: true }],
      conditions: {
        groups: [
          {
            conditions: [
              {
                field: 'concurrent_streams',
                operator: 'gt',
                value: 9,
                ...(excludeSameDevice !== undefined && {
                  params: { exclude_same_device: excludeSameDevice },
                }),
              },
            ],
          },
        ],
      },
      actions: { actions: [] },
    });
    invalidateAutomationsCache();
    for (const items of lists) {
      answers = { '/admin/sessions': { items }, '/admin/tv/streams': { viewers: [] } };
      await server.poll(6);
    }
    const runs = await db
      .select({ sessionKey: sessions.sessionKey, steps: automationRuns.steps })
      .from(automationRuns)
      .innerJoin(sessions, eq(sessions.id, automationRuns.sessionId))
      .where(eq(automationRuns.automationId, id));
    const counts = runs.map(({ sessionKey, steps }) => {
      const [step] = steps as { stoppedBy: { conditions: { actual: number }[] } }[];
      return [sessionKey, step?.stoppedBy.conditions[0]?.actual];
    });
    return Object.fromEntries(counts) as Record<string, number>;
  }

  it.each([
    ['by default', undefined],
    ['with the same device counted', false],
  ])('count the device once %s', async (_, excludeSameDevice) => {
    const paused = { ...leftover, is_paused: true };

    const alone = await countAtEachStart(excludeSameDevice, [[leftover], [paused, fresh]]);
    const beside = await countAtEachStart(excludeSameDevice, [
      [leftover],
      [leftover, tablet],
      [paused, tablet, fresh],
    ]);
    const joined = await countAtEachStart(excludeSameDevice, [
      [leftover],
      [paused, fresh],
      [paused, fresh, tablet],
    ]);

    expect([alone.fresh, beside.fresh, joined.tablet]).toEqual([1, 2, 2]);
  });
});

describe('a tofa player that reconnects', () => {
  it('goes on from the play of its device on that file, which ends', async () => {
    listOnTofa([{ session_id: 'before', created_at: '2025-03-14T19:25:02Z' }]);
    const server = await addServer('tofa', play?.user_id ?? '');
    await server.poll(5);

    listOnTofa([
      { session_id: 'before', created_at: '2025-03-14T19:25:02Z' },
      { session_id: 'again', created_at: '2025-03-14T19:35:02Z' },
    ]);
    await server.poll(6);

    expect(await server.plays()).toEqual([
      { sessionKey: 'again', stoppedAt: null },
      { sessionKey: 'before', stoppedAt: expect.any(Date) },
    ]);
  });
});

describe('Silo live TV viewers', () => {
  const [viewer] = silo.liveStreams.viewers;
  const key = `viewer:${viewer?.session_id}`;
  const listViewers = (...viewers: object[]) => {
    answers = {
      '/admin/sessions': { items: [] },
      '/admin/users': silo.users,
      '/admin/tv/streams': { viewers: viewers.map((fields) => ({ ...viewer, ...fields })) },
    };
  };

  it('stay one play while Silo sets their channel up again', async () => {
    listViewers({});
    const server = await addServer('silo', viewer?.user_id ?? '');
    await server.poll(5);

    listViewers({ state: 'starting' });
    await server.poll(3);
    expect(await server.active()).toEqual([key]);
    listViewers({});
    await server.poll(6);

    expect(await server.plays()).toEqual(open(key));
  });

  it('of one profile on the same channel stay two plays', async () => {
    listViewers({ watched_seconds: 300 }, { session_id: 'second', watched_seconds: 60 });
    const server = await addServer('silo', viewer?.user_id ?? '');
    await server.poll(FIVE_MINUTES);
    expect(await server.plays()).toEqual(open(key, 'viewer:second'));
  });

  it('are back with the first read after a restart whose proxy answered 404', async () => {
    listViewers({});
    const server = await addServer('silo', viewer?.user_id ?? '');
    await server.poll(5);

    answers = { '/admin/sessions': 502, '/admin/tv/streams': 404 };
    await server.poll(2);
    listViewers({}, { session_id: 'after', user_id: '1' });
    await server.poll();

    expect((await server.active()).sort()).toEqual([key, 'viewer:after'].sort());
    expect(await server.plays()).toEqual(open(key));
  });
});
