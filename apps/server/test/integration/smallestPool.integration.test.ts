/**
 * The pool at the smallest size the connection budget gives it: work that holds a connection while
 * it asks for a second one finishes, a request waits its turn, and a database that is gone is
 * still noticed at once.
 *
 * Run with: pnpm --filter @tracearr/server test:integration smallestPool
 */

import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  createConcurrentStreamsAutomation,
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import {
  asPageRead,
  checkDatabaseConnection,
  db,
  getPoolMax,
  setPoolMax,
} from '../../src/db/client.js';
import {
  automationRuns,
  automationTemplates,
  automations,
  destinations,
  sessions,
  users,
} from '../../src/db/schema.js';
import {
  invalidateAutomationsCache,
  invalidateServersCache,
} from '../../src/jobs/poller/database.js';
import { initializePoller, stopPoller, triggerServerPoll } from '../../src/jobs/poller/index.js';
import { materializeInstance } from '../../src/services/automations/templates/materialize.js';
import { seedBuiltinTemplates } from '../../src/services/automations/templates/seeder.js';
import {
  getTemplate,
  instantiateTemplate,
} from '../../src/services/automations/templates/store.js';
import { createCacheService, createPubSubService } from '../../src/services/cache.js';
import { MIN_POOL } from '../../src/services/connectionBudget.js';
import type * as LeaderLeaseModule from '../../src/services/leaderLease.js';
import { mergeUsers } from '../../src/services/mergeService.js';
import { seedBuiltinDestinations } from '../../src/services/notifications/destinationsMigration.js';
import { setPushSwitches } from '../../src/services/pushDelivery.js';
import silo from '../../src/test/mediaServerResponses/silo.json' with { type: 'json' };

vi.mock('../../src/services/leaderLease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderLeaseModule>()),
  isLeader: () => true,
}));

const times = <T>(count: number, run: (index: number) => Promise<T>) =>
  Promise.all(Array.from({ length: count }, (_, index) => run(index)));

const hold = (seconds: number) => db.execute(sql`SELECT pg_sleep(${seconds})`);
/** Awaited inside, as a statement of drizzle is sent only once it is awaited */
const pageHold = (seconds: number) =>
  asPageRead(async () => {
    await hold(seconds);
  });

let originalPoolMax: number;
beforeEach(() => {
  originalPoolMax = getPoolMax();
  setPoolMax(MIN_POOL);
});
afterEach(() => setPoolMax(originalPoolMax));

