/**
 * What a start does about a TimescaleDB extension that is older than the one the server ships, on
 * Tracearr's own schema. A database image never updates it, and a newer one may lack its library.
 */

import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-extension-${process.pid}`;
  return process.env.BACKUP_DIR;
});

import {
  canStartOnDatabase,
  checkDatabaseConnection,
  createRawPgClient,
  db,
} from '../../src/db/client.js';
import { READABLE } from '../../src/db/connection.js';
import {
  canUpdateTimescale,
  pendingTimescaleUpdate,
  updateTimescaleExtensions,
} from '../../src/db/extensionUpdate.js';
import {
  acquireHeavyOpsLock,
  initHeavyOpsLock,
  releaseHeavyOpsLock,
} from '../../src/jobs/heavyOpsLock.js';
import { runDatabaseHealthCheck } from '../../src/lib/startSequence.js';
import {
  isServicesInitialized,
  onModeChange,
  setRedisHealthy,
  setServerMode,
  setServicesInitialized,
} from '../../src/serverState.js';
import { ADVISORY_LOCKS } from '../../src/db/advisoryLocks.js';
import { setSetting } from '../../src/services/settings.js';
import { settleRestore } from '../../src/services/restoreDatabase.js';
import {
  HOOK_TIMEOUT,
  admin,
  contents,
  copyDatabase,
  createAtVersion,
  databaseName,
  dropOwnDatabases,
  extensionVersion,
  ownDatabases,
  queryIn,
  quote,
  sealSource,
  seedPlays,
  serverVersions,
  urlFor,
  useDatabase,
  useUrl,
  useWorkerDatabase,
} from './restoreFixtures.js';

const TEST_TIMEOUT = 120_000;
const PLAYS = 300;
const MIGRATIONS = resolve(import.meta.dirname, '../../src/db/migrations');

const live = databaseName('live');
const role = databaseName('role');
const log = { info: vi.fn(), warn: vi.fn() };
const warnings = () => log.warn.mock.calls.flat().map(String).join('\n');

const redis = new Redis(process.env.REDIS_URL!);

let newest: string;
let older: string;
const source = databaseName('source');

/** Compose came with 2.25.0 and 2.29.1. A server that has only one version before its newest uses that. */
async function releasedVersions(): Promise<string[]> {
  const rows = await admin<{ version: string }>(
    `SELECT version FROM pg_available_extension_versions
     WHERE name = 'timescaledb' AND version = ANY($1) AND version <> $2`,
    [['2.25.0', '2.29.1'], newest]
  );
  return rows.length > 0 ? rows.map(({ version }) => version) : [older];
}

/** A database at a version whose library no image has, which is how a newer image leaves some. */
async function loseLibrary(name: string): Promise<void> {
  await queryIn(
    name,
    `UPDATE pg_proc SET probin = replace(probin, 'timescaledb-${older}', 'timescaledb-2.24.99')
       WHERE probin LIKE '%timescaledb-${older}';
     UPDATE pg_extension SET extversion = '2.24.99' WHERE extname = 'timescaledb'`
  );
}

async function startOlder(): Promise<void> {
  await copyDatabase(live, source);
  await useDatabase(live);
}

/** Owns nothing, and may read the plays. */
async function useRestrictedUser(): Promise<void> {
  await queryIn(live, `GRANT SELECT ON sessions TO ${quote(role)}`);
  const url = new URL(urlFor(live));
  url.username = role;
  url.password = 'pw';
  await useUrl(url.toString());
}

/** Give the next `count` connections to the live database a session that has run something. */
function useSessionsBefore(count: number): void {
  const { connect } = pg.Client.prototype;
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(function (
    this: pg.Client,
    callback?: (error?: Error) => void
  ) {
    const connected = (connect as unknown as (this: pg.Client) => Promise<void>)
      .call(this)
      .then(async () => {
        if (this.database === live && count-- > 0) await this.query('SELECT 1').catch(() => null);
      });
    if (!callback) return connected;
    connected.then(() => callback(), callback);
  } as never);
}

/** Another program that holds a lock every update needs, while reading goes on. */
async function holdLock(): Promise<pg.Client> {
  const holder = createRawPgClient('test');
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE _timescaledb_catalog.metadata IN SHARE MODE');
  return holder;
}

beforeAll(async () => {
  ({ newest, older } = await serverVersions());
  await createAtVersion(source, older, MIGRATIONS);
  await seedPlays(source, PLAYS);
  await useWorkerDatabase();
  await sealSource(source);
  await admin(`CREATE ROLE ${quote(role)} LOGIN PASSWORD 'pw'`);
}, HOOK_TIMEOUT);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  log.warn.mockClear();
  log.info.mockClear();
  await useWorkerDatabase();
  await dropOwnDatabases([source]);
}, HOOK_TIMEOUT);

afterAll(async () => {
  redis.disconnect();
  await dropOwnDatabases();
  await admin(`DROP ROLE ${quote(role)}`);
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('a start on a database that is behind its server', () => {
  it(
    'updates it by itself, loses nothing and has working jobs, once',
    async () => {
      for (const version of await releasedVersions()) {
        await createAtVersion(live, version, MIGRATIONS);
        await seedPlays(live, PLAYS);
        const before = await contents(live);

        expect(await updateTimescaleExtensions(log)).toBe(true);
        await useDatabase(live);

        expect(await extensionVersion(live)).toBe(newest);
        expect(await contents(live)).toEqual(before);
        const [job] = await queryIn<{ job_id: number }>(
          live,
          `SELECT job_id FROM timescaledb_information.jobs
           WHERE proc_name = 'policy_compression' AND hypertable_name = 'sessions'`
        );
        await queryIn(live, `CALL run_job(${job!.job_id})`);

        expect(await updateTimescaleExtensions(log)).toBe(false);
        expect(log.warn).not.toHaveBeenCalled();
        await useWorkerDatabase();
        await dropOwnDatabases([source]);
      }
    },
    TEST_TIMEOUT
  );

  it('is done by one of two that start together, and the other waits for it', async () => {
    await startOlder();

    await Promise.all([updateTimescaleExtensions(log), updateTimescaleExtensions(log)]);

    expect(await extensionVersion(live)).toBe(newest);
    expect((await contents(live)).plays).toBe(PLAYS);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('goes on as before where the user may not update it, and says so', async () => {
    await startOlder();
    await useRestrictedUser();

    await updateTimescaleExtensions(log);

    expect(warnings()).toMatch(/must be owner of extension timescaledb/);
    expect(warnings()).toContain('ALTER EXTENSION timescaledb UPDATE');
    expect(await extensionVersion(live)).toBe(older);
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM sessions`);
    expect(rows).toEqual([{ n: PLAYS }]);
  });

  it('gives up on a lock that is not released, and goes on as before', async () => {
    await startOlder();
    const holder = await holdLock();
    try {
      await updateTimescaleExtensions(log, { lockTimeout: '500ms' });
    } finally {
      await holder.end();
    }

    expect(warnings()).toMatch(/lock timeout/);
    expect(await extensionVersion(live)).toBe(older);
  });

  it('does not wait for one without end where a pooler drops the timeout', async () => {
    await startOlder();
    const holder = await holdLock();
    try {
      await updateTimescaleExtensions(log, { lockTimeout: '0', giveUpAfterMs: 500 });
      // Not only given up here: PostgreSQL has stopped waiting as well
      expect(
        await admin(
          `SELECT 1 FROM pg_stat_activity WHERE query LIKE 'ALTER EXTENSION%' AND datname = $1
                     AND state = 'active'`,
          [live]
        )
      ).toEqual([]);
    } finally {
      await holder.end();
    }

    expect(warnings()).toMatch(/took too long/);
    expect(await extensionVersion(live)).toBe(older);
  });

  it('leaves it alone when TIMESCALEDB_AUTO_UPDATE is false, and says so', async () => {
    vi.stubEnv('TIMESCALEDB_AUTO_UPDATE', 'false');
    await startOlder();

    await updateTimescaleExtensions(log);

    expect(warnings()).toContain(`is at ${older}`);
    expect(warnings()).toContain('TIMESCALEDB_AUTO_UPDATE');
    expect(await extensionVersion(live)).toBe(older);
    expect(await pendingTimescaleUpdate()).toBeNull();
  });

  it('has nothing to do without TimescaleDB', async () => {
    await admin(`CREATE DATABASE ${quote(live)} TEMPLATE template0`);
    await useDatabase(live);

    await updateTimescaleExtensions(log);
    expect(await pendingTimescaleUpdate()).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('a database whose TimescaleDB library the server does not have', () => {
  beforeEach(async () => {
    await startOlder();
    await loseLibrary(live);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('is seen as such by every statement of a session, not only by the first', async () => {
    const reused = createRawPgClient('test');
    await reused.connect();

    await expect(reused.query('SELECT 1')).rejects.toMatchObject({ code: '58P01' });
    const { rows } = await reused.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions');
    expect(rows[0]!.n).toBeLessThan(PLAYS);
    for (let i = 0; i < 2; i++) {
      await expect(reused.query(READABLE)).rejects.toMatchObject({ code: '58P01' });
    }
    await reused.end();
  });

  it('never gives a query wrong rows, also in sessions that a pooler used before', async () => {
    useSessionsBefore(Infinity);

    for (let i = 0; i < 10; i++) {
      await expect(
        db.transaction((tx) => tx.execute(sql`SELECT count(*) FROM sessions`))
      ).rejects.toThrow();
      await expect(db.execute(sql`SELECT count(*) FROM sessions`)).rejects.toThrow();
    }
    expect(await checkDatabaseConnection()).toBe(false);
  });

  it.each([
    ['', 0],
    [' behind a pooler', Infinity],
  ])('stops a start%s that cannot update it, and says what to do', async (_, used) => {
    useSessionsBefore(used);

    expect(await canStartOnDatabase()).toBe(true);
    await expect(updateTimescaleExtensions(log)).rejects.toThrow(
      /TimescaleDB 2\.24\.99.*ALTER EXTENSION timescaledb UPDATE.*connection pooler/
    );
    vi.stubEnv('TIMESCALEDB_AUTO_UPDATE', 'false');
    await expect(updateTimescaleExtensions(log)).rejects.toThrow(
      /TIMESCALEDB_AUTO_UPDATE.*ALTER EXTENSION timescaledb UPDATE/
    );
  });
});

describe('behind a pooler, which hands out sessions that were used before', () => {
  it('gets one that was not, and updates', async () => {
    await startOlder();
    useSessionsBefore(4);

    await updateTimescaleExtensions(log);

    expect(log.warn).not.toHaveBeenCalled();
    expect(await extensionVersion(live)).toBe(newest);
  });

  it('goes on as before when there is none, and says to go around the pooler', async () => {
    await startOlder();
    useSessionsBefore(Infinity);

    await updateTimescaleExtensions(log);

    expect(warnings()).toMatch(/not through a connection pooler/);
    expect(await extensionVersion(live)).toBe(older);
  });
});

describe('while Tracearr runs', () => {
  const HOUR = 60 * 60_000;
  let hours: number;
  let restarts: number;

  const start = (limits?: { lockTimeout: string }) => updateTimescaleExtensions(log, limits);

  // Every start after the first is one that the health check asked for
  onModeChange((mode) => {
    if (mode !== 'maintenance' || !isServicesInitialized()) return;
    restarts++;
    setServicesInitialized(false);
  });

  /** The health check of the next hour, and the start that it asks for, if it does. */
  async function hourPasses(): Promise<void> {
    vi.spyOn(Date, 'now').mockReturnValue(realNow + ++hours * (HOUR + TEST_TIMEOUT));
    const before = restarts;
    await runDatabaseHealthCheck(log as unknown as FastifyBaseLogger, {
      found: () => Promise.resolve(),
      lost: () => undefined,
    });
    if (restarts === before) return;
    if (await start()) await useDatabase(live);
    serve();
  }

  function serve(): void {
    setServicesInitialized(true);
    setRedisHealthy(true);
    setServerMode('ready');
  }

  let realNow: number;
  beforeEach(async () => {
    realNow = Date.now();
    hours = 0;
    restarts = 0;
    await startOlder();
  });
  afterEach(() => {
    setServicesInitialized(false);
    setServerMode('starting');
  });

  it('starts again once when the server is changed for a newer one', async () => {
    vi.resetModules();
    const fresh = await import('../../src/db/extensionUpdate.js');

    expect(await fresh.pendingTimescaleUpdate()).toBe('changed');
    expect(await fresh.pendingTimescaleUpdate()).toBeNull();
  });

  it('never starts again for a lock that stays, and once when it is gone', async () => {
    const holder = await holdLock();
    await start({ lockTimeout: '200ms' });
    serve();
    for (let i = 0; i < 12; i++) await hourPasses();
    expect(restarts).toBe(0);
    expect(await extensionVersion(live)).toBe(older);

    await holder.end();
    for (let i = 0; i < 5; i++) await hourPasses();

    expect(restarts).toBe(1);
    expect(await extensionVersion(live)).toBe(newest);
    expect((await contents(live)).plays).toBe(PLAYS);
  }, 60_000);

  it('tries it and takes it back, and a play that is being written goes on', async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE sessions SET platform = 'before' WHERE session_key = '1'`);
      // Between some versions the update needs a lock that this transaction holds, and gives way
      await canUpdateTimescale(log);
      await tx.execute(sql`UPDATE sessions SET player_name = 'after' WHERE session_key = '1'`);
    });

    expect(await extensionVersion(live)).toBe(older);
    expect(
      await queryIn(live, `SELECT platform, player_name FROM sessions WHERE session_key = '1'`)
    ).toEqual([{ platform: 'before', player_name: 'after' }]);
  });

  it('keeps its transaction, and so its session of a pooler, until that session ends', async () => {
    const states: string[] = [];
    const { query } = pg.Client.prototype;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const answer = (query as (...sent: unknown[]) => unknown).apply(this, args);
      if (!String(args[0]).includes('ALTER EXTENSION')) return answer;
      const { processID } = this as unknown as { processID: number };
      return (answer as Promise<unknown>).finally(async () => {
        let state: string | undefined = 'active';
        // The answer can be here before the server has noted the end of the statement
        while (state === 'active') {
          const [row] = await admin<{ state: string }>(
            'SELECT state FROM pg_stat_activity WHERE pid = $1',
            [processID]
          );
          state = row?.state;
        }
        states.push(state!);
      });
    } as never);

    expect(await canUpdateTimescale(log)).toBe(true);
    expect(states.at(-1)).toBe('idle in transaction');
    states.length = 0;
    const holder = await holdLock();
    expect(await canUpdateTimescale(log)).toBe(false);
    await holder.end();

    expect(states[0]).toBe('idle in transaction (aborted)');
  });

  it.each([
    ['the user may not update it', () => useRestrictedUser()],
    ['a pooler has no unused session', () => Promise.resolve(useSessionsBefore(Infinity))],
  ])('never tries again when %s', async (_, prevent) => {
    await prevent();
    await start();
    serve();
    log.info.mockClear();
    log.warn.mockClear();
    vi.mocked(pg.Client.prototype.connect).mockRestore?.();

    for (let i = 0; i < 12; i++) await hourPasses();

    expect(restarts).toBe(0);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('gives up for good when a later try fails for a reason that stays', async () => {
    const holder = await holdLock();
    await start({ lockTimeout: '200ms' });
    await holder.end();
    serve();
    useSessionsBefore(Infinity);
    await hourPasses();
    vi.mocked(pg.Client.prototype.connect).mockRestore();

    for (let i = 0; i < 5; i++) await hourPasses();

    expect(restarts).toBe(0);
    expect(await extensionVersion(live)).toBe(older);
  });

  it.each([
    [
      'a backup',
      async (client: pg.Client) => {
        await client.query('SELECT pg_advisory_lock_shared($1)', [ADVISORY_LOCKS.databaseDump]);
      },
    ],
    [
      'an import',
      async (_client: pg.Client) => {
        await initHeavyOpsLock(redis);
        await acquireHeavyOpsLock('import', 'import-1', 'Importing', 'token');
      },
    ],
    [
      'the catch-up after a restore',
      async () => {
        await setSetting('aggregatesBehind', { plays: {}, library: null });
      },
    ],
  ])('waits for %s', async (_, begin) => {
    const holder = await holdLock();
    await start({ lockTimeout: '200ms' });
    await holder.end();
    serve();
    const other = createRawPgClient('test');
    await other.connect();
    await begin(other);

    for (let i = 0; i < 3; i++) await hourPasses();
    expect(restarts).toBe(0);

    await other.end();
    await setSetting('aggregatesBehind', null);
    await releaseHeavyOpsLock('import-1');
    await hourPasses();
    expect(restarts).toBe(1);
    expect(await extensionVersion(live)).toBe(newest);
  });
});

it('updates the data from before a restore that was cut off, before it goes live again', async () => {
  const previous = `${live}_before_restore`;
  await copyDatabase(previous, source);
  await admin(`CREATE DATABASE ${quote(live)} TEMPLATE template0`);
  await admin(
    `COMMENT ON DATABASE ${quote(previous)} IS ${pg.escapeLiteral(
      `Tracearr restore of "${live}" ${JSON.stringify({ id: 'cut-off', starts: 1 })}`
    )}`
  );
  await useDatabase(live);

  expect(await settleRestore()).toMatchObject({ state: 'undone' });

  expect(await ownDatabases()).toEqual([live, source].sort());
  expect(await extensionVersion(live)).toBe(newest);
  expect((await contents(live)).plays).toBe(PLAYS);
});
