/**
 * The views of plays only read raw plays newer than what they have stored, and their refresh
 * policies only look back a week. A day that a full refresh did not store is therefore in no
 * statistic, though the plays are all there. A rebuild must not leave such days without a word, and
 * a start finds and fills those an earlier version left.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playHistoryKept
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { Redis } from 'ioredis';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import {
  AGGREGATE_SCHEMA_VERSION,
  getBackfillMarker,
  initTimescaleDB,
  playHistoryGaps,
  rebuildTimescaleViews,
  runAggregateBackfill,
} from '../../src/db/timescale.js';
import {
  acquireHeavyOpsLock,
  initHeavyOpsLock,
  releaseHeavyOpsLock,
} from '../../src/jobs/heavyOpsLock.js';
import {
  enqueuePlayHistoryRefillIfNeeded,
  getAllActiveMaintenanceJobs,
  initMaintenanceQueue,
  obliterateMaintenanceQueue,
  processRebuildTimescaleViewsJob,
  shutdownMaintenanceQueue,
  startMaintenanceWorker,
  type MaintenanceJobData,
} from '../../src/jobs/maintenanceQueue.js';
import { setSetting } from '../../src/services/settings.js';
import { utcDay } from './libraryHistoryTestHelpers.js';
import { holdTimescaleJobs, skipBatchPauses } from './libraryTrimTestHelpers.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6380';
const DAY_MS = 86_400_000;
const VIEW = 'daily_content_engagement';
const AGES = Array.from({ length: 30 }, (_, i) => 1 + i * 10);
const dialect = new PgDialect();

const rebuild = () =>
  processRebuildTimescaleViewsJob({
    id: `test-${randomUUID()}`,
    token: 'test-token',
    data: { type: 'rebuild_timescale_views', userId: 'test-owner' },
    updateProgress: async () => undefined,
    extendLock: async () => 1,
  } as unknown as Job<MaintenanceJobData>);

async function plays(ages: number[]): Promise<(startedAt: Date) => Promise<unknown>> {
  const server = await createTestServer();
  const user = await createTestUser();
  const { id: serverUserId } = await createTestServerUser({ serverId: server.id, userId: user.id });
  const play = (startedAt: Date) =>
    createTestSession({
      serverId: server.id,
      serverUserId,
      mediaType: 'movie',
      startedAt,
      durationMs: 600_000,
      totalDurationMs: 7_200_000,
    });
  for (const age of ages) await play(new Date(utcDay(age).getTime() + 3_600_000));
  return play;
}

const refresh = (from: Date | null, to: Date) =>
  db.execute(
    sql`CALL refresh_continuous_aggregate(${VIEW}::regclass, ${from?.toISOString() ?? null}::timestamptz, ${to.toISOString()}::timestamptz)`
  );

/** What the policy does every hour */
const policyRun = () => refresh(utcDay(7), utcDay(0));

async function daysInView(): Promise<number> {
  const { rows } = await db.execute(
    sql`SELECT count(DISTINCT day)::int AS days FROM ${sql.identifier(VIEW)}`
  );
  return (rows[0] as { days: number }).days;
}

const refreshAll = async () => {
  for (const { view_name } of (
    await db.execute(
      sql`SELECT view_name FROM timescaledb_information.continuous_aggregates WHERE hypertable_name = 'sessions'`
    )
  ).rows as { view_name: string }[]) {
    await db.execute(
      sql`CALL refresh_continuous_aggregate(${view_name}::regclass, NULL, ${utcDay(0).toISOString()}::timestamptz)`
    );
  }
};

/** Leaves the views as a rebuild of 3.4.0 did whose full refresh was refused: a week, no marker */
async function cutToLastWeek(): Promise<void> {
  await rebuildTimescaleViews({ fullRefresh: false });
  await policyRun();
  await forgetState();
}

async function forgetState(): Promise<void> {
  await db.execute(
    sql`DELETE FROM timescale_metadata WHERE key IN ('aggregate_backfill_pending', 'play_history_gaps_left')`
  );
}

/** Fails refreshes of the view as TimescaleDB does while another one has the same days */
function refuseRefreshes(times: number): void {
  const execute = db.execute.bind(db);
  let left = times;
  vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    if (left > 0 && text.includes('CALL refresh_cont') && params.includes(VIEW)) {
      left--;
      await execute(
        sql`CALL refresh_continuous_aggregate(${VIEW}::regclass, ${utcDay(7).toISOString()}::timestamptz, ${utcDay(0).toISOString()}::timestamptz)`
      );
      throw new Error('Failed query', {
        cause: Object.assign(new Error('due to a concurrent refresh'), { code: '55P03' }),
      });
    }
    return execute(query);
  }) as unknown as typeof db.execute);
}

holdTimescaleJobs();

