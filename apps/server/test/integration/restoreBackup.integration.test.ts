/**
 * What is in a backup, and what restoring an old or a foreign one does to it.
 */

import { readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupMetadata } from '@tracearr/shared';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-restore-backup-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
}));

import { ADVISORY_LOCKS } from '../../src/db/advisoryLocks.js';
import { initTimescaleDB, LibraryHistoryBusyError } from '../../src/db/timescale.js';
import { getHeavyOpsStatus, initHeavyOpsLock } from '../../src/jobs/heavyOpsLock.js';
import { closeAuth } from '../../src/lib/auth.js';
import { getRedis } from '../../src/lib/redisShared.js';
import { runStart, stopRecoveryLoop } from '../../src/lib/startSequence.js';
import { setRestoreProgress, setServerMode } from '../../src/serverState.js';
import { createBackup } from '../../src/services/backup.js';
import { catchUpAggregates, checkRestore, loadBeside } from '../../src/services/restoreDatabase.js';
import { orchestrateRestore, resumeRestore } from '../../src/services/restoreOrchestrator.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import {
  HOOK_TIMEOUT,
  admin,
  backUpInUse,
  contents,
  copyDatabase,
  databaseName,
  dropOwnDatabases,
  fakeApp,
  ownDatabases,
  queryIn,
  quote,
  scratchDir,
  seedAccount,
  seedPlays,
  serverVersions,
  urlFor,
  useDatabase,
  useWorkerDatabase,
} from './restoreFixtures.js';

const TEST_TIMEOUT = 120_000;
const live = databaseName('live');
const incoming = `${live}_restore`;
const { log } = fakeApp();
let newest: string;

type Backup = Awaited<ReturnType<typeof backUpInUse>>;

async function start(): Promise<void> {
  await runStart(log, {
    initializeServices: () => resumeRestore(log),
    initializePostListen: () => Promise.resolve(),
  });
  stopRecoveryLoop();
}

/** The aggregates are filled beside a server that is ready. */
const caughtUp = () =>
  vi.waitFor(
    async () =>
      expect(
        await queryIn(
          live,
          `SELECT value FROM settings WHERE name = 'aggregatesBehind' AND value <> 'null'`
        )
      ).toEqual([]),
    { timeout: 60_000, interval: 100 }
  );

/** One after the other, without TimescaleDB starting the same ones in between. */
async function runJobs(jobs: { job_id: number }[]): Promise<void> {
  await queryIn(live, 'SELECT _timescaledb_functions.stop_background_workers()');
  for (const { job_id } of jobs) await queryIn(live, `CALL run_job(${job_id})`);
}

async function restore({ zip, metadata }: Pick<Backup, 'zip' | 'metadata'>): Promise<void> {
  expect(await checkRestore(metadata)).toMatchObject({ ok: true });
  await orchestrateRestore(zip, fakeApp(), metadata, newest);
}

const count = async (database: string, from: string) =>
  (await queryIn<{ n: number }>(database, `SELECT count(*)::int AS n FROM ${from}`))[0]!.n;

const schedulers = (database: string) =>
  admin(
    `SELECT 1 FROM pg_stat_activity
     WHERE datname = $1 AND backend_type = 'TimescaleDB Background Worker Scheduler'`,
    [database]
  );

/**
 * What was asked of the live database's TimescaleDB scheduler. Whether one runs cannot be told by
 * looking: the test server has more databases than it runs schedulers for.
 */
const workers: string[] = [];

function watchWorkers(): void {
  workers.length = 0;
  const { query } = pg.Client.prototype;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const action = /(start|stop)_background_workers/.exec(String(args[0]))?.[1];
    if (action && this.database === live) workers.push(action);
    return (query as (...sent: unknown[]) => unknown).apply(this, args);
  } as never);
}

beforeAll(async () => {
  ({ newest } = await serverVersions());
});

beforeEach(async () => {
  await copyDatabase(live);
  await useDatabase(live);
}, HOOK_TIMEOUT);

