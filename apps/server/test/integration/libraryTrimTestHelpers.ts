/**
 * TimescaleDB job handling shared by the library history trim suites.
 *
 * The trim resumes the library_snapshots retention policy. In a worker database
 * copied from the template that policy's next_start is already past, so once
 * scheduled it runs within about a minute and drops raw chunks a later test
 * just inserted. alter_job(scheduled => true) keeps an existing next_start, so
 * pushing next_start far out lets the tests assert the scheduled flag while the
 * policy never runs.
 */

import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '../../src/db/client.js';
import type { MaintenanceJobData } from '../../src/jobs/maintenanceQueue.js';

export async function pauseAllTimescaleJobs(): Promise<void> {
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => false)
    FROM timescaledb_information.jobs
    WHERE hypertable_name IS NOT NULL
  `);
}

async function holdLibraryRetention(): Promise<void> {
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => false, next_start => now() + INTERVAL '100 years')
    FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
}

/** One that an earlier file on this worker left behind is finished first by whatever a test runs */
async function forgetUnfinishedRebuild(): Promise<void> {
  await db.execute(sql`DROP MATERIALIZED VIEW IF EXISTS library_stats_daily_next CASCADE`);
  await db.execute(sql`DELETE FROM timescale_metadata WHERE key = 'aggregate_backfill_pending'`);
}

export function holdTimescaleJobs(): void {
  beforeAll(pauseAllTimescaleJobs);
  beforeAll(forgetUnfinishedRebuild);
  beforeEach(holdLibraryRetention);
  // Later files on this worker must not inherit a scheduled policy
  afterEach(holdLibraryRetention);
  afterAll(pauseAllTimescaleJobs);
}

export async function setRetentionScheduled(scheduled: boolean): Promise<void> {
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => ${scheduled})
    FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
}

export async function retentionScheduled(): Promise<boolean | undefined> {
  const result = await db.execute(sql`
    SELECT scheduled FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
  `);
  return (result.rows[0] as { scheduled: boolean } | undefined)?.scheduled;
}

// The drop loop pauses 100 ms per 30-day window, about 550 windows from 1970,
// and the refresh pauses 2 s between batches; the pauses are not under test
export function skipBatchPauses(...others: number[]): void {
  const skipped = [100, 2000, ...others];
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) =>
    realSetTimeout(
      handler,
      ms !== undefined && skipped.includes(ms) ? 0 : ms
    )) as unknown as typeof setTimeout);
}

/** Calls `before` ahead of every statement, in a transaction or not; what it throws, that fails with */
export function beforeEachStatement(before: (text: string, params: unknown[]) => void): void {
  const dialect = new PgDialect();
  const watched = <T extends Pick<typeof db, 'execute'>>(executor: T): T['execute'] => {
    const execute = executor.execute.bind(executor);
    return (async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      before(text, params);
      return execute(query);
    }) as unknown as T['execute'];
  };
  const transaction = db.transaction.bind(db);
  const execute = watched(db);
  vi.spyOn(db, 'execute').mockImplementation(execute);
  vi.spyOn(db, 'transaction').mockImplementation(((run: Parameters<typeof db.transaction>[0]) =>
    transaction((tx) => {
      tx.execute = watched(tx);
      return run(tx);
    })) as typeof db.transaction);
}

/** A job as the worker hands it over, for a processor that is called without a queue. */
export function stubJob(
  type: MaintenanceJobData['type'],
  data: Partial<MaintenanceJobData> = {}
): Job<MaintenanceJobData> {
  return {
    id: `test-${randomUUID()}`,
    token: 'test-token',
    data: { type, userId: 'system', ...data },
    updateProgress: async () => undefined,
    extendLock: async () => 1,
  } as unknown as Job<MaintenanceJobData>;
}