beforeEach(async () => {
  await db.execute(sql`
    INSERT INTO timescale_metadata (key, value) VALUES ('aggregate_schema_version', ${String(AGGREGATE_SCHEMA_VERSION)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
  `);
  await forgetState();
  await refreshAll();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe('a rebuild of the views', { timeout: 120_000 }, () => {
  it('stores every day though another refresh is in its way at first', async () => {
    await plays(AGES);
    skipBatchPauses(3000);
    refuseRefreshes(3);

    expect(await rebuild()).toMatchObject({ success: true });

    expect(await daysInView()).toBe(AGES.length);
    expect(await getBackfillMarker()).toBeNull();
  });

  it('fails and leaves the rest to the next start when that does not end', async () => {
    await plays(AGES);
    skipBatchPauses(3000);
    refuseRefreshes(Infinity);

    await expect(rebuild()).rejects.toThrow(VIEW);

    vi.restoreAllMocks();
    skipBatchPauses();
    const { backfillPending } = await initTimescaleDB();
    expect(backfillPending).toBeDefined();
    await runAggregateBackfill(AGGREGATE_SCHEMA_VERSION, { initialDelayMs: 500 });
    expect(await daysInView()).toBe(AGES.length);
  });

  it('is done before its own refresh policies begin', async () => {
    await plays(AGES);

    await rebuild();

    const { rows } = await db.execute(sql`
      SELECT count(*)::int AS policies, min(next_start) > now() + INTERVAL '50 minutes' AS later
      FROM timescaledb_information.jobs
      WHERE proc_name = 'policy_refresh_continuous_aggregate' AND scheduled
    `);
    expect(rows).toEqual([{ policies: 5, later: true }]);
  });

  it('leaves today to the raw plays, so that one begun after it counts', async () => {
    const play = await plays([...AGES, 0]);

    await rebuild();

    await play(new Date());
    const { rows } = await db.execute(sql`
      SELECT sum(total_session_count)::int AS plays FROM ${sql.identifier(VIEW)} WHERE day >= ${utcDay(0).toISOString()}::timestamptz
    `);
    expect(rows).toEqual([{ plays: 2 }]);
  });
});

describe('days of plays that a view lacks', { timeout: 120_000 }, () => {
  let redis: Redis;

  beforeEach(async () => {
    redis = new Redis(REDIS_URL);
    await initHeavyOpsLock(redis);
    initMaintenanceQueue(REDIS_URL);
    await obliterateMaintenanceQueue();
    await setSetting('aggregatesBehind', null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await shutdownMaintenanceQueue();
    await redis.quit();
  });

  const refill = async () => {
    startMaintenanceWorker();
    await vi.waitFor(async () => expect(await getAllActiveMaintenanceJobs()).toEqual([]), {
      timeout: 60_000,
      interval: 100,
    });
  };

  // A finished job sets off others, and the answer is 'later' while one of them runs
  const answer = () =>
    vi.waitFor(async () => {
      const outcome = await enqueuePlayHistoryRefillIfNeeded();
      expect(outcome).not.toBe('later');
      return outcome;
    }, 30_000);

  it('are filled a minute after a start when a refused refresh had cut it to the last week', async () => {
    await plays(AGES);
    await cutToLastWeek();
    expect(await daysInView()).toBe(1);
    // Only the minute after the start goes by at once
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
      realSetTimeout(run, ms === 60_000 ? 0 : ms)) as unknown as typeof setTimeout);

    startMaintenanceWorker();

    await vi.waitFor(async () => expect(await daysInView()).toBe(AGES.length), {
      timeout: 60_000,
      interval: 100,
    });
    expect(await answer()).toBe('nothing');
  });

  it('are filled when they came late, as with an import whose refresh failed', async () => {
    const play = await plays(AGES);
    await refreshAll();
    await play(new Date(utcDay(205).getTime() + 3_600_000));
    await policyRun();
    expect(await daysInView()).toBe(AGES.length);

    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('queued');
    await refill();

    expect(await daysInView()).toBe(AGES.length + 1);
  });

  it.each([
    ['every day is stored', AGES],
    ['there are no plays', []],
    ['the first play is younger than a week', [2, 4]],
  ])('are none when %s', async (_name, ages) => {
    await plays(ages);
    await refreshAll();
    await policyRun();
    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('nothing');

    await cutToLastWeek();
    if (ages.length < AGES.length) {
      expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('nothing');
    }
  });

  it('are left alone once a refill that reported no failure did not help', async () => {
    const play = await plays(AGES);
    await cutToLastWeek();
    const execute = db.execute.bind(db);
    const helpless = vi
      .spyOn(db, 'execute')
      .mockImplementation((async (query: SQL) =>
        dialect.sqlToQuery(query).sql.includes('CALL refresh_cont')
          ? { rows: [] }
          : execute(query)) as unknown as typeof db.execute);
    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('queued');
    await refill();
    helpless.mockRestore();
    expect(await daysInView()).toBe(1);

    expect(await answer()).toBe('nothing');

    // Another gap is a reason to try again
    await refreshAll();
    await play(new Date(utcDay(205).getTime() + 3_600_000));
    await policyRun();
    expect(await answer()).toBe('queued');
  });

  it('wait for a restore, a rebuild or an import that is not done', async () => {
    await plays(AGES);
    await cutToLastWeek();

    await setSetting('aggregatesBehind', { plays: {}, library: null });
    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('later');
    await setSetting('aggregatesBehind', null);

    await db.execute(sql`
      INSERT INTO timescale_metadata (key, value) VALUES ('aggregate_backfill_pending',
        ${JSON.stringify({ targetVersion: AGGREGATE_SCHEMA_VERSION, startedAt: new Date(Date.now() - DAY_MS).toISOString() })})
    `);
    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('later');
    await forgetState();

    await acquireHeavyOpsLock('import', 'test-import', 'an import', randomUUID());
    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('later');
    await releaseHeavyOpsLock('test-import');

    expect(await enqueuePlayHistoryRefillIfNeeded()).toBe('queued');
  });

  it('are none when TimescaleDB does not tell', async () => {
    await plays(AGES);
    await cutToLastWeek();
    const execute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation((async (query: SQL) => {
      if (dialect.sqlToQuery(query).sql.includes('invalidation_log')) {
        throw new Error('relation does not exist');
      }
      return execute(query);
    }) as unknown as typeof db.execute);

    expect(await playHistoryGaps()).toEqual([]);
  });
});