afterEach(async () => {
  stopRecoveryLoop();
  vi.restoreAllMocks();
  setRestoreProgress(null);
  setServerMode('starting');
  await useWorkerDatabase();
  await dropOwnDatabases();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await closeAuth();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('a backup taken while TimescaleDB compresses', () => {
  /** Stops pg_dump between its snapshot and its first look at the plays, and runs `then` there. */
  async function insidePgDump(then: () => Promise<unknown>): Promise<void> {
    const locker = new pg.Client({ connectionString: urlFor(live) });
    locker.on('error', () => undefined);
    await locker.connect();
    try {
      await locker.query('BEGIN');
      // pg_dump locks tables in the order they were made, and this one comes before the plays
      await locker.query('LOCK TABLE automations IN ACCESS EXCLUSIVE MODE');
      await vi.waitFor(
        async () => {
          expect(
            await admin(
              `SELECT 1 FROM pg_stat_activity
               WHERE datname = $1 AND application_name = 'pg_dump' AND wait_event_type = 'Lock'`,
              [live]
            )
          ).toHaveLength(1);
        },
        { timeout: 30_000, interval: 20 }
      );
      await then();
      await locker.query('COMMIT');
    } finally {
      await locker.end();
    }
  }

  /** Compress or decompress one chunk with plays in it. */
  async function change(action: 'compress' | 'decompress'): Promise<void> {
    const changed = await queryIn(
      live,
      `SELECT ${action}_chunk(format('%I.%I', chunk_schema, chunk_name)::regclass) AS chunk
       FROM (SELECT * FROM timescaledb_information.chunks
             WHERE hypertable_name = 'sessions' AND is_compressed = ${action === 'decompress'}
             ORDER BY range_start LIMIT 1) one`
    );
    expect(changed).toHaveLength(1);
  }

  beforeEach(async () => {
    await seedPlays(live, 300);
    await initHeavyOpsLock(getRedis());
    watchWorkers();
  }, HOOK_TIMEOUT);

  it(
    'holds every play',
    async () => {
      const before = await contents(live);
      const interference = insidePgDump(async () => {
        expect(workers).toEqual(['stop']);
        expect(await getHeavyOpsStatus()).toMatchObject({ jobType: 'maintenance' });
        await change('compress');
      });

      const [backup] = await Promise.all([backUpInUse(), interference]);

      expect(await getHeavyOpsStatus()).toBeNull();
      expect(workers.at(-1)).toBe('start');
      await loadBeside(backup.dumpPath, newest, newest);
      expect(await contents(incoming)).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it(
    'fails instead of keeping a file that may lack plays when it never comes through whole',
    async () => {
      const interference = (async () => {
        await insidePgDump(() => change('compress'));
        await insidePgDump(() => change('decompress'));
        await insidePgDump(() => change('compress'));
      })();
      const dir = scratchDir();

      await expect(createBackup(dir)).rejects.toThrow(/changed while it was being backed up/);
      await interference;

      expect(readdirSync(dir)).toEqual([]);
      expect(workers.at(-1)).toBe('start');
    },
    TEST_TIMEOUT
  );

  it(
    'needs no right to stop the workers',
    async () => {
      vi.restoreAllMocks();
      const { query } = pg.Client.prototype;
      vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        if (String(args[0]).includes('_background_workers')) {
          return Promise.reject(new Error('must be superuser to stop background workers'));
        }
        return (query as (...sent: unknown[]) => unknown).apply(this, args);
      } as never);

      const { metadata } = await createBackup(scratchDir());

      expect(metadata.counts.sessions).toBe(300);
    },
    TEST_TIMEOUT
  );
});

describe('restoring a backup that lists more plays than it holds', () => {
  const listing = (backup: Backup, sessions: number): Backup => ({
    ...backup,
    metadata: { ...backup.metadata, counts: { ...backup.metadata.counts, sessions } },
  });
  let backup: Backup;

  beforeEach(async () => {
    await seedPlays(live, 300);
    backup = await backUpInUse();
  }, HOOK_TIMEOUT);

  it(
    'finishes, says so, and keeps the data from before',
    async () => {
      await restore(listing(backup, 400));
      await start();

      const last = await getSetting('lastRestore');
      expect(last).toMatchObject({
        outcome: 'restored',
        incomplete: { plays: 300, listed: 400 },
        keptDatabase: expect.stringContaining('_kept_') as string,
      });
      expect((await contents(last!.keptDatabase!)).plays).toBe(300);
    },
    TEST_TIMEOUT
  );

  it(
    'names every database that was kept when it is restored again',
    async () => {
      await restore(listing(backup, 400));
      await start();
      const first = (await getSetting('lastRestore'))!.keptDatabase!;
      await restore(listing(backup, 400));
      await start();

      const last = await getSetting('lastRestore');
      expect(last?.keptDatabase).not.toBe(first);
      expect(last?.alsoKept).toEqual([first]);
      expect(await ownDatabases()).toEqual([live, first, last!.keptDatabase!].sort());
    },
    TEST_TIMEOUT
  );
});

describe('restoring a backup from a server with another database user', () => {
  const foreigner = databaseName('foreigner');
  const roleExists = async () =>
    (await admin('SELECT 1 FROM pg_roles WHERE rolname = $1', [foreigner])).length > 0;
  let backup: Backup;

  beforeEach(async () => {
    await seedPlays(live, 50);
    await admin(`CREATE ROLE ${quote(foreigner)} SUPERUSER`);
    await queryIn(
      live,
      `UPDATE _timescaledb_config.bgw_job SET owner = '${quote(foreigner)}'::regrole WHERE id >= 1000`
    );
    backup = await backUpInUse();
    await queryIn(live, `UPDATE _timescaledb_config.bgw_job SET owner = current_user::regrole`);
  }, HOOK_TIMEOUT);

  afterEach(() => admin(`DROP ROLE IF EXISTS ${quote(foreigner)}`));

  const jobOwners = (database: string) =>
    queryIn(database, 'SELECT DISTINCT owner::text FROM _timescaledb_config.bgw_job');

  it.each([
    ['is not on this server, and leaves no such user behind', false],
    ['is on this server too, and leaves that user alone', true],
  ])(
    'gives its jobs to our own user when that user %s',
    async (_, exists) => {
      if (!exists) await admin(`DROP ROLE ${quote(foreigner)}`);

      await loadBeside(backup.dumpPath, newest, newest);

      expect(await jobOwners(incoming)).toEqual([{ owner: 'test' }]);
      expect(await roleExists()).toBe(exists);
    },
    TEST_TIMEOUT
  );

  it(
    'removes the user it made on the next start when it was cut off',
    async () => {
      await admin(`DROP ROLE ${quote(foreigner)}`);
      const { connect } = pg.Client.prototype;
      let gone = false;
      vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
        gone ||= await roleExistsBy(connect);
        if (gone) throw new Error('killed');
        return (connect as () => Promise<void>).call(this);
      } as never);
      await expect(loadBeside(backup.dumpPath, newest, newest)).rejects.toThrow();
      vi.restoreAllMocks();
      expect(await roleExists()).toBe(true);

      await start();

      expect(await roleExists()).toBe(false);
      expect(await ownDatabases()).toEqual([live]);
    },
    TEST_TIMEOUT
  );

  async function roleExistsBy(connect: typeof pg.Client.prototype.connect): Promise<boolean> {
    const client = new pg.Client({ connectionString: urlFor('postgres') });
    await (connect as unknown as (this: pg.Client) => Promise<void>).call(client);
    const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
      foreigner,
    ]);
    await client.end();
    return rowCount === 1;
  }
});