describe('the smallest pool', () => {
  it('flips a switch for more phones at once than it has connections', async () => {
    await db.delete(destinations);
    const { pushId, webToastId } = await seedBuiltinDestinations();
    await seedBuiltinTemplates();
    const [found] = await db
      .select({ id: automationTemplates.id })
      .from(automationTemplates)
      .where(eq(automationTemplates.slug, 'stream-started'));
    const template = await getTemplate(found!.id);
    const inputs = { to: [webToastId] };
    const materialized = materializeInstance(template!.version, inputs, template!.name);
    if (!materialized.ok) throw new Error(materialized.reason);
    await instantiateTemplate(
      db,
      template!,
      { definition: materialized.definition, inputs },
      { isActive: true }
    );

    await times(MIN_POOL + 2, () => setPushSwitches({ onStreamStarted: true }));

    const rows = await db.select({ inputs: automations.templateInputs }).from(automations);
    expect(rows).toEqual([{ inputs: { to: [webToastId, pushId] } }]);
  });

  it('merges people in all but one of its connections while pages are read', async () => {
    const server = await createTestServer();
    const owner = await createTestUser();
    const sources = await times(MIN_POOL - 1, async () => {
      const user = await createTestUser();
      await createTestServerUser({ userId: user.id, serverId: server.id });
      return { user, into: await createTestUser() };
    });

    await Promise.all([
      ...sources.map(({ user, into }) => mergeUsers(user.id, into.id, owner.id)),
      times(MIN_POOL * 3, () => pageHold(0.05)),
    ]);

    const left = await db.select({ id: users.id }).from(users);
    expect(left).toHaveLength(MIN_POOL);
  });

  it('answers a poll at once while pages have more to read than there are connections', async () => {
    const pages = times(MIN_POOL * 2, () => pageHold(1));
    // A page that fails gives its turn back too
    const failing = asPageRead(async () => {
      await db.execute(sql`SELECT 1 / 0`);
    }).catch((err: unknown) => err);

    const asked = performance.now();
    await db.transaction((tx) => tx.execute(sql`SELECT 1`));
    await times(2, () => db.execute(sql`SELECT 1`));
    expect(performance.now() - asked).toBeLessThan(500);

    await pages;
    expect(await failing).toBeInstanceOf(Error);
    await times(MIN_POOL * 2, () =>
      asPageRead(() => db.transaction((tx) => tx.execute(sql`SELECT 1`)))
    );
  });

  it('starts plays on six servers and runs their automations on the two connections pages leave', async () => {
    const SERVERS = 6;
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6380');
    await redis.flushdb();
    initializePoller(
      createCacheService(redis),
      createPubSubService(
        { publish: async () => 1 } as unknown as Redis,
        { on: () => undefined } as unknown as Redis
      )
    );
    // A Silo without the routes for names and libraries answers 404, which is logged
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [row] = silo.sessions.items;
    vi.stubGlobal('fetch', async (input: string) => {
      const { hostname, pathname } = new URL(input);
      const items = ['a', 'b'].map((key) => ({ ...row, session_id: `${hostname}-${key}` }));
      if (pathname.endsWith('/admin/sessions')) return Response.json({ items });
      if (pathname.endsWith('/admin/tv/streams')) return Response.json({ viewers: [] });
      return new Response('no', { status: 404 });
    });
    const servers = await times(SERVERS, async (index) => {
      const server = await createTestServer({ type: 'silo', url: `http://silo-${index}.test` });
      const user = await createTestUser();
      await createTestServerUser({
        serverId: server.id,
        userId: user.id,
        externalId: row?.user_id ?? '',
      });
      return server;
    });
    const { id } = await createConcurrentStreamsAutomation(0);
    invalidateAutomationsCache();
    invalidateServersCache();
    vi.useFakeTimers({ toFake: ['Date'] });

    let polling = true;
    const pages = times(MIN_POOL * 2, async () => {
      while (polling) await pageHold(0.5);
    });
    try {
      // A play is stored once it has been listed for half a minute, or a poll later when its
      // transaction met another one
      const stored = () => db.$count(sessions);
      for (let poll = 0; poll < 12 && (await stored()) < SERVERS * 2; poll++) {
        await Promise.all(servers.map((server) => triggerServerPoll(server.id)));
        vi.setSystemTime(Date.now() + 10_000);
      }
      expect(await stored()).toBe(SERVERS * 2);
      const runs = await db
        .select()
        .from(automationRuns)
        .where(eq(automationRuns.automationId, id));
      expect(new Set(runs.map((run) => run.serverUserId)).size).toBe(SERVERS);
    } finally {
      polling = false;
      await pages;
      stopPoller();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await redis.quit();
    }
  });

  it('makes a request wait its turn and does not take a busy pool for a lost database', async () => {
    const busy = times(MIN_POOL, () => hold(6));
    const waiting = db.execute<{ one: number }>(sql`SELECT 1 AS one`);

    const asked = performance.now();
    expect(await checkDatabaseConnection()).toBe(true);
    expect(performance.now() - asked).toBeLessThan(2000);

    expect((await waiting).rows).toEqual([{ one: 1 }]);
    await busy;
  });

  it('gives up on a server that does not answer after five seconds', async () => {
    const silent = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => silent.once('listening', resolve));
    const { port } = silent.address() as AddressInfo;
    vi.stubEnv('DATABASE_URL', `postgresql://test:test@127.0.0.1:${port}/gone`);
    vi.resetModules();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const lost = await import('../../src/db/client.js');
      const asked = performance.now();
      expect(await lost.checkDatabaseConnection()).toBe(false);
      expect(performance.now() - asked).toBeLessThan(7000);
      expect(logged).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      silent.close();
    }
  });
});
