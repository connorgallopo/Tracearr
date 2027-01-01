/**
 * The repair drops a compressed chunk of raw library snapshots that nothing can read any more. The
 * hourly refresh works the last week out from raw rows, so a day whose rows went with the chunk has
 * to have the stored one in their place from the same moment on, or the refresh empties it.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryChunkRepair
 */

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import {
  processRepairCorruptedChunksJob,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import {
  endBackups,
  readPages,
  recordedDays,
  recordedHistory,
  startBackup,
  utcDay,
} from './libraryHistoryTestHelpers.js';
import { beforeEachStatement, holdTimescaleJobs } from './libraryTrimTestHelpers.js';

const BROKEN_DAY = 5;

const repair = () =>
  processRepairCorruptedChunksJob({
    id: `test-${randomUUID()}`,
    token: 'test-token',
    data: { type: 'repair_corrupted_chunks', userId: 'test-owner' },
    updateProgress: async () => undefined,
    extendLock: async () => 1,
  } as unknown as Job<MaintenanceJobData>);

/** Compresses the raw chunk that holds one day, which then can be neither read nor decompressed */
async function breakChunk(onStatement: (text: string) => void = () => undefined): Promise<void> {
  const { rows } = await db.execute(sql`
    SELECT compress_chunk(format('%I.%I', chunk_schema, chunk_name)::regclass)::text AS chunk
    FROM timescaledb_information.chunks
    WHERE hypertable_name = 'library_snapshots'
      AND range_start <= ${utcDay(BROKEN_DAY).toISOString()}::timestamptz
      AND range_end > ${utcDay(BROKEN_DAY).toISOString()}::timestamptz
  `);
  expect(rows).toHaveLength(1);
  const { chunk } = rows[0] as { chunk: string };
  beforeEachStatement((text) => {
    if (text.includes(`SELECT 1 FROM ${chunk} `))
      throw new Error('pg_attribute catalog is missing');
    if (text.includes(`decompress_chunk('${chunk}')`)) throw new Error('chunk is broken');
    onStatement(text);
  });
}

/** The raw rows of that day, by the time of day they were taken at */
async function rawTimes(): Promise<unknown[]> {
  const { rows } = await db.execute(sql`
    SELECT to_char(snapshot_time AT TIME ZONE 'UTC', 'HH24:MI:SS') AS time FROM library_snapshots
    WHERE snapshot_time >= ${utcDay(BROKEN_DAY).toISOString()}::timestamptz
      AND snapshot_time < ${utcDay(BROKEN_DAY - 1).toISOString()}::timestamptz
  `);
  return rows.map(({ time }) => time);
}

const hourlyRefresh = () =>
  db.execute(
    sql`CALL refresh_continuous_aggregate('library_stats_daily', now() - INTERVAL '7 days', now() - INTERVAL '1 hour')`
  );

holdTimescaleJobs();

afterEach(async () => {
  vi.restoreAllMocks();
  await endBackups();
});

describe('the repair of a raw snapshot chunk that cannot be read', { timeout: 60_000 }, () => {
  it('keeps the day it held through the next refresh', async () => {
    const server = await recordedHistory(100, 10);
    const before = await recordedDays(server);
    await breakChunk();

    expect(await repair()).toMatchObject({ success: true, updated: 1, errors: 0 });

    vi.restoreAllMocks();
    expect(await rawTimes()).toEqual(['23:59:59', '23:59:59']);
    await hourlyRefresh();
    expect(await recordedDays(server)).toEqual(before);
  });

  it.each([
    ['the stored day cannot be written back', false],
    ['the process dies right after the drop', true],
  ])('leaves the chunk where it is when %s', async (_name, dies) => {
    const server = await recordedHistory(100, 10);
    const before = await recordedDays(server);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let failed = false;
    await breakChunk((text) => {
      // Postgres rolls back by itself when the connection of a dead process closes
      if (text === 'rollback') return;
      if (/INSERT INTO library_snapshots/.test(text)) failed = true;
      else if (!dies) return;
      if (failed) throw new Error('refused');
    });

    expect(await repair()).toMatchObject({ success: false, errors: 1 });

    expect(failed).toBe(true);
    vi.restoreAllMocks();
    expect(await rawTimes()).toEqual(['03:00:00', '03:00:00']);
    await hourlyRefresh();
    expect(await recordedDays(server)).toEqual(before);
  });

  it('waits for a backup without holding up a page', async () => {
    await recordedHistory(100, 10);
    await breakChunk();
    const endBackup = await startBackup();
    const stopReading = readPages('servers', 'library_stats_daily');
    setTimeout(() => void endBackup(), 6000);

    expect(await repair()).toMatchObject({ success: true, updated: 1 });

    expect(await stopReading()).toBeLessThan(4000);
  });
});
