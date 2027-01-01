/**
 * Snapshot normalization integration test.
 *
 * After the multi-version changeover, surviving pre-stamp raw snapshots
 * still carry pre-changeover semantics while everything older than raw
 * retention is already version-aware reconstruction. The normalization job
 * drops the pre-stamp chunks, regenerates them through the version-aware
 * backfill, and stamps snapshotsNormalizedAt exactly once - which is what
 * lets the storage growth fit use full history instead of waiting out the
 * 7-day post-stamp window.
 *
 * Run with: pnpm --filter @tracearr/server test:integration snapshotNormalization
 */

import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { LEGACY_VERSION_SENTINEL } from '@tracearr/shared';
import {
  createTestServer,
  createTestLibraryItem,
  createTestLibraryItemVersion,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { dropExpiredLibrarySnapshots } from '../../src/db/librarySnapshotChunks.js';
import { LibraryHistoryBusyError } from '../../src/db/timescale.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import {
  getMaintenanceJobStatus,
  initMaintenanceQueue,
  maybeEnqueueMaintenanceJob,
  obliterateMaintenanceQueue,
  processBackfillLibrarySnapshotsJob,
  processNormalizeLibrarySnapshotsJob,
  seedSnapshotsNormalizedAt,
  shutdownMaintenanceQueue,
  snapshotNormalizationIsDue,
  startMaintenanceWorker,
} from '../../src/jobs/maintenanceQueue.js';
import {
  endBackups,
  readPages,
  recordedDays,
  recordedHistory,
  startBackup,
  utcDay,
} from './libraryHistoryTestHelpers.js';
import {
  beforeEachStatement,
  holdTimescaleJobs,
  skipBatchPauses,
  stubJob,
} from './libraryTrimTestHelpers.js';

const DAY_MS = 86_400_000;

holdTimescaleJobs();
beforeEach(async () => {
  await setSetting('snapshotNormalizationTries', []);
  await setSetting('lastRestore', null);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await endBackups();
});

