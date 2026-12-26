/**
 * Starts: ordinary ones on every form of DATABASE_URL, and the ones that decide whether restored
 * data is kept. A start here is the real sequence with stand-ins for the services.
 */

import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-restore-start-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
  purgeRedisKeys: vi.fn(async () => {
    const { purgeRedisKeys } = await original<typeof import('../../src/services/backup.js')>();
    return purgeRedisKeys();
  }),
}));

import { MIGRATION_ADVISORY_LOCK_KEY } from '../../src/db/migrationRunner.js';
import { closeAuth } from '../../src/lib/auth.js';
import { runStart, stopRecoveryLoop } from '../../src/lib/startSequence.js';
import { getRestoreProgress, setRestoreProgress, setServerMode } from '../../src/serverState.js';
import { createBackup, purgeRedisKeys } from '../../src/services/backup.js';
import { checkRestore } from '../../src/services/restoreDatabase.js';
import {
  confirmRestore,
  orchestrateRestore,
  resumeRestore,
} from '../../src/services/restoreOrchestrator.js';
import { getSetting } from '../../src/services/settings.js';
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
  sealSource,
  seedPlays,
  urlFor,
  useDatabase,
  useUrl,
  useWorkerDatabase,
} from './restoreFixtures.js';

const TEST_TIMEOUT = 120_000;
const LIVE_PLAYS = 40;
const BACKUP_PLAYS = 30;

const liveSource = databaseName('before');
const backupSource = databaseName('backup');
const live = databaseName('live');
const previous = `${live}_before_restore`;
const role = databaseName('role');
let backup: Awaited<ReturnType<typeof backUpInUse>>;

const { log } = fakeApp();
const settle = () => resumeRestore(log);

/** One start, with `services` standing in for everything after the restore is settled. */
async function start(services: () => Promise<void> = () => Promise.resolve()): Promise<void> {
  await runStart(log, {
    initializeServices: async () => {
      await settle();
      await services();
    },
    initializePostListen: () => Promise.resolve(),
  });
  stopRecoveryLoop();
}

const fail = (error: Error) => () => Promise.reject(error);
const lockTimeout = () => Object.assign(new Error('canceled by lock timeout'), { code: '55P03' });

async function restore(): Promise<void> {
  const check = await checkRestore(backup.metadata);
  if (!check.ok) throw new Error(check.message);
  await orchestrateRestore(backup.zip, fakeApp(), backup.metadata, check.loadAt);
}

/** What a new process would know about the restore under way: nothing. */
async function forgetRestore(): Promise<void> {
  const url = process.env.DATABASE_URL!;
  await useWorkerDatabase();
  await resumeRestore(log);
  await useUrl(url);
}

/** What the comment on a database says about the restore it belongs to. */
async function noted(name: string): Promise<Record<string, unknown>> {
  const [row] = await admin<{ comment: string }>(
    `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
    [name]
  );
  return JSON.parse(row!.comment.slice(row!.comment.indexOf('{'))) as Record<string, unknown>;
}

const plays = async (name = live) => (await contents(name)).plays;

async function expectOldData(reason: RegExp): Promise<void> {
  expect(await plays()).toBe(LIVE_PLAYS);
  expect(await ownDatabases()).toEqual([backupSource, liveSource, live].sort());
  expect(await getSetting('lastRestore')).toMatchObject({
    outcome: 'failed',
    reason: expect.stringMatching(reason) as string,
  });
}

async function expectRestored(): Promise<void> {
  expect(await plays()).toBe(BACKUP_PLAYS);
  expect(await ownDatabases()).toEqual([backupSource, liveSource, live].sort());
  expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'restored', reason: null });
}

beforeAll(async () => {
  await copyDatabase(liveSource);
  await seedPlays(liveSource, LIVE_PLAYS);
  await copyDatabase(backupSource);
  await seedPlays(backupSource, BACKUP_PLAYS);
  await useDatabase(backupSource);
  backup = await backUpInUse();
  await useWorkerDatabase();
  await sealSource(liveSource);
  await sealSource(backupSource);
  await admin(`CREATE ROLE ${quote(role)} SUPERUSER LOGIN`);
}, HOOK_TIMEOUT);

afterEach(async () => {
  stopRecoveryLoop();
  vi.restoreAllMocks();
  setRestoreProgress(null);
  setServerMode('starting');
  await useWorkerDatabase();
  await dropOwnDatabases([liveSource, backupSource]);
}, HOOK_TIMEOUT);

afterAll(async () => {
  await closeAuth();
  await dropOwnDatabases();
  await admin(`DROP ROLE ${quote(role)}`);
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('on every connection that the app itself accepts', () => {
  const { host } = new URL(urlFor('x'));
  const socketDir = mkdtempSync('/tmp/rst-');
  const socket = net.createServer((client) => {
    const { hostname, port } = new URL(urlFor('x'));
    const server = net.connect(Number(port), hostname);
    client.pipe(server).pipe(client);
    for (const side of [client, server]) side.on('error', () => undefined);
  });

  beforeAll(() => new Promise<void>((done) => socket.listen(`${socketDir}/.s.PGSQL.5432`, done)));
  afterAll(async () => {
    socket.close();
    await rm(socketDir, { recursive: true, force: true });
  });

  it.each([
    ['a raw % in the password', '100%', `postgres://${role}:100%@${host}/${live}`],
    ['a socket URL', 'pw', `socket://${role}:pw@${socketDir}?db=${live}`],
  ])(
    'starts, backs up and restores with %s',
    async (_, password, url) => {
      await admin(`ALTER ROLE ${quote(role)} PASSWORD ${pg.escapeLiteral(password)}`);
      await copyDatabase(live, liveSource);
      await useUrl(url);

      await start();
      expect(await plays()).toBe(LIVE_PLAYS);

      const { metadata, filePath } = await createBackup();
      await queryIn(live, `DELETE FROM sessions WHERE started_at > now() - interval '5 days'`);
      expect(await plays()).toBeLessThan(LIVE_PLAYS);
      const check = await checkRestore(metadata);
      expect(check).toMatchObject({ ok: true });
      await orchestrateRestore(filePath, fakeApp(), metadata, metadata.database.timescaleVersion);
      await start();

      expect(await plays()).toBe(LIVE_PLAYS);
      expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'restored' });
    },
    TEST_TIMEOUT
  );
});

