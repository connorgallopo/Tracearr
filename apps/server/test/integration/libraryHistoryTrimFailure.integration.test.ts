/**
 * A trim whose aggregate refresh or aggregate drop fails must leave the marker
 * unset, so the next boot queues it again, and must still resume the retention
 * policy it paused.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryHistoryTrimFailure
 */

import { describe, it, expect, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import { processTrimPreFloorLibraryHistoryJob } from '../../src/jobs/maintenanceQueue.js';
import {
  beforeEachStatement,
  holdTimescaleJobs,
  retentionScheduled,
  skipBatchPauses,
  stubJob,
} from './libraryTrimTestHelpers.js';

vi.mock('../../src/db/timescale.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/timescale.js')>()),
  refreshLibraryAggregates: async (start: Date, end: Date) => [
    {
      aggregate: 'library_stats_daily',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      error: new Error('refresh failed'),
    },
  ],
}));

holdTimescaleJobs();

describe('processTrimPreFloorLibraryHistoryJob when a refresh fails', () => {
  it('reports failure, leaves the marker unset and resumes retention', async () => {
    const server = await createTestServer();
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${server.id}::uuid, 'lib-trim', '1970-01-01T12:00:00Z'::timestamptz, 1, 40)
    `);
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(result.success).toBe(false);
    expect(await getSetting('libraryHistoryFlooredAt')).toBeNull();
    expect(await retentionScheduled()).toBe(true);
  });
});

describe('processTrimPreFloorLibraryHistoryJob when an aggregate drop fails', () => {
  it('counts the failed window as a drop error instead of throwing', async () => {
    const server = await createTestServer();
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${server.id}::uuid, 'lib-trim', '1970-01-01T12:00:00Z'::timestamptz, 1, 40)
    `);
    await db.execute(
      sql`CALL refresh_continuous_aggregate('library_stats_daily'::regclass, NULL, NULL)`
    );
    await setSetting('libraryHistoryFlooredAt', null);
    skipBatchPauses();
    let failed = false;
    beforeEachStatement((text, params) => {
      if (!failed && text.includes('drop_chunks') && params.includes('library_stats_daily')) {
        failed = true;
        throw new Error('out of shared memory');
      }
    });

    const result = await processTrimPreFloorLibraryHistoryJob(
      stubJob('trim_pre_floor_library_history')
    );

    expect(failed).toBe(true);
    expect(result.success).toBe(false);
    expect(result.message).toContain('1 drop error(s)');
    expect(await getSetting('libraryHistoryFlooredAt')).toBeNull();
    expect(await retentionScheduled()).toBe(true);
  });
});
