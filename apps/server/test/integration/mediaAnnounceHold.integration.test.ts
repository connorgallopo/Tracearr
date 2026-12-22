/**
 * The end of a sync through the hold, on the real database, Redis and media announce worker:
 * episodes of one show that two syncs add a moment apart go out as one message, built from
 * the rows as they stand when it sends, and only while its rule still listens.
 *
 * Run with: pnpm --filter @tracearr/server test:integration mediaAnnounceHold
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestLibraryItem, createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems, servers } from '../../src/db/schema.js';
import { closeRedis } from '../../src/lib/redisShared.js';
import {
  initMediaAnnounceQueue,
  sendHeldBatch,
  shutdownMediaAnnounceQueue,
  startMediaAnnounceWorker,
} from '../../src/jobs/mediaAnnounceQueue.js';
import {
  dispatchMediaAdded,
  mediaAddedRules,
} from '../../src/services/automations/events/producers.js';
import {
  createAnnounceRun,
  type SyncedMediaRow,
} from '../../src/services/library/mediaAnnounce.js';
import { flushMediaAnnounceRun } from '../../src/services/library/mediaAnnounceFlush.js';
import {
  addToHold,
  loadSyncedMediaRows,
  releaseHold,
  type HoldKey,
} from '../../src/services/library/mediaHold.js';
import { until } from '../../src/test/helpers.js';
import type { EvaluationServer } from '../../src/services/automations/events/types.js';

vi.mock('../../src/services/automations/events/producers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/automations/events/producers.js')>()),
  mediaAddedRules: vi.fn(),
  dispatchMediaAdded: vi.fn(),
}));

// Each send ends with its release, so the release records which server's send has finished.
const released = vi.hoisted(() => [] as string[]);

vi.mock('../../src/services/library/mediaHold.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/library/mediaHold.js')>();
  return {
    ...actual,
    releaseHold: vi.fn(async (key: HoldKey) => {
      await actual.releaseHold(key);
      released.push(key.serverId);
    }),
  };
});

// Long enough that the second sync always lands inside the first one's wait.
const rule = { automationId: 'announce-new-episodes', waitMs: 1500 };

/** A season already in the library and six new episodes under it, in episode order. */
async function seedSeason(): Promise<{ server: EvaluationServer; episodes: SyncedMediaRow[] }> {
  const { id, name } = await createTestServer({ type: 'plex' });
  await createTestLibraryItem({
    serverId: id,
    ratingKey: 'season-rk',
    title: 'Season 1',
    mediaType: 'season',
    parentRatingKey: 'show-rk',
    parentIndex: 1,
  });
  const seeded = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((n) =>
      createTestLibraryItem({
        serverId: id,
        ratingKey: `ep-rk-${String(n)}`,
        title: `Episode ${String(n)}`,
        mediaType: 'episode',
        grandparentRatingKey: 'show-rk',
        parentRatingKey: 'season-rk',
        parentIndex: 1,
        itemIndex: n,
      })
    )
  );
  const episodes = await loadSyncedMediaRows(seeded.map((row) => row.id));
  episodes.sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0));
  return { server: { id, name, type: 'plex' }, episodes };
}

async function sync(server: EvaluationServer, added: SyncedMediaRow[]): Promise<void> {
  const run = createAnnounceRun(server);
  run.collected = added.map((row) => ({
    change: { kind: 'added', row },
    libraryId: 'lib-1',
    libraryName: 'Shows',
  }));
  await flushMediaAnnounceRun(run);
}

/** Two syncs a moment apart, each adding three of the episodes. */
async function syncTwice(server: EvaluationServer, episodes: SyncedMediaRow[]): Promise<void> {
  await sync(server, episodes.slice(0, 3));
  await sleep(100);
  await sync(server, episodes.slice(3));
}

const dispatched = () => vi.mocked(dispatchMediaAdded).mock.calls.map(([args]) => args);

const sendFinished = (server: EvaluationServer) =>
  until(() => released.includes(server.id), 10_000, 'the send to release its claim');

beforeAll(() => {
  initMediaAnnounceQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
  startMediaAnnounceWorker();
});

beforeEach(() => {
  vi.mocked(mediaAddedRules).mockResolvedValue([rule]);
});

afterAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await shutdownMediaAnnounceQueue();
  await closeRedis();
});

describe('media added through the hold', () => {
  it('sends the episodes of two syncs as one message to the rule', async () => {
    const { server, episodes } = await seedSeason();

    await syncTwice(server, episodes);
    expect(dispatched()).toEqual([]);

    await until(() => dispatched().length > 0, 10_000, 'the held batch to send');
    expect(dispatched()).toEqual([
      {
        server,
        media: expect.objectContaining({
          type: 'episode',
          title: 'Season 1',
          addedEpisodeCount: 6,
          addedEpisodeNumbers: [1, 2, 3, 4, 5, 6],
        }),
        only: [rule.automationId],
      },
    ]);
  });

  it('leaves out an episode removed during the wait', async () => {
    const { server, episodes } = await seedSeason();
    const removed = episodes[2];
    if (!removed) throw new Error('expected a third episode');

    await syncTwice(server, episodes);
    await db
      .update(libraryItems)
      .set({ removedAt: new Date() })
      .where(eq(libraryItems.id, removed.id));

    await until(() => dispatched().length > 0, 10_000, 'the held batch to send');
    expect(dispatched()).toEqual([
      expect.objectContaining({
        media: expect.objectContaining({
          addedEpisodeCount: 5,
          addedEpisodeNumbers: [1, 2, 4, 5, 6],
        }),
      }),
    ]);
  });

  it('sends nothing once the rule stops listening', async () => {
    const { server, episodes } = await seedSeason();

    await syncTwice(server, episodes);
    vi.mocked(mediaAddedRules).mockResolvedValue([]);

    await sendFinished(server);
    expect(dispatched()).toEqual([]);
  });

  it('sends nothing once the server is gone', async () => {
    const { server, episodes } = await seedSeason();

    await syncTwice(server, episodes);
    await db.delete(servers).where(eq(servers.id, server.id));

    await sendFinished(server);
    expect(dispatched()).toEqual([]);
  });

  it('sends episodes held after a send that never released as a message of their own', async () => {
    const { server, episodes } = await seedSeason();
    const key = { serverId: server.id, showKey: 'show-rk', automationId: rule.automationId };
    const hold = (added: SyncedMediaRow[]) =>
      addToHold(
        key,
        added.map((row) => ({ libraryItemId: row.id, libraryId: 'lib-1', libraryName: 'Shows' })),
        Date.now()
      );

    await hold(episodes.slice(0, 3));
    vi.mocked(releaseHold).mockRejectedValueOnce(new Error('Redis connection lost'));
    await expect(sendHeldBatch(key)).rejects.toThrow('Redis connection lost');
    await hold(episodes.slice(3));
    await sendHeldBatch(key);

    const subjects = dispatched().map(({ media }) => [
      media.libraryItemId,
      media.addedEpisodeNumbers,
    ]);
    // The replay names the subject the first send already took through the send gate.
    expect(subjects).toEqual([
      [episodes[0]?.id, [1, 2, 3]],
      [episodes[0]?.id, [1, 2, 3]],
      [episodes[3]?.id, [4, 5, 6]],
    ]);
  });
});
