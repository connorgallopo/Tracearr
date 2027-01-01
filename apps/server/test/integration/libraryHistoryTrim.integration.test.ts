/**
 * One-time trim of library history before the 2015 date floor.
 *
 * Installs that synced items dated 1970 hold raw snapshot chunks and aggregate
 * rows back to 1970. The trim drops everything before 2015-01-01 and must
 * leave every aggregate row from 2015 on exactly as it was.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryHistoryTrim
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { dropChunksInWindows } from '../../src/db/librarySnapshotChunks.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import { LIBRARY_DATE_FLOOR } from '../../src/utils/libraryDates.js';
import {
  enqueueLibraryHistoryTrimIfNeeded,
  initMaintenanceQueue,
  obliterateMaintenanceQueue,
  processTrimPreFloorLibraryHistoryJob,
  shutdownMaintenanceQueue,
} from '../../src/jobs/maintenanceQueue.js';
// After maintenanceQueue: the two queues import each other, and loading this
// one first hands maintenanceQueue the unmocked module
import { invalidateLibraryCaches } from '../../src/jobs/librarySyncQueue.js';
import { endBackups, readPages, startBackup } from './libraryHistoryTestHelpers.js';
import {
  beforeEachStatement,
  holdTimescaleJobs,
  retentionScheduled,
  setRetentionScheduled,
  skipBatchPauses,
  stubJob,
} from './libraryTrimTestHelpers.js';

vi.mock('../../src/jobs/librarySyncQueue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/jobs/librarySyncQueue.js')>()),
  invalidateLibraryCaches: vi.fn(),
}));

const AGGREGATES = ['library_stats_daily', 'content_quality_daily'] as const;
const DAY_MS = 86_400_000;

/** YYYY-MM-DD of the UTC day this many days before today. */
function utcDaysAgo(days: number): string {
  return new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

async function insertSnapshot(serverId: string, day: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
    VALUES (${serverId}::uuid, 'lib-trim', ${`${day}T12:00:00Z`}::timestamptz, 1, 40)
  `);
}

async function refreshAggregates(): Promise<void> {
  for (const name of AGGREGATES) {
    await db.execute(sql`CALL refresh_continuous_aggregate(${name}::regclass, NULL, NULL)`);
  }
}

async function postFloorHash(name: string, serverId: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS hash
    FROM ${sql.identifier(name)} t
    WHERE server_id = ${serverId}::uuid AND day >= '2015-01-01'
  `);
  return (result.rows[0] as { hash: string | null }).hash;
}