/** Refuse some of the connections the server opens beside its pool. */
function refuseConnections(refuse: (client: pg.Client) => boolean, error: Error): void {
  const { connect } = pg.Client.prototype;
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    if (!refuse(this)) return (connect as (...sent: unknown[]) => unknown).apply(this, args);
    const callback = args.at(-1);
    if (typeof callback === 'function') return (callback as (e: Error) => void)(error);
    return Promise.reject(error);
  } as never);
}

const applicationOf = (client: pg.Client) =>
  (client as unknown as { connectionParameters: { application_name?: string } })
    .connectionParameters.application_name;

describe('an ordinary start', () => {
  const denied = Object.assign(new Error('permission denied for database "postgres"'), {
    code: '42501',
  });
  const full = Object.assign(new Error('too many connections for role'), { code: '53300' });

  beforeEach(async () => {
    await copyDatabase(live, liveSource);
    await useDatabase(live);
  }, HOOK_TIMEOUT);

  it.each([
    ['_restore', 'may open neither postgres nor template1', denied],
    ['_before_restore', 'may open neither postgres nor template1', denied],
    ['_restore', 'gets no second connection', full],
    ['_before_restore', 'gets no second connection', full],
  ])(
    "is not stopped by someone else's %s when our user %s",
    async (suffix, _, error) => {
      await admin(`CREATE DATABASE ${quote(live + suffix)}`);
      await queryIn(live + suffix, 'CREATE TABLE notes (id int)');
      refuseConnections(
        (client) =>
          error === full
            ? applicationOf(client) === 'tracearr-restore'
            : ['postgres', 'template1'].includes(client.database ?? ''),
        error
      );
      const services = vi.fn(() => Promise.resolve());

      await start(services);
      vi.restoreAllMocks();

      expect(services).toHaveBeenCalledTimes(1);
      expect(await queryIn(live + suffix, 'SELECT * FROM notes')).toEqual([]);
    },
    TEST_TIMEOUT
  );

  it(
    'is not stopped by a user of ours that cannot be dropped',
    async () => {
      const made = databaseName('made');
      await admin(`CREATE ROLE ${quote(made)} NOLOGIN`);
      try {
        await admin(
          `COMMENT ON ROLE ${quote(made)} IS ${pg.escapeLiteral(`Tracearr restore of "${live}"`)}`
        );
        refuseConnections(
          (client) => ['postgres', 'template1'].includes(client.database ?? ''),
          denied
        );
        const services = vi.fn(() => Promise.resolve());

        await start(services);

        expect(services).toHaveBeenCalledTimes(1);
      } finally {
        vi.restoreAllMocks();
        await admin(`DROP ROLE ${quote(made)}`);
      }
    },
    TEST_TIMEOUT
  );
});

