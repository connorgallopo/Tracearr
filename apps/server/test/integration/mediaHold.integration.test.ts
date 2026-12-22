/**
 * The held batch of a media add, on real Redis: a sync adding rows while a send claims
 * the batch must neither lose a row nor hand one out twice.
 *
 * Run with: pnpm --filter @tracearr/server test:integration mediaHold
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, afterAll } from 'vitest';
import { REDIS_KEYS, TIME_MS } from '@tracearr/shared';
import { createTestLibraryItem, createTestServer } from '@tracearr/test-utils/factories';
import { closeRedis, getRedis } from '../../src/lib/redisShared.js';
import { MEDIA_BUFFER_CAP } from '../../src/services/library/mediaAnnounce.js';
import {
  addToHold,
  claimHold,
  loadSyncedMediaRows,
  releaseHold,
  type HeldRow,
  type HoldKey,
} from '../../src/services/library/mediaHold.js';

const now = 1_000_000;

const newKey = (): HoldKey => ({
  serverId: randomUUID(),
  showKey: 'show-1',
  automationId: randomUUID(),
});

const rows = (...ns: number[]): HeldRow[] =>
  ns.map((n) => ({ libraryItemId: `item-${n}`, libraryId: 'lib-1', libraryName: 'Shows' }));

const ids = (...ns: number[]) => ns.map((n) => `item-${n}`).sort();

afterAll(async () => {
  await closeRedis();
});

describe('media hold', () => {
  it('returns the time the batch opened, unchanged by later adds', async () => {
    const key = newKey();

    expect(await addToHold(key, rows(1), now)).toEqual({ openedAt: now });
    expect(await addToHold(key, rows(2), now + 60_000)).toEqual({ openedAt: now });
  });

  it('claims every row once across an add racing a claim', async () => {
    const key = newKey();
    await addToHold(key, rows(1, 2), now);

    const [claimed] = await Promise.all([claimHold(key), addToHold(key, rows(3), now)]);
    await releaseHold(key);
    const later = await claimHold(key);

    expect([...claimed, ...later].map((r) => r.libraryItemId).sort()).toEqual(ids(1, 2, 3));
  });

  it('gives an unreleased claim back unchanged, and the rows added since after its release', async () => {
    const key = newKey();
    await addToHold(key, rows(1, 2), now);
    await claimHold(key);
    await addToHold(key, rows(3), now);

    expect(await claimHold(key)).toEqual(rows(1, 2));
    await releaseHold(key);
    expect(await claimHold(key)).toEqual(rows(3));
  });

  it('keeps a batch and its claim for a day, so a server stopped overnight still sends them', async () => {
    const key = newKey();
    const { serverId, automationId, showKey } = key;
    await addToHold(key, rows(1), now);
    await claimHold(key);
    await addToHold(key, rows(2), now);

    const ttls = await Promise.all([
      getRedis().pttl(REDIS_KEYS.MEDIA_HOLD(serverId, automationId, showKey)),
      getRedis().pttl(REDIS_KEYS.MEDIA_HOLD_CLAIM(serverId, automationId, showKey)),
    ]);

    for (const ttl of ttls) expect(ttl).toBeGreaterThan(TIME_MS.DAY - TIME_MS.MINUTE);
  });

  it('claims nothing after a release, and the next add opens a new batch', async () => {
    const key = newKey();
    await addToHold(key, rows(1), now);
    await claimHold(key);
    await releaseHold(key);

    expect(await claimHold(key)).toEqual([]);
    expect(await addToHold(key, rows(2), now + 60_000)).toEqual({ openedAt: now + 60_000 });
  });

  it('stops adding at MEDIA_BUFFER_CAP rows', async () => {
    const key = newKey();
    const ns = Array.from({ length: MEDIA_BUFFER_CAP - 1 }, (_, i) => i);
    await addToHold(key, rows(...ns), now);
    await addToHold(key, rows(-1, -2, -3), now);

    const claimed = await claimHold(key);

    expect(claimed).toHaveLength(MEDIA_BUFFER_CAP);
    expect(claimed.at(-1)?.libraryItemId).toBe('item--1');
  });

  it('loads the held rows as they stand, leaving out a removed one', async () => {
    const server = await createTestServer({ type: 'plex' });
    const kept = await createTestLibraryItem({
      serverId: server.id,
      mediaType: 'episode',
      parentIndex: 1,
      itemIndex: 5,
      videoResolution: '1080p',
    });
    const removed = await createTestLibraryItem({
      serverId: server.id,
      mediaType: 'episode',
      removedAt: new Date(),
    });

    const loaded = await loadSyncedMediaRows([kept.id, removed.id]);

    expect(loaded).toEqual([
      expect.objectContaining({
        id: kept.id,
        ratingKey: kept.ratingKey,
        mediaType: 'episode',
        parentIndex: 1,
        itemIndex: 5,
        quality: expect.objectContaining({ resolution: '1080p' }),
      }),
    ]);
  });
});