async function preFloorRows(name: string, serverId: string): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS c FROM ${sql.identifier(name)}
    WHERE server_id = ${serverId}::uuid AND day < '2015-01-01'
  `);
  return (result.rows[0] as { c: number }).c;
}

async function clearPreFloorHistory(): Promise<void> {
  // Earlier files on this worker can leave pre-2015 chunks and aggregate rows behind
  for (const name of ['library_snapshots', ...AGGREGATES]) {
    await db.execute(
      sql`SELECT drop_chunks(${name}::regclass, older_than => '2015-01-01'::timestamptz)`
    );
  }
  await refreshAggregates();
  await setSetting('libraryHistoryFlooredAt', null);
}

holdTimescaleJobs();
afterEach(endBackups);

describe('processTrimPreFloorLibraryHistoryJob', () => {
  it('drops history before 2015 and raw snapshots past retention, leaving later aggregate rows untouched', async () => {
    const server = await createTestServer();
    const days = [
      '1970-01-01',
      '1970-01-02',
      '1970-01-03',
      '2014-12-28',
      '2014-12-29',
      '2014-12-30',
      '2014-12-31',
      '2015-01-01',
      '2015-01-02',
      '2015-01-03',
      '2015-01-04',
      '2016-06-01',
      utcDaysAgo(91),
      utcDaysAgo(89),
    ];
    for (const day of days) await insertSnapshot(server.id, day);
    await refreshAggregates();
    const before = await Promise.all(AGGREGATES.map((name) => postFloorHash(name, server.id)));
    expect(before.every((hash) => hash !== null)).toBe(true);
    // Without raw rows behind them, any re-materialization of these days changes the hash
    await db.execute(sql`
      SELECT drop_chunks('library_snapshots',
        older_than => '2015-01-05'::timestamptz, newer_than => '2015-01-01'::timestamptz)
    `);
    await setRetentionScheduled(false);
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(result.success).toBe(true);
    const pastRetention = await db.execute(
      sql`SELECT show_chunks('library_snapshots', older_than => ${`${utcDaysAgo(90)}T00:00:00Z`}::timestamptz)`
    );
    expect(pastRetention.rows).toHaveLength(0);
    const withinRetention = await db.execute(sql`
      SELECT 1 FROM library_snapshots
      WHERE snapshot_time >= ${`${utcDaysAgo(89)}T00:00:00Z`}::timestamptz
        AND snapshot_time < ${`${utcDaysAgo(88)}T00:00:00Z`}::timestamptz
    `);
    expect(withinRetention.rows).toHaveLength(1);
    for (const name of AGGREGATES) {
      expect(await preFloorRows(name, server.id)).toBe(0);
    }
    const after = await Promise.all(AGGREGATES.map((name) => postFloorHash(name, server.id)));
    expect(after).toEqual(before);
    expect(await retentionScheduled()).toBe(true);
    expect(invalidateLibraryCaches).toHaveBeenCalledOnce();
    const stamp = await getSetting('libraryHistoryFlooredAt');
    expect(stamp).not.toBeNull();

    const again = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );
    expect(again.success).toBe(true);
    expect(again.message).toContain('already');
    expect(await getSetting('libraryHistoryFlooredAt')).toBe(stamp);
  });

  it('drops aggregate chunks before 2015 a window at a time', async () => {
    const server = await createTestServer();
    // Aggregate chunks spread over several windows
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      SELECT ${server.id}::uuid, 'lib-trim', day + INTERVAL '12 hours', 1, 40
      FROM generate_series('1970-01-01'::timestamptz, '1975-12-31'::timestamptz, INTERVAL '30 days') AS day
    `);
    await insertSnapshot(server.id, '2014-12-28');
    await refreshAggregates();
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();
    const drops: unknown[] = [];
    beforeEachStatement((text, params) => {
      if (text.includes('drop_chunks')) drops.push(params[0]);
    });

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(result.success).toBe(true);
    for (const name of AGGREGATES) {
      expect(drops.filter((relation) => relation === name).length).toBeGreaterThan(1);
      const left = await db.execute(
        sql`SELECT show_chunks(${name}::regclass, older_than => '2015-01-01'::timestamptz)`
      );
      expect(left.rows).toHaveLength(0);
      expect(await preFloorRows(name, server.id)).toBe(0);
    }
  });

  it('fails without stamping when history before 2015 is still there after its steps', async () => {
    const server = await createTestServer();
    await insertSnapshot(server.id, '2014-12-28');
    await refreshAggregates();
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();
    // A refresh that reports success but leaves the pre-floor rows in place
    const dialect = new PgDialect();
    const realExecute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation(((query: SQL) =>
      dialect.sqlToQuery(query).sql.includes('refresh_continuous_aggregate')
        ? Promise.resolve({ rows: [], rowCount: 0 })
        : realExecute(query)) as typeof db.execute);

    try {
      const result = await processTrimPreFloorLibraryHistoryJob(
        stubJob('trim_pre_floor_library_history')
      );

      expect(result.success).toBe(false);
      expect(result.message).toContain('remains');
      expect(await getSetting('libraryHistoryFlooredAt')).toBeNull();
      expect(await retentionScheduled()).toBe(true);
    } finally {
      vi.mocked(db.execute).mockRestore();
      await clearPreFloorHistory();
    }
  });

  it('waits for a backup to be done with the views without holding up a page', async () => {
    const server = await createTestServer();
    await insertSnapshot(server.id, '1970-01-01');
    await refreshAggregates();
    await db.execute(
      sql`SELECT drop_chunks('library_snapshots', older_than => '2015-01-01'::timestamptz)`
    );
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();
    const endBackup = await startBackup();
    const stopReading = readPages('library_stats_daily', 'content_quality_daily');
    setTimeout(() => void endBackup(), 8000);

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(await stopReading()).toBeLessThan(4000);
    expect(result).toMatchObject({ success: true, errors: 0 });
    expect(await getSetting('libraryHistoryFlooredAt')).not.toBeNull();
  });

  it('resumes retention when the history is already trimmed', async () => {
    await setSetting('libraryHistoryFlooredAt', new Date().toISOString());
    await setRetentionScheduled(false);

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(result.message).toContain('already');
    expect(await retentionScheduled()).toBe(true);
  });
});

