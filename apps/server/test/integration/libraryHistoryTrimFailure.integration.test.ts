/**
 * A trim whose aggregate refresh fails must leave the marker unset, so the next
 * boot queues it again, and must still resume the retention policy it paused.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryHistoryTrimFailure
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { Job } from 'bullmq';
import { sql } from 'drizzle-orm';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import {
  processTrimPreFloorLibraryHistoryJob,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';

vi.mock('../../src/db/timescale.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/timescale.js')>()),
  safeFullRefreshAggregate: async (aggregate: string, start: Date, end: Date) => [
    {
      aggregate,
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      error: new Error('refresh failed'),
    },
  ],
}));

function stubJob(): Job<MaintenanceJobData> {
  return {
    id: `test-trim-failure-${randomUUID()}`,
    token: 'test-token',
    extendLock: async () => {},
    updateProgress: async () => {},
    data: { type: 'trim_pre_floor_library_history', userId: 'system' },
  } as unknown as Job<MaintenanceJobData>;
}

async function pauseAllTimescaleJobs(): Promise<void> {
  await db.execute(sql`
    SELECT alter_job(job_id, scheduled => false)
    FROM timescaledb_information.jobs
    WHERE hypertable_name IS NOT NULL
  `);
}

// The drop loop pauses 100 ms per 30-day window, about 550 windows from 1970,
// and the refresh pauses 2 s between batches; the pauses are not under test
function skipBatchPauses(): void {
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) =>
    realSetTimeout(handler, ms === 100 || ms === 2000 ? 0 : ms)) as unknown as typeof setTimeout);
}

beforeAll(pauseAllTimescaleJobs);
afterAll(pauseAllTimescaleJobs);

describe('processTrimPreFloorLibraryHistoryJob when a refresh fails', () => {
  it('reports failure, leaves the marker unset and resumes retention', async () => {
    const server = await createTestServer();
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${server.id}::uuid, 'lib-trim', '1970-01-01T12:00:00Z'::timestamptz, 1, 40)
    `);
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();

    const result = await processTrimPreFloorLibraryHistoryJob(stubJob());

    expect(result.success).toBe(false);
    expect(await getSetting('libraryHistoryFlooredAt')).toBeNull();
    const retention = await db.execute(sql`
      SELECT scheduled FROM timescaledb_information.jobs
      WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
    `);
    expect(retention.rows).toEqual([{ scheduled: true }]);
  });
});