describe('restoring a backup that is 20 days old', () => {
  const PLAYS = 300;
  const SNAPSHOT_DAYS = 81;
  let backup: { zip: string; metadata: BackupMetadata };

  beforeEach(async () => {
    await seedAccount(live);
    // The last day of the backup is not in the aggregates yet, as on any server in use
    await queryIn(
      live,
      `INSERT INTO sessions (id, server_id, server_user_id, session_key, state, media_type, media_title,
           rating_key, started_at, stopped_at, last_seen_at, duration_ms, total_duration_ms, progress_ms,
           ip_address)
         SELECT md5('old' || i)::uuid, md5('server')::uuid, md5('account')::uuid, i::text, 'stopped',
           'movie', 'Movie ' || i, i::text, t, t + interval '1 hour', t + interval '1 hour',
           3600000, 3600000, 3600000, '10.0.0.1'
         FROM (SELECT i, date_trunc('day', now()) - interval '20 days' + interval '20 hours'
                 - i * interval '2 hours' AS t FROM generate_series(1, ${PLAYS}) i) plays;
       INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
         SELECT md5('server')::uuid, '1', date_trunc('day', now()) - make_interval(days => d)
           + interval '3 hours', 1000 - d, 1 FROM generate_series(20, 100) d`
    );
    const views = await queryIn<{ view_name: string }>(
      live,
      'SELECT view_name FROM timescaledb_information.continuous_aggregates'
    );
    for (const { view_name } of views) {
      await queryIn(
        live,
        `CALL refresh_continuous_aggregate('${view_name}', NULL,
           date_trunc('day', now()) - interval '20 days')`
      );
    }
    await queryIn(
      live,
      `SELECT _timescaledb_functions.stop_background_workers();
       SELECT alter_job(job_id, scheduled => true) FROM timescaledb_information.jobs
         WHERE hypertable_name IS NOT NULL`
    );
    backup = await backUpInUse();
    watchWorkers();
  }, HOOK_TIMEOUT);

  it(
    'runs no job on it before a whole start has finished, and loses no day afterwards',
    async () => {
      await restore(backup);

      expect(workers.at(-1)).toBe('stop');
      expect(await schedulers(live)).toEqual([]);
      expect(await count(live, 'library_snapshots')).toBe(SNAPSHOT_DAYS);
      // TimescaleDB numbers its own housekeeping jobs below 1000
      expect(
        await queryIn(
          live,
          `SELECT job_id, proc_name, last_run_started_at FROM timescaledb_information.job_stats
           JOIN timescaledb_information.jobs USING (job_id) WHERE last_run_started_at > '-infinity' AND job_id >= 1000`
        )
      ).toEqual([]);

      await start();
      await caughtUp();
      await vi.waitFor(() => expect(workers.at(-1)).toBe('start'));
      await queryIn(
        live,
        `INSERT INTO sessions (id, server_id, server_user_id, session_key, state, media_type, media_title,
             rating_key, started_at, stopped_at, last_seen_at, duration_ms, total_duration_ms, progress_ms,
             ip_address)
           SELECT gen_random_uuid(), server_id, server_user_id, 'new' || n, state, media_type, media_title,
             rating_key, now() - n * interval '9 hours', now(), now(), duration_ms, total_duration_ms,
             progress_ms, ip_address
           FROM generate_series(1, 5) n, (SELECT * FROM sessions LIMIT 1) one`
      );
      const jobs = await queryIn<{ job_id: number }>(
        live,
        'SELECT job_id FROM timescaledb_information.jobs WHERE hypertable_name IS NOT NULL ORDER BY 1'
      );
      expect(jobs.length).toBeGreaterThan(5);
      await runJobs(jobs);

      const [counted] = await queryIn(
        live,
        `SELECT (SELECT sum(session_count)::int FROM daily_bandwidth_by_user) AS bandwidth,
           (SELECT sum(total_session_count)::int FROM daily_content_engagement) AS engagement`
      );
      expect(counted).toEqual({ bandwidth: PLAYS + 5, engagement: PLAYS + 5 });
      expect(await count(live, 'library_stats_daily')).toBe(SNAPSHOT_DAYS);
    },
    TEST_TIMEOUT
  );
});

