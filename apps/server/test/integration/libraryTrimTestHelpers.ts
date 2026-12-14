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

import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';

async function pauseAllTimescaleJobs(): Promise<void> {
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

export function holdTimescaleJobs(): void {
  beforeAll(pauseAllTimescaleJobs);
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
export function skipBatchPauses(): void {
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) =>
    realSetTimeout(handler, ms === 100 || ms === 2000 ? 0 : ms)) as unknown as typeof setTimeout);
}
