/**
 * refreshLibraryAggregates, the only way library_stats_daily is refreshed. A refresh works a day out
 * from its raw snapshots, which are dropped after 90 days, so whatever keeps an older day from
 * having them must keep it from being refreshed, or the day is emptied for good.
 *
 * Run with: pnpm --filter @tracearr/server test:integration libraryAggregateRefresh
 */

import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createRawPgClient, db, setPoolMax } from '../../src/db/client.js';
import { dropExpiredLibrarySnapshots } from '../../src/db/librarySnapshotChunks.js';
import { writeBackStoredDays } from '../../src/db/librarySnapshots.js';
import { runMigrationsGuarded } from '../../src/db/migrationRunner.js';
import {
  holdLibrarySnapshotRetentionOff,
  initLibrarySnapshotsHypertable,
  refreshLibraryAggregates,
  setLibrarySnapshotRetentionScheduled,
  type LibraryRefreshOptions,
} from '../../src/db/timescale.js';
import { seedBuiltinTemplates } from '../../src/services/automations/templates/seeder.js';
import { runDestinationsMigration } from '../../src/services/notifications/destinationsMigration.js';
import {
  asOlderRelease,
  endBackups,
  rawSnapshotsPastRetention,
  readPages,
  recordedDays,
  recordedHistory,
  runCleanupIfOn,
  startBackup,
  utcDay,
  watchLockQueue,
} from './libraryHistoryTestHelpers.js';
import {
  holdTimescaleJobs,
  retentionScheduled,
  setRetentionScheduled,
} from './libraryTrimTestHelpers.js';

const MIGRATIONS_PATH = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
const DAYS = 280;
const dialect = new PgDialect();

const refreshAll = (options: LibraryRefreshOptions = {}) =>
  refreshLibraryAggregates(new Date('-004712-11-24T00:00:00Z'), new Date(), {
    delayBetweenBatches: 0,
    ...options,
  });