describe('dropChunksInWindows', () => {
  it('drops every chunk in range when the process timezone has daylight saving', async () => {
    const server = await createTestServer();
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      SELECT ${server.id}::uuid, 'lib-dst', day + INTERVAL '12 hours', 1, 40
      FROM generate_series('2014-01-01'::timestamptz, '2014-12-31'::timestamptz, INTERVAL '1 day') AS day
    `);
    skipBatchPauses();
    const originalTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      await dropChunksInWindows(
        'library_snapshots',
        30,
        new Date('2014-01-01T00:00:00Z'),
        LIBRARY_DATE_FLOOR
      );
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }

    const left = await db.execute(sql`
      SELECT show_chunks('library_snapshots',
        older_than => '2015-01-01'::timestamptz, newer_than => '2014-01-01'::timestamptz)
    `);
    expect(left.rows).toHaveLength(0);
  });

  it('drops every chunk before the end bound when chunk intervals differ', async () => {
    await db.execute(sql`CREATE TABLE trim_probe (t timestamptz NOT NULL, v int)`);
    try {
      await db.execute(
        sql`SELECT create_hypertable('trim_probe', 't', chunk_time_interval => INTERVAL '1 day')`
      );
      await db.execute(sql`
        INSERT INTO trim_probe
        SELECT day + INTERVAL '12 hours', 1
        FROM generate_series('2014-01-01'::timestamptz, '2014-03-31'::timestamptz, INTERVAL '1 day') AS day
      `);
      await db.execute(sql`SELECT set_chunk_time_interval('trim_probe', INTERVAL '7 days')`);
      await db.execute(sql`
        INSERT INTO trim_probe
        SELECT day + INTERVAL '12 hours', 1
        FROM generate_series('2014-04-01'::timestamptz, '2014-12-31'::timestamptz, INTERVAL '1 day') AS day
      `);
      skipBatchPauses();

      await dropChunksInWindows(
        'trim_probe',
        30,
        new Date('2014-01-01T00:00:00Z'),
        LIBRARY_DATE_FLOOR
      );

      const left = await db.execute(
        sql`SELECT show_chunks('trim_probe', older_than => '2015-01-01'::timestamptz)`
      );
      expect(left.rows).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TABLE trim_probe`);
    }
  });
});

describe('enqueueLibraryHistoryTrimIfNeeded', () => {
  it('stamps a database with no history before 2015 instead of queueing', async () => {
    await clearPreFloorHistory();
    const server = await createTestServer();
    await insertSnapshot(server.id, '2020-06-01');
    await refreshAggregates();

    expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(false);
    expect(await getSetting('libraryHistoryFlooredAt')).not.toBeNull();
  });

  it('resumes retention left paused by a trim that stopped after its drops', async () => {
    await clearPreFloorHistory();
    await setRetentionScheduled(false);
    initMaintenanceQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    try {
      // Through the queue, where nothing else can be working from the raw snapshots
      expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(true);
    } finally {
      await obliterateMaintenanceQueue();
      await shutdownMaintenanceQueue();
    }
    expect(await getSetting('libraryHistoryFlooredAt')).not.toBeNull();

    await processTrimPreFloorLibraryHistoryJob(stubJob('trim_pre_floor_library_history'));
    expect(await retentionScheduled()).toBe(true);
  });

  it('pauses retention before queueing the trim', async () => {
    await clearPreFloorHistory();
    const server = await createTestServer();
    await insertSnapshot(server.id, '1970-01-01');
    initMaintenanceQueue(process.env.REDIS_URL ?? 'redis://localhost:6380');
    try {
      await setRetentionScheduled(true);

      expect(await enqueueLibraryHistoryTrimIfNeeded()).toBe(true);
      expect(await retentionScheduled()).toBe(false);
    } finally {
      await obliterateMaintenanceQueue();
      await shutdownMaintenanceQueue();
      await clearPreFloorHistory();
    }
  });
});