describe('on restored data', () => {
  async function useLive(): Promise<void> {
    await copyDatabase(live, liveSource);
    await useDatabase(live);
  }

  it(
    'reports the restore as done only after a whole start',
    async () => {
      await useLive();

      await restore();
      expect(getRestoreProgress()?.phase).toBe('restarting');
      expect(await getSetting('lastRestore')).not.toMatchObject({ outcome: 'restored' });
      expect(await ownDatabases()).toContain(previous);
      await start();

      await expectRestored();
    },
    TEST_TIMEOUT
  );

  it(
    'goes back at once when the data itself stops the start',
    async () => {
      await useLive();
      await restore();

      await start(fail(new TypeError('actions.map is not a function')));

      await expectOldData(/actions\.map is not a function/);
      expect(getRestoreProgress()).toMatchObject({ phase: 'failed', dataUnchanged: true });
      await start();
      await expectOldData(/actions\.map is not a function/);
    },
    TEST_TIMEOUT
  );

  it(
    'keeps the restored data when a migration waits for a lock that is still held',
    async () => {
      await useLive();
      const holder = new pg.Client({ connectionString: urlFor(live) });
      holder.on('error', () => undefined);
      // Shortly before the migrations
      vi.mocked(purgeRedisKeys).mockImplementationOnce(async () => {
        await holder.connect();
        await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        return 0;
      });

      await restore();
      expect(await noted(previous)).toMatchObject({
        starts: 1,
        reason: expect.stringContaining('lock timeout') as string,
      });
      expect(await plays()).toBe(BACKUP_PLAYS);
      expect(getRestoreProgress()?.phase).toBe('restarting');
      expect(getRestoreProgress()).not.toHaveProperty('dataUnchanged');
      await holder.end();
      await start();

      await expectRestored();
    },
    TEST_TIMEOUT
  );

  it(
    'keeps the restored data when the connection dies right after the swap',
    async () => {
      await useLive();
      const { query } = pg.Client.prototype;
      let renamed = false;
      let refused = 0;
      vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const answer = (query as (...sent: unknown[]) => unknown).apply(this, args);
        renamed ||= String(args[0]).includes(`TO ${quote(previous)}`);
        if (!renamed || refused > 0 || args[0] !== 'COMMIT') return answer;
        return (answer as Promise<unknown>).then(() => {
          refused = 1;
          throw new Error('Connection terminated unexpectedly');
        });
      } as never);
      // As many as the retries of the swap need, so that the database is back right after them
      refuseConnections(
        (client) => refused > 0 && applicationOf(client) === 'tracearr-restore' && refused++ < 9,
        new Error('Connection terminated unexpectedly')
      );

      await restore();
      expect(refused).toBeGreaterThanOrEqual(9);
      expect(getRestoreProgress()?.phase).toBe('restarting');
      expect(getRestoreProgress()).not.toHaveProperty('dataUnchanged');
      vi.restoreAllMocks();
      expect(await plays()).toBe(BACKUP_PLAYS);
      await start();

      await expectRestored();
    },
    TEST_TIMEOUT
  );

  it(
    'says that the database restarted when that is what cut off the last start',
    async () => {
      await useLive();
      await restore();
      const cutOff = { ...(await noted(previous)), starts: 5, databaseSince: '1577836800' };
      await admin(
        `COMMENT ON DATABASE ${quote(previous)} IS ${pg.escapeLiteral(`Tracearr restore of "${live}" ${JSON.stringify(cutOff)}`)}`
      );
      await forgetRestore();

      await start();

      await expectOldData(/5 tries.*The database stopped or restarted/);
    },
    TEST_TIMEOUT
  );

  it(
    'goes back after five starts that failed for reasons that might have passed',
    async () => {
      await useLive();
      await restore();

      for (let n = 1; n <= 4; n++) {
        await start(fail(lockTimeout()));
        expect(await plays()).toBe(BACKUP_PLAYS);
      }
      await start(fail(lockTimeout()));

      await expectOldData(/5 .*canceled by lock timeout/);
    },
    TEST_TIMEOUT
  );

  it(
    'goes back once the database can be reached, when it was still recovering on the last try',
    async () => {
      await useLive();
      await restore();
      for (let n = 1; n <= 4; n++) await start(fail(lockTimeout()));
      const { connect } = pg.Client.prototype;
      let recovering = false;
      vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        if (!recovering) return (connect as (...sent: unknown[]) => unknown).apply(this, args);
        const error = Object.assign(new Error('the database system is in recovery mode'), {
          code: '57P03',
        });
        const callback = args.at(-1);
        if (typeof callback === 'function') return (callback as (e: Error) => void)(error);
        return Promise.reject(error);
      } as never);

      await start(() => {
        recovering = true;
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      });
      recovering = false;
      expect(await plays()).toBe(BACKUP_PLAYS);
      expect(await plays(previous)).toBe(LIVE_PLAYS);
      expect(getRestoreProgress()).not.toHaveProperty('dataUnchanged');

      await start();
      await expectOldData(/5 tries/);
    },
    TEST_TIMEOUT
  );

  it(
    'still says why when the database went away right after going back',
    async () => {
      await useLive();
      await restore();
      const { connect, query } = pg.Client.prototype;
      let renamed = false;
      let away = false;
      const orAway = (send: unknown) =>
        function (this: pg.Client, ...args: unknown[]): unknown {
          if (away) {
            const err = new Error('Connection terminated unexpectedly');
            const callback = args.at(-1);
            if (typeof callback === 'function') return (callback as (e: Error) => void)(err);
            return Promise.reject(err);
          }
          const answer = (send as (...sent: unknown[]) => unknown).apply(this, args);
          renamed ||= String(args[0]).startsWith('ALTER DATABASE');
          if (!renamed || args[0] !== 'COMMIT') return answer;
          return (answer as Promise<unknown>).then((done) => {
            away = true;
            return done;
          });
        };
      vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(orAway(connect) as never);
      vi.spyOn(pg.Client.prototype, 'query').mockImplementation(orAway(query) as never);

      await start(
        fail(
          Object.assign(new Error('could not extend file: No space left on device'), {
            code: '53100',
          })
        )
      );
      vi.restoreAllMocks();
      await useDatabase(live);
      await start();

      await expectOldData(/No space left on device/);
    },
    TEST_TIMEOUT
  );

  it(
    'deletes nothing when going back fails, and goes back on the next start',
    async () => {
      await useLive();
      await restore();
      const inTheWay = `${live}_restore`;
      await admin(`CREATE DATABASE ${quote(inTheWay)}`);
      await queryIn(inTheWay, 'CREATE TABLE notes (id int)');

      await start(fail(new TypeError('damaged row')));
      expect(await plays()).toBe(BACKUP_PLAYS);
      expect(await plays(previous)).toBe(LIVE_PLAYS);
      expect(getRestoreProgress()?.phase).toBe('failed');
      expect(getRestoreProgress()).not.toHaveProperty('dataUnchanged');

      await admin(`DROP DATABASE ${quote(inTheWay)} WITH (FORCE)`);
      await start();
      await expectOldData(/damaged row/);
    },
    TEST_TIMEOUT
  );

  it(
    'never goes back once a start has finished, even when the old database could not be removed',
    async () => {
      await useLive();
      await restore();
      await admin(`ALTER DATABASE ${quote(previous)} ALLOW_CONNECTIONS false`);
      await start();
      expect(await ownDatabases()).toContain(previous);
      await queryIn(live, `DELETE FROM sessions WHERE media_title = 'Movie 3'`);

      await start(fail(new TypeError('damaged row')));
      expect(await plays()).toBe(BACKUP_PLAYS - 1);

      await admin(`ALTER DATABASE ${quote(previous)} ALLOW_CONNECTIONS true`);
      await start();
      expect(await plays()).toBe(BACKUP_PLAYS - 1);
      expect(await ownDatabases()).not.toContain(previous);
      expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'restored' });
    },
    TEST_TIMEOUT
  );

  it(
    'tries again to drop the old data while the server stays up',
    async () => {
      await useLive();
      await restore();
      const { query } = pg.Client.prototype;
      const drops = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        if (String(args[0]).startsWith('DROP DATABASE')) {
          return Promise.reject(new Error('Connection terminated unexpectedly'));
        }
        return (query as (...sent: unknown[]) => unknown).apply(this, args);
      } as never);
      await start();
      expect(await ownDatabases()).toContain(`${live}_restore`);

      drops.mockRestore();
      await confirmRestore(log);

      expect(await ownDatabases()).not.toContain(`${live}_restore`);
      expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'restored' });
    },
    TEST_TIMEOUT
  );

  it(
    'leaves the old data of a later restore alone when an earlier one is finished late',
    async () => {
      await useLive();
      const late: (() => void)[] = [];
      const { setTimeout: wait } = globalThis;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
        if (ms !== 60_000) return wait(run, ms);
        late.push(run);
        return wait(() => undefined, 0);
      }) as never);
      await restore();
      await admin(`ALTER DATABASE ${quote(previous)} ALLOW_CONNECTIONS false`);
      await start();
      await admin(`ALTER DATABASE ${quote(previous)} ALLOW_CONNECTIONS true`);
      await start();
      expect(late.length).toBeGreaterThan(0);

      await restore();
      late.forEach((run) => run());
      await new Promise((done) => wait(done, 3_000));

      expect(await plays(previous)).toBe(BACKUP_PLAYS);
      await start(fail(new TypeError('damaged row')));
      expect(await ownDatabases()).not.toContain(previous);
      expect(await getSetting('lastRestore')).toMatchObject({ outcome: 'failed' });
    },
    TEST_TIMEOUT
  );
});