describe('library days that only the aggregates still hold', () => {
  const VIEWS = ['library_stats_daily', 'content_quality_daily'];
  const PLAY_VIEWS = [
    'daily_content_engagement',
    'user_media_plays_daily',
    'daily_bandwidth_by_user',
  ];

  /** 400 days for a library and for one that was deleted, with raw rows for the last 90 only. */
  async function seedLibraryDays(): Promise<void> {
    await seedAccount(live);
    await queryIn(
      live,
      `INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
         SELECT md5('server')::uuid, library, date_trunc('day', now()) - make_interval(days => d)
           + interval '3 hours', 1000 - d, 1
         FROM generate_series(1, 400) d, unnest(ARRAY['1', 'deleted']) library`
    );
    for (const view of VIEWS) await refresh(view);
    await dropRaw(90);
  }

  const refresh = (view: string) =>
    queryIn(
      live,
      `CALL refresh_continuous_aggregate('${view}', NULL, date_trunc('day', now()) - interval '1 day')`
    );
  const dropRaw = (olderThanDays: number) =>
    queryIn(
      live,
      `SELECT drop_chunks('library_snapshots', older_than => interval '${olderThanDays} days')`
    );
  const play = (daysAgo: number) =>
    queryIn(
      live,
      `INSERT INTO media (id, media_type, match_key, title, normalized_title, sort_title)
         VALUES (md5('movie')::uuid, 'movie', 'movie:1', 'Movie', 'movie', 'movie')
         ON CONFLICT DO NOTHING;
       INSERT INTO sessions (id, server_id, server_user_id, session_key, state, media_type, media_title,
           media_id, rating_key, started_at, stopped_at, last_seen_at, duration_ms, total_duration_ms,
           progress_ms, ip_address)
         SELECT gen_random_uuid(), md5('server')::uuid, md5('account')::uuid, 'k${daysAgo}', 'stopped',
           'movie', 'Movie', md5('movie')::uuid, '${daysAgo}', t, t + interval '1 hour', t, 3600000,
           3600000, 3600000, '10.0.0.1'
         FROM (SELECT date_trunc('day', now()) - interval '${daysAgo} days' + interval '5 hours' AS t) one`
    );
  const libraryDays = async () =>
    Object.fromEntries(
      await Promise.all(
        VIEWS.map(async (view) => [
          view,
          await queryIn(
            live,
            `SELECT to_jsonb(v) AS day FROM ${view} v ORDER BY to_jsonb(v)::text`
          ),
        ])
      )
    ) as Record<string, unknown[]>;
  const playsIn = (view: string) =>
    count(live, `${view} WHERE day = date_trunc('day', now()) - interval '1 day'`);

  it.each([
    [
      'with one play from 200 days ago',
      async () => {
        await seedLibraryDays();
        await play(200);
        await play(1);
        for (const view of PLAY_VIEWS) await refresh(view);
      },
      1,
    ],
    ['with no plays at all', seedLibraryDays, 0],
    [
      'with one aggregate of plays that was never filled',
      async () => {
        await seedLibraryDays();
        await play(200);
        await play(1);
        for (const view of PLAY_VIEWS.slice(1)) await refresh(view);
      },
      1,
    ],
    [
      'with an old stretch of raw library rows and nothing between it and the last 90 days',
      async () => {
        await seedLibraryDays();
        await play(1);
        await queryIn(
          live,
          `INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
             SELECT md5('server')::uuid, '1', date_trunc('day', now()) - make_interval(days => d)
               + interval '3 hours', 1000 - d, 1 FROM generate_series(300, 310) d`
        );
      },
      1,
    ],
  ])(
    'come through a restore, the jobs after it and another start, %s',
    async (_, seed, playsOnLastDay) => {
      await seed();
      const before = await libraryDays();
      expect(before.library_stats_daily).toHaveLength(800);
      expect(before.content_quality_daily).toHaveLength(400);

      await restore(await backUpInUse());
      await start();
      await caughtUp();
      const jobs = await queryIn<{ job_id: number }>(
        live,
        'SELECT job_id FROM timescaledb_information.jobs WHERE hypertable_name IS NOT NULL ORDER BY 1'
      );
      await runJobs(jobs);
      await initTimescaleDB();
      await start();

      expect(await libraryDays()).toEqual(before);
      for (const view of PLAY_VIEWS) expect(await playsIn(view)).toBe(playsOnLastDay);
    },
    TEST_TIMEOUT
  );

  /**
   * A backup of two libraries whose last day, `age` days ago, no aggregate holds yet, and the days
   * in it. The jobs go on after a backup, and one of them drops raw rows older than 90 days.
   */
  async function backUpOld(
    age: number
  ): Promise<{ backup: Backup; before: Record<string, unknown[]> }> {
    await seedAccount(live);
    await queryIn(
      live,
      `INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
         SELECT md5('server')::uuid, library, date_trunc('day', now()) - make_interval(days => d)
           + interval '3 hours', 1000 - d, 1
         FROM generate_series(${age}, ${age + 80}) d, unnest(ARRAY['1', 'deleted']) library`
    );
    for (const view of [...VIEWS, ...PLAY_VIEWS]) {
      await queryIn(
        live,
        `CALL refresh_continuous_aggregate('${view}', NULL,
           date_trunc('day', now()) - interval '${age} days')`
      );
    }
    await play(age);
    await queryIn(
      live,
      `SELECT _timescaledb_functions.stop_background_workers();
       SELECT alter_job(job_id, scheduled => true) FROM timescaledb_information.jobs
         WHERE hypertable_name IS NOT NULL`
    );
    const before = await libraryDays();
    return { backup: await backUpInUse(), before };
  }

  it.each([20, 100])(
    'include the last one of a backup that is %i days old',
    async (age) => {
      const { backup, before } = await backUpOld(age);
      expect(before.library_stats_daily).toHaveLength(2 * 81);

      await restore(backup);
      // PostgreSQL starts the jobs by itself when it restarts, and may do so before we caught up
      const scheduled = await queryIn<{ job_id: number }>(
        live,
        `SELECT job_id FROM timescaledb_information.jobs
         WHERE hypertable_name IS NOT NULL AND scheduled ORDER BY 1`
      );
      expect(scheduled.length).toBeGreaterThan(5);
      await runJobs(scheduled);
      await start();
      await caughtUp();
      await queryIn(
        live,
        `INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
           SELECT md5('server')::uuid, '1', now() - make_interval(days => d), 2000, 1
           FROM generate_series(0, 3) d`
      );
      const jobs = await queryIn<{ job_id: number }>(
        live,
        'SELECT job_id FROM timescaledb_information.jobs WHERE hypertable_name IS NOT NULL ORDER BY 1'
      );
      await runJobs(jobs);
      await initTimescaleDB();
      await start();

      const after = await libraryDays();
      for (const view of VIEWS) expect(after[view]).toEqual(expect.arrayContaining(before[view]!));
      for (const view of PLAY_VIEWS) {
        expect(
          await count(live, `${view} WHERE day = date_trunc('day', now()) - interval '${age} days'`)
        ).toBe(1);
      }
    },
    TEST_TIMEOUT
  );

  it(
    'stay due while another connection works on them, and are filled after it',
    async () => {
      const { backup, before } = await backUpOld(100);
      await restore(backup);
      const other = new pg.Client({ connectionString: urlFor(live) });
      other.on('error', () => undefined);
      await other.connect();
      try {
        await other.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCKS.expiredLibrarySnapshots]);
        await start();
        expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'restored' });
        const { signal } = new AbortController();
        await expect(catchUpAggregates(signal)).rejects.toThrow(LibraryHistoryBusyError);
        expect((await getSetting('aggregatesBehind'))?.library).toEqual(expect.any(String));

        await other.query('SELECT pg_advisory_unlock($1)', [
          ADVISORY_LOCKS.expiredLibrarySnapshots,
        ]);
        await catchUpAggregates(signal);
      } finally {
        await other.end().catch(() => undefined);
      }

      expect(await getSetting('aggregatesBehind')).toBeNull();
      expect(await libraryDays()).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it(
    'go on where a long reader stopped them halfway',
    async () => {
      const { backup, before } = await backUpOld(300);
      const daysAgo = async (days: number) =>
        (
          await queryIn<{ day: string }>(
            live,
            `SELECT to_char(date_trunc('day', now()) - interval '${days} days', 'YYYY-MM-DD') AS day`
          )
        )[0]!.day;
      await restore(backup);
      // Work for the second stretch of 90 days
      await queryIn(
        live,
        `INSERT INTO library_snapshots (server_id, library_id, snapshot_time, item_count, total_size)
           VALUES (md5('server')::uuid, '1', date_trunc('day', now()) - interval '200 days', 900, 1)`
      );
      const [chunk] = await queryIn<{ name: string }>(
        live,
        `SELECT tableoid::regclass::text AS name FROM library_snapshots
         WHERE snapshot_time = date_trunc('day', now()) - interval '200 days'`
      );
      const reader = new pg.Client({ connectionString: urlFor(live) });
      reader.on('error', () => undefined);
      await reader.connect();
      const { setTimeout: wait } = globalThis;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
        wait(run, ms === 1_000 ? 0 : ms)) as never);
      try {
        await reader.query('BEGIN');
        await reader.query(`SELECT count(*) FROM ${chunk!.name}`);
        await start();
        const { signal } = new AbortController();
        await vi.waitFor(
          () =>
            expect(log.warn).toHaveBeenCalledWith(
              expect.stringMatching(/reading the library history.*a minute/)
            ),
          { timeout: 60_000, interval: 100 }
        );
        const due = await getSetting('aggregatesBehind');
        expect(due?.library?.slice(0, 10)).toBe(await daysAgo(210));
        for (const from of Object.values(due!.plays)) {
          expect(from.slice(0, 10)).toBe(await daysAgo(0));
        }

        await reader.query('COMMIT');
        await catchUpAggregates(signal);
      } finally {
        await reader.end().catch(() => undefined);
      }

      expect(await getSetting('aggregatesBehind')).toBeNull();
      const after = await libraryDays();
      for (const view of VIEWS) expect(after[view]).toEqual(expect.arrayContaining(before[view]!));
      expect(after.library_stats_daily).toHaveLength(before.library_stats_daily!.length + 1);
    },
    TEST_TIMEOUT
  );

  it(
    'are filled when the backup also has an aggregate that Tracearr no longer has',
    async () => {
      const { backup, before } = await backUpOld(100);
      await restore(backup);
      await start();
      await caughtUp();
      const { signal } = new AbortController();
      await setSetting('aggregatesBehind', {
        plays: { 'public.dropped_long_ago': '2026-01-01T00:00:00Z' },
        library: null,
      });

      await catchUpAggregates(signal);

      expect(await getSetting('aggregatesBehind')).toBeNull();
      expect(await libraryDays()).toEqual(before);
    },
    TEST_TIMEOUT
  );

  it.each([
    [
      'plays',
      `DO $$ BEGIN EXECUTE (SELECT format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE',
           materialization_hypertable_schema, materialization_hypertable_name)
         FROM timescaledb_information.continuous_aggregates
         WHERE view_name = 'daily_bandwidth_by_user'); END $$`,
    ],
    ['library days', `SELECT pg_advisory_lock(${ADVISORY_LOCKS.expiredLibrarySnapshots})`],
  ])(
    'and the server do not wait for a refresh of the %s that cannot get on, nor does the next restore',
    async (_, block) => {
      const { backup, before } = await backUpOld(100);
      await restore(backup);
      const blocker = new pg.Client({ connectionString: urlFor(live) });
      blocker.on('error', () => undefined);
      await blocker.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(block);

        const started = Date.now();
        await start();
        expect(Date.now() - started).toBeLessThan(20_000);
        await vi.waitFor(async () => expect(await ownDatabases()).toEqual([live]), 30_000);
        await restore(backup);
        await start();
        await caughtUp();

        expect(await libraryDays()).toEqual(before);
        for (const view of PLAY_VIEWS) {
          expect(
            await count(live, `${view} WHERE day = date_trunc('day', now()) - interval '100 days'`)
          ).toBe(1);
        }
      } finally {
        await blocker.end().catch(() => undefined);
      }
    },
    TEST_TIMEOUT
  );
});