/** A trigger that runs the given body for each row of one day written to a table */
async function onRowOf(table: string, column: string, day: Date, body: string): Promise<void> {
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION refuse_day() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.${column} >= '${day.toISOString()}'::timestamptz
          AND NEW.${column} < '${day.toISOString()}'::timestamptz + INTERVAL '1 day' THEN ${body}
        END IF;
        RETURN NEW;
      END $$
    `)
  );
  await db.execute(
    sql.raw(
      `CREATE TRIGGER refuse_day BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_day()`
    )
  );
}

async function storedTable(): Promise<string> {
  const { rows } = await db.execute(sql`
    SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) AS name
    FROM timescaledb_information.continuous_aggregates WHERE view_name = 'library_stats_daily'
  `);
  return (rows[0] as { name: string }).name;
}

holdTimescaleJobs();

beforeEach(async () => {
  await setRetentionScheduled(true);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await endBackups();
  await db.execute(sql`DROP FUNCTION IF EXISTS refuse_day() CASCADE`);
});

describe('refreshLibraryAggregates', { timeout: 120_000 }, () => {
  it('keeps every stored day, whichever of them have raw snapshots, and switches the cleanup back on', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    await writeBackStoredDays(utcDay(DAYS), utcDay(250));
    await writeBackStoredDays(utcDay(140), utcDay(120));

    expect(await refreshAll({ dropExpired: true })).toEqual([]);

    expect(await recordedDays(server)).toEqual(before);
    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await retentionScheduled()).toBe(true);
    await runCleanupIfOn();
    expect(await recordedDays(server)).toEqual(before);
  });

  it.each([
    ['cannot be written back', 150, `RAISE EXCEPTION 'refused';`],
    ['is left out without an error', 150, 'RETURN NULL;'],
    ['has not expired and is left out', 50, 'RETURN NULL;'],
  ])('leaves a stretch as it is when one of its days %s', async (_name, daysAgo, body) => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    const day = utcDay(daysAgo);
    await db.execute(sql`
      DELETE FROM library_snapshots WHERE snapshot_time >= ${day.toISOString()}::timestamptz
        AND snapshot_time < ${utcDay(daysAgo - 1).toISOString()}::timestamptz
    `);
    await onRowOf('library_snapshots', 'snapshot_time', day, body);

    const failed = await refreshAll({ dropExpired: true });

    expect(failed).toHaveLength(1);
    expect(Date.parse(failed[0]?.startDate ?? '')).toBeLessThanOrEqual(day.getTime());
    expect(Date.parse(failed[0]?.endDate ?? '')).toBeGreaterThan(day.getTime());
    expect(await recordedDays(server)).toEqual(before);
    // The caller's raw rows may be all there is of some day, so they stay for a later try
    expect(await retentionScheduled()).toBe(false);
  });

  it('leaves days as they are when an older view lacks a column to write back', async () => {
    const server = await recordedHistory(DAYS);
    await asOlderRelease();
    try {
      const before = await recordedDays(server);

      expect(await refreshAll()).toHaveLength(1);

      expect(await recordedDays(server)).toEqual(before);
    } finally {
      await db.execute(sql`DROP MATERIALIZED VIEW library_stats_daily`);
      await initLibrarySnapshotsHypertable();
    }
  });

  /** Raw rows that say something else than the stored day, as the fill of 3.4.0 wrote for each */
  const contradict = (serverId: string, daysAgo: number, items: number) =>
    db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${serverId}::uuid, 'gone', ${utcDay(daysAgo).toISOString()}::timestamptz, ${items}, 1)
    `);

  it('goes by the stored values of an expired day, and by the raw rows of a later one', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    await contradict(server, 200, 1);
    await contradict(server, 150, 9000);
    await contradict(server, 50, 9000);

    expect(await refreshAll({ dropExpired: true })).toEqual([]);

    const raised = utcDay(50).getTime();
    expect(await recordedDays(server)).toEqual(
      before.map((row) =>
        row.library_id === 'gone' && new Date(String(row.day)).getTime() === raised
          ? { ...row, total_items: 9000 }
          : row
      )
    );
    expect(await retentionScheduled()).toBe(true);
  });

  it.each([
    ['is refused', `RAISE EXCEPTION 'refused'`],
    ['is left out without an error', 'RETURN NULL'],
  ])('keeps the raw rows of such a day when the stored one %s', async (_name, refusal) => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    await contradict(server, 200, 1);
    const body = `IF NEW.library_id = 'gone' THEN ${refusal}; END IF;`;
    await onRowOf('library_snapshots', 'snapshot_time', utcDay(200), body);

    expect(await refreshAll({ dropExpired: true })).toHaveLength(1);

    const { rows } = await db.execute(sql`
      SELECT item_count FROM library_snapshots WHERE snapshot_time = ${utcDay(200).toISOString()}::timestamptz
    `);
    expect(rows).toEqual([{ item_count: 1 }]);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('waits for a backup without piling up raw rows or keeping anyone from the servers', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    const endBackup = await startBackup();
    const stopReading = readPages('servers');
    const stopWatching = watchLockQueue();
    let mostRaw = 0;
    let done = false;
    const counting = (async () => {
      while (!done) {
        mostRaw = Math.max(mostRaw, await rawSnapshotsPastRetention());
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })();

    const refresh = refreshAll({ dropExpired: true });
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const longestInLine = await stopWatching();
    await endBackup();
    const slowest = await stopReading();
    const failed = await refresh;
    done = true;
    await counting;

    expect(failed).toEqual([]);
    expect(slowest).toBeLessThan(4000);
    expect(longestInLine).toBeLessThan(1000);
    expect(mostRaw).toBeLessThanOrEqual(90);
    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('rests no longer between stretches than they took', async () => {
    await recordedHistory(400, 10);
    let rested = 0;
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
      // Above are the limits for an answer, which are cancelled, and a second is for a run of the
      // cleanup to end
      if (ms <= 2000 && ms !== 1000) rested += ms;
      return realSetTimeout(run, ms);
    }) as unknown as typeof setTimeout);
    const startedAt = Date.now();

    await refreshLibraryAggregates(new Date(0), new Date(), { dropExpired: true });

    expect(rested).toBeLessThan((Date.now() - startedAt) * 0.75);
  });

  it('drops no raw snapshot of a day the refresh did not store', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    await onRowOf(await storedTable(), 'day', utcDay(250), 'RETURN NULL;');

    expect(await refreshAll({ dropExpired: true })).toHaveLength(1);

    const { rows } = await db.execute(sql`
      SELECT 1 FROM library_snapshots
      WHERE snapshot_time >= ${utcDay(250).toISOString()}::timestamptz
        AND snapshot_time < ${utcDay(249).toISOString()}::timestamptz
    `);
    expect(rows).toHaveLength(2);
    await db.execute(sql`DROP FUNCTION refuse_day() CASCADE`);
    // TimescaleDB takes the day for stored until something writes to it
    await db.execute(sql`
      UPDATE library_snapshots SET item_count = item_count
      WHERE snapshot_time >= ${utcDay(250).toISOString()}::timestamptz
        AND snapshot_time < ${utcDay(249).toISOString()}::timestamptz
    `);
    expect(await refreshAll({ dropExpired: true })).toEqual([]);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('drops no raw snapshot from before the days it was asked for', async () => {
    const server = await recordedHistory(DAYS);
    await db.execute(sql`
      INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
      VALUES (${server}::uuid, 'never stored', ${utcDay(250).toISOString()}::timestamptz, 1, 1)
    `);

    const failed = await refreshLibraryAggregates(utcDay(200), new Date(), {
      delayBetweenBatches: 0,
      dropExpired: true,
    });

    expect(failed).toEqual([]);
    expect(await rawSnapshotsPastRetention()).toBe(1);
  });

  it('lets nobody drop raw snapshots or switch the cleanup on until it is done', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    const order: string[] = [];
    const others: Promise<unknown>[] = [];
    const onStretch = async () => {
      if (others.length === 0) {
        others.push(
          dropExpiredLibrarySnapshots().then(() => order.push('dropped')),
          refreshAll().then((failed) => order.push(`refreshed again, ${failed.length} failed`))
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await setLibrarySnapshotRetentionScheduled(true);
      expect(await retentionScheduled()).toBe(false);
    };

    expect(await refreshAll({ onStretch })).toEqual([]);
    order.push('refreshed');
    await Promise.all(others);

    expect(order[0]).toBe('refreshed');
    expect(order).toContain('refreshed again, 0 failed');
    expect(await recordedDays(server)).toEqual(before);
  });

  it('does not hold up a start of the server', async () => {
    await recordedHistory(130, 10);
    const cleanup = await holdLibrarySnapshotRetentionOff();
    let started = false;
    const starting = async () => {
      await runMigrationsGuarded(MIGRATIONS_PATH);
      await runDestinationsMigration();
      await seedBuiltinTemplates();
      started = true;
    };
    let start: Promise<void> | undefined;
    try {
      await refreshAll({
        onStretch: async () => {
          if (start) return;
          start = starting();
          start.catch(() => undefined);
          await vi.waitFor(() => expect(started).toBe(true), 8000);
        },
      });
    } finally {
      await cleanup.release();
      await start;
    }
  });

  it('waits for a run of the retention policy that has begun when it switches that off', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    await writeBackStoredDays(utcDay(DAYS), utcDay(200));
    const { rows } = await db.execute(sql`
      SELECT job_id, application_name AS name FROM timescaledb_information.jobs
      WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'
    `);
    const job = rows[0] as { job_id: number; name: string };
    // The scheduler has few workers for all databases of a server, so the run is made here, under
    // the name it gives its own. Held up at its first chunk, it stays in the middle.
    const holder = createRawPgClient('test-holder');
    const policy = createRawPgClient('test-policy');
    await Promise.all([holder.connect(), policy.connect()]);
    let off = false;
    let run: Promise<unknown> | undefined;
    let switched: Promise<unknown> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT count(*) FROM library_snapshots');
      await policy.query(`SET application_name = '${job.name}'`);
      run = policy.query(`CALL run_job(${job.job_id})`).finally(() => policy.end());

      switched = setLibrarySnapshotRetentionScheduled(false).then(() => (off = true));
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(off).toBe(false);
    } finally {
      await holder.end();
      await run;
      await switched;
    }

    expect(await rawSnapshotsPastRetention()).toBe(0);
    expect(await refreshAll()).toEqual([]);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('needs a single connection of the pool at a time', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    setPoolMax(1);
    try {
      expect(await refreshAll({ dropExpired: true })).toEqual([]);
      await dropExpiredLibrarySnapshots();
      expect(await recordedDays(server)).toEqual(before);
    } finally {
      setPoolMax(5);
    }
  });

  it('does not refresh or drop anything once its lock connection has gone', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    const execute = vi.spyOn(db, 'execute');
    let callsWhenGone = Infinity;

    const refresh = refreshAll({
      dropExpired: true,
      pauseWhen: async () => {
        const { rowCount } = await db.execute(sql`
          SELECT pg_terminate_backend(pid) FROM pg_locks
          WHERE locktype = 'advisory'
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `);
        expect(rowCount).toBe(1);
        callsWhenGone = execute.mock.calls.length;
        return false;
      },
    });

    await expect(refresh).rejects.toThrow();
    const after = execute.mock.calls.slice(callsWhenGone);
    const texts = after.map(([query]) => dialect.sqlToQuery(query as SQL).sql);
    expect(texts.filter((text) => /CALL|drop_chunks/.test(text))).toEqual([]);
    expect(await recordedDays(server)).toEqual(before);
  });

  it('notices a connection that died without a word, and Postgres gives its lock up', async () => {
    const server = await recordedHistory(DAYS);
    const before = await recordedDays(server);
    const url = new URL(process.env.DATABASE_URL ?? '');
    const sockets: Socket[] = [];
    let cut = false;
    const proxy = createServer((near) => {
      const far = connect(Number(url.port), url.hostname);
      sockets.push(near, far);
      near.on('data', (data) => cut || far.write(data));
      far.on('data', (data) => cut || near.write(data));
      for (const socket of [near, far]) socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const original = process.env.DATABASE_URL;
    url.hostname = '127.0.0.1';
    const direct = url.port;
    url.port = String((proxy.address() as AddressInfo).port);
    process.env.DATABASE_URL = url.toString();
    url.port = direct;
    let stretches = 0;
    try {
      const refresh = refreshAll({
        dropExpired: true,
        onStretch: async () => {
          process.env.DATABASE_URL = original;
          cut = ++stretches === 2;
        },
      });

      await expect(refresh).rejects.toThrow('did not answer');
      expect(stretches).toBe(2);
      expect(await recordedDays(server)).toEqual(before);
      expect(await refreshAll({ dropExpired: true })).toEqual([]);
      expect(await recordedDays(server)).toEqual(before);
    } finally {
      process.env.DATABASE_URL = original;
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  });
});