describe('processNormalizeLibrarySnapshotsJob', () => {
  it('regenerates pre-stamp history in current semantics and stamps the marker once', async () => {
    const server = await createTestServer();
    const libraryId = 'lib-normalize';
    const itemDay = new Date(Date.now() - 10 * DAY_MS);
    // Current item state: one movie, 100 bytes, added 10 days ago. The
    // factory mirrors the size into a version row, so the reconstruction
    // sees version-aware data.
    await createTestLibraryItem({
      serverId: server.id,
      libraryId,
      fileSize: 100,
      videoResolution: '4k',
      createdAt: itemDay,
    });

    // A surviving pre-changeover live snapshot for that day: 40 bytes, the
    // old single-file semantics this job exists to replace
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${server.id}::uuid, ${libraryId}, ${new Date(itemDay.getTime() + 12 * 3_600_000).toISOString()}::timestamptz, 1, 40)
    `);

    const stamp = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await setSetting('mediaVersionsBackfilledAt', stamp);
    await setSetting('snapshotsNormalizedAt', null);

    const result = await processNormalizeLibrarySnapshotsJob(
      stubJob('normalize_library_snapshots')
    );
    expect(result.success).toBe(true);
    expect(result.type).toBe('normalize_library_snapshots');

    // The old-semantics 40-byte row is gone; the regenerated day carries the
    // version-aware 100 bytes
    const dayRows = await db.execute(sql`
      SELECT total_size::int AS total_size, item_count::int AS item_count
      FROM library_snapshots
      WHERE server_id = ${server.id}::uuid
        AND library_id = ${libraryId}
        AND snapshot_time::date = ${itemDay.toISOString().slice(0, 10)}::date
    `);
    expect(dayRows.rows).toHaveLength(1);
    expect(dayRows.rows[0]).toMatchObject({ total_size: 100, item_count: 1 });

    // Marker set exactly once, and a re-run is a no-op
    const marker = await getSetting('snapshotsNormalizedAt');
    expect(marker).not.toBeNull();
    const again = await processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'));
    expect(again.success).toBe(true);
    expect(again.message).toContain('already normalized');
    expect(await getSetting('snapshotsNormalizedAt')).toBe(marker);
  });

  it('works out every recorded day of a library anew, and keeps those of a deleted one', async () => {
    const server = await recordedHistory(150);
    const before = await recordedDays(server);
    // Came back under a new id, so on days it has no value for it was seen under the old one
    await createTestLibraryItem({
      serverId: server,
      libraryId: 'gone again',
      fileSize: 100,
      createdAt: utcDay(140),
    });
    await setSetting('mediaVersionsBackfilledAt', new Date(Date.now() - DAY_MS).toISOString());
    await setSetting('snapshotsNormalizedAt', null);
    skipBatchPauses();

    expect(
      await processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'))
    ).toMatchObject({ success: true });

    const after = await recordedDays(server);
    const of = (rows: Record<string, unknown>[], library: string) =>
      rows.filter((row) => row.library_id === library);
    expect(of(after, 'gone')).toEqual(of(before, 'gone'));
    expect(of(after, 'gone again')).toEqual([]);
    const anew = of(after, 'kept').filter((row) => new Date(String(row.day)) < utcDay(2));
    expect(anew).toHaveLength(148);
    expect(new Set(anew.map((row) => Number(row.total_items)))).toEqual(new Set([1]));
    expect(await getSetting('snapshotsNormalizedAt')).not.toBeNull();
  }, 60_000);

  /** Every try to work out the libraries of one server fails until the mock is restored */
  function failLibrariesOf(server: string): void {
    beforeEachStatement((text, params) => {
      if (text.includes('INTO backfill_cumulative') && params.includes(server)) {
        throw new Error('out of memory');
      }
    });
  }

  const aDayPasses = async () =>
    setSetting(
      'snapshotNormalizationTries',
      (await getSetting('snapshotNormalizationTries')).map((at) =>
        new Date(Date.parse(at) - DAY_MS).toISOString()
      )
    );

  it('is tried again a day later when a library could not be worked out, three times at most', async () => {
    const server = await recordedHistory(130, 10);
    const before = await recordedDays(server);
    await setSetting('mediaVersionsBackfilledAt', new Date(Date.now() - DAY_MS).toISOString());
    await setSetting('snapshotsNormalizedAt', null);
    skipBatchPauses();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failLibrariesOf(server);

    for (const day of [1, 2, 3]) {
      expect(await snapshotNormalizationIsDue()).toBe(true);
      expect(
        (await processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'))).errors
      ).toBe(1);
      if (day === 3) break;
      expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
      expect(await snapshotNormalizationIsDue()).toBe(false);
      await aDayPasses();
    }

    expect(await getSetting('snapshotsNormalizedAt')).not.toBeNull();
    const kept = said.mock.calls.filter(([text]) => String(text).includes('keeps its old values'));
    expect(kept).toHaveLength(1);
    expect(String(kept[0]?.[0])).toContain(`${server}/kept`);
    expect(await recordedDays(server)).toEqual(before);
  }, 60_000);

  it('counts a run that fails as a whole once its own retries are used up', async () => {
    await recordedHistory(130, 10);
    await setSetting('mediaVersionsBackfilledAt', new Date(Date.now() - DAY_MS).toISOString());
    await setSetting('snapshotsNormalizedAt', null);
    skipBatchPauses();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    beforeEachStatement((text, params) => {
      if (text.includes('refresh_continuous') && params.includes('library_stats_daily')) {
        throw new Error('out of memory');
      }
    });
    initMaintenanceQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    startMaintenanceWorker();
    const tries = async () => (await getSetting('snapshotNormalizationTries')).length;
    // A job that has just ended can still have the only place in the queue
    const run = (attempts: number) =>
      vi.waitFor(async () => {
        const id = await maybeEnqueueMaintenanceJob(
          'normalize_library_snapshots',
          'system',
          undefined,
          { attempts }
        );
        if (!id) throw new Error('not queued');
        return id;
      }, 30_000);
    try {
      const first = await run(2);
      await vi.waitFor(
        async () => expect((await getMaintenanceJobStatus(first))?.state).toBe('delayed'),
        { timeout: 30_000, interval: 50 }
      );
      expect(await tries()).toBe(0);
      await vi.waitFor(async () => expect(await tries()).toBe(1), 60_000);
      expect(await snapshotNormalizationIsDue()).toBe(false);

      await aDayPasses();
      await run(1);
      await vi.waitFor(async () => expect(await tries()).toBe(2), 60_000);
      expect(await getSetting('snapshotsNormalizedAt')).toBeNull();

      await aDayPasses();
      await run(1);
      await vi.waitFor(
        async () => expect(await getSetting('snapshotsNormalizedAt')).not.toBeNull(),
        60_000
      );
    } finally {
      await obliterateMaintenanceQueue();
      await shutdownMaintenanceQueue();
    }
    const kept = said.mock.calls.filter(([text]) => String(text).includes('keeps its old values'));
    expect(kept).toHaveLength(1);
  }, 240_000);

  it('is not held up by a try dated in the future', async () => {
    await setSetting('snapshotNormalizationTries', ['2199-01-01T00:00:00.000Z']);

    expect(await snapshotNormalizationIsDue()).toBe(true);
  });

  it('does not count the tries that came with a restored backup', async () => {
    const old = new Date(Date.now() - 1000).toISOString();
    await setSetting('snapshotNormalizationTries', [old, old]);
    expect(await snapshotNormalizationIsDue()).toBe(false);

    await setSetting('lastRestore', {
      at: new Date().toISOString(),
      backupCreatedAt: old,
      backupVersion: '3.4.1',
      outcome: 'restored',
      reason: null,
      keptDatabase: null,
    });

    expect(await snapshotNormalizationIsDue()).toBe(true);
  });

  it('shares its days with a history fill for a new server between two tries', async () => {
    const server = await recordedHistory(130);
    const before = await recordedDays(server);
    await setSetting('mediaVersionsBackfilledAt', new Date(Date.now() - DAY_MS).toISOString());
    await setSetting('snapshotsNormalizedAt', null);
    skipBatchPauses();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failLibrariesOf(server);
    await processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'));
    vi.restoreAllMocks();
    skipBatchPauses();
    const added = await createTestServer({ type: 'jellyfin' });
    await createTestLibraryItem({ serverId: added.id, fileSize: 7, createdAt: utcDay(120) });

    await dropExpiredLibrarySnapshots();
    await processBackfillLibrarySnapshotsJob(stubJob('backfill_library_snapshots'));

    expect(await recordedDays(server)).toEqual(before);
    const filled = await recordedDays(added.id);
    expect(filled).toHaveLength(120);
    await dropExpiredLibrarySnapshots();

    await processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'));

    expect(await getSetting('snapshotsNormalizedAt')).not.toBeNull();
    expect(await recordedDays(added.id)).toEqual(filled);
    const after = await recordedDays(server);
    expect(after).toHaveLength(before.length);
    const gone = (rows: Record<string, unknown>[]) => rows.filter((r) => r.library_id === 'gone');
    expect(gone(after)).toEqual(gone(before));
  }, 60_000);

  it('leaves the snapshots to a backup without holding up a page', async () => {
    // More recent days than a chunk holds, so that there is one to drop
    await recordedHistory(130, 70);
    await setSetting('mediaVersionsBackfilledAt', new Date(Date.now() - DAY_MS).toISOString());
    await setSetting('snapshotsNormalizedAt', null);
    skipBatchPauses(1000);
    const endBackup = await startBackup();
    const stopReading = readPages('servers', 'library_stats_daily');
    const release = setTimeout(() => void endBackup(), 120_000);

    await expect(
      processNormalizeLibrarySnapshotsJob(stubJob('normalize_library_snapshots'))
    ).rejects.toThrow(LibraryHistoryBusyError);

    clearTimeout(release);
    expect(await stopReading()).toBeLessThan(4000);
    await endBackup();
    expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
  }, 180_000);

  it('does nothing before the version backfill has stamped', async () => {
    await setSetting('mediaVersionsBackfilledAt', null);
    await setSetting('snapshotsNormalizedAt', null);

    const result = await processNormalizeLibrarySnapshotsJob(
      stubJob('normalize_library_snapshots')
    );

    expect(result.success).toBe(true);
    expect(result.message).toContain('nothing to normalize');
    expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
  });
});

async function refreshStatsAggregate(): Promise<void> {
  await db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, NULL)`
  );
}

async function insertSnapshot(serverId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
    VALUES (${serverId}::uuid, 'lib-seed', '2024-03-01T12:00:00Z'::timestamptz, 1, 40)
  `);
}

describe('seedSnapshotsNormalizedAt', () => {
  beforeEach(async () => {
    await setSetting('snapshotsNormalizedAt', null);
    // The database reset truncates library_snapshots but not the aggregate's materialization,
    // which earlier files on this worker may have filled
    await refreshStatsAggregate();
  });

  it('stamps a fresh database at boot', async () => {
    await seedSnapshotsNormalizedAt();

    expect(await getSetting('snapshotsNormalizedAt')).not.toBeNull();
  });

  it('does not stamp items that carry a legacy sentinel and have no snapshots', async () => {
    const server = await createTestServer();
    const item = await createTestLibraryItem({
      serverId: server.id,
      libraryId: 'lib-seed',
      withoutVersion: true,
    });
    await createTestLibraryItemVersion({
      libraryItemId: item.id,
      serverVersionKey: LEGACY_VERSION_SENTINEL,
    });

    await seedSnapshotsNormalizedAt();

    expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
  });

  it('does not stamp when snapshot rows exist', async () => {
    const server = await createTestServer();
    await insertSnapshot(server.id);

    await seedSnapshotsNormalizedAt();

    expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
  });

  it('does not stamp when only aggregate rows remain', async () => {
    const server = await createTestServer();
    await insertSnapshot(server.id);
    await refreshStatsAggregate();
    await db.execute(sql`DELETE FROM library_snapshots`);
    const aggregate = await db.execute(sql`SELECT 1 FROM library_stats_daily`);
    expect(aggregate.rows.length).toBeGreaterThan(0);

    await seedSnapshotsNormalizedAt();

    expect(await getSetting('snapshotsNormalizedAt')).toBeNull();
    await refreshStatsAggregate();
  });

  it('leaves an existing stamp alone', async () => {
    const stamp = '2026-01-01T00:00:00.000Z';
    await setSetting('snapshotsNormalizedAt', stamp);

    await seedSnapshotsNormalizedAt();

    expect(await getSetting('snapshotsNormalizedAt')).toBe(stamp);
  });
});