describe('before and after a restore', () => {
  it(
    'never shows how a restore on the server the backup came from ended',
    async () => {
      await seedPlays(live, 50);
      await setSetting('lastRestore', {
        at: '2026-01-01T00:00:00.000Z',
        backupCreatedAt: '2025-12-31T00:00:00.000Z',
        backupVersion: 'v3.0.0',
        outcome: 'restored',
        reason: null,
        keptDatabase: null,
      });
      const backup = await backUpInUse();

      await loadBeside(backup.dumpPath, newest, newest);

      expect(await count(incoming, `settings WHERE name = 'lastRestore'`)).toBe(0);
    },
    TEST_TIMEOUT
  );

  it('refuses while another program has a prepared transaction open', async () => {
    const { query } = pg.Client.prototype;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      if (String(args[0]).includes('pg_prepared_xacts')) {
        return Promise.resolve({ rows: [{ gid: 'other-app-42' }] });
      }
      return (query as (...sent: unknown[]) => unknown).apply(this, args);
    } as never);

    expect(
      await checkRestore({
        database: { timescaleVersion: newest, databaseSize: 1 },
      } as BackupMetadata)
    ).toEqual({
      ok: false,
      message: expect.stringMatching(/prepared transaction.*"other-app-42"/) as string,
    });
  });
});
