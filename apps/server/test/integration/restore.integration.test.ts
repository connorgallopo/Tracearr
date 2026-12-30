import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ZipArchive } from 'archiver';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { BackupMetadata } from '@tracearr/shared';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-restore-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
}));
vi.mock('../../src/db/timescale.js', async (original) => {
  const actual = await original<typeof import('../../src/db/timescale.js')>();
  return { ...actual, initTimescaleDB: vi.fn(actual.initTimescaleDB) };
});

import { closeAuth } from '../../src/lib/auth.js';
import { runStart, stopRecoveryLoop } from '../../src/lib/startSequence.js';
import { initTimescaleDB } from '../../src/db/timescale.js';
import { getServerMode, setServerMode } from '../../src/serverState.js';
import {
  getClientMajorVersion,
  listLeftoverRestorePoints,
  validateBackup,
} from '../../src/services/backup.js';
import {
  anythingToSettle,
  availableTimescaleVersions,
  checkRestore,
  finishRestore,
  loadBeside,
  markRestore,
  settleRestore,
  SUPERUSER_NEEDED,
  swapBack,
  swapIn,
} from '../../src/services/restoreDatabase.js';
import { orchestrateRestore, resumeRestore } from '../../src/services/restoreOrchestrator.js';
import { getSetting } from '../../src/services/settings.js';
import {
  HOOK_TIMEOUT,
  admin,
  backUpInUse,
  compressedChunks,
  contents,
  copyDatabase,
  createAtVersion,
  databaseName,
  dropOwnDatabases,
  extensionVersion,
  fakeApp,
  ownDatabases,
  queryIn,
  quote,
  scratchDir,
  sealSource,
  seedPlays,
  serverVersions,
  useDatabase,
  useUrl,
  useWorkerDatabase,
  urlFor,
  type Contents,
} from './restoreFixtures.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../src/db/migrations');
// CI runs this on two images, and both have the version that a 2.28.5 backup loads at
const NEIGHBOR_VERSION = '2.28.3';

interface Backup {
  zip: string;
  metadata: BackupMetadata;
  dumpPath: string;
  contents: Contents;
}

const source = databaseName('source');
const oldSource = databaseName('old');
const live = databaseName('live');
let newest: string;
let olderVersion: string;
let current: Backup;
let older: Backup;

async function backUp(name: string): Promise<Backup> {
  await useDatabase(name);
  return { ...(await backUpInUse()), contents: await contents(name) };
}

async function zipOf(metadata: BackupMetadata, dumpPath: string): Promise<string> {
  const zip = join(scratchDir(), 'backup.zip');
  await new Promise<void>((done, failed) => {
    const archive = new ZipArchive();
    archive.on('error', failed);
    archive.pipe(createWriteStream(zip).on('close', () => done()));
    archive.append(JSON.stringify(metadata), { name: 'metadata.json' });
    archive.file(dumpPath, { name: 'database.dump' });
    void archive.finalize();
  });
  return zip;
}

/** The current backup with the end of its dump missing. */
async function damagedZip(): Promise<string> {
  const cut = join(scratchDir(), 'database.dump');
  const dump = await readFile(current.dumpPath);
  await writeFile(cut, dump.subarray(0, Math.floor(dump.length * 0.7)));
  return zipOf(current.metadata, cut);
}

/** An old version that CREATE EXTENSION fails on although the server lists it, if there is one. */
async function firstUnloadable(versions: string[]): Promise<string | undefined> {
  const probe = databaseName('probe');
  for (const version of versions.toReversed().slice(0, 3)) {
    await admin(`CREATE DATABASE ${quote(probe)} TEMPLATE template0`);
    const loaded = await queryIn(probe, `CREATE EXTENSION timescaledb VERSION '${version}'`).then(
      () => true,
      () => false
    );
    await admin(`DROP DATABASE ${quote(probe)} WITH (FORCE)`);
    if (!loaded) return version;
  }
  return undefined;
}

/** A live database with more plays than the backups, so the two are easy to tell apart. */
async function startLive(name = live, from?: string): Promise<Contents> {
  await copyDatabase(name, from);
  if (!from) await seedPlays(name, 400);
  await useDatabase(name);
  return contents(name);
}

/** What the recovery loop does once a restore has handed over to it. */
async function startUp(): Promise<void> {
  const { log } = fakeApp();
  await runStart(log, {
    initializeServices: () => resumeRestore(log),
    initializePostListen: () => Promise.resolve(),
  });
  stopRecoveryLoop();
}

beforeAll(async () => {
  ({ newest, older: olderVersion } = await serverVersions());
  await copyDatabase(source);
  await seedPlays(source, 300);
  await createAtVersion(oldSource, olderVersion, MIGRATIONS);
  await seedPlays(oldSource, 250);
  current = await backUp(source);
  older = await backUp(oldSource);
  await useWorkerDatabase();
  expect(current.contents).toMatchObject({ plays: 300, users: 1, oddLines: 3 });
  expect(current.contents.bandwidthDays).toBeGreaterThan(100);
  await sealSource(source);
  await sealSource(oldSource);
}, HOOK_TIMEOUT);

afterEach(async () => {
  setServerMode('starting');
  await useWorkerDatabase();
  await dropOwnDatabases([source, oldSource]);
}, HOOK_TIMEOUT);

afterAll(async () => {
  await closeAuth();
  await dropOwnDatabases();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('restoring a backup', () => {
  it('replaces the live data with the backup made at the version the image has', async () => {
    await startLive();

    await orchestrateRestore(current.zip, fakeApp(), current.metadata, newest);
    await startUp();

    expect(await contents(live)).toEqual(current.contents);
    expect(await compressedChunks(live)).toBeGreaterThan(0);
    expect(await ownDatabases()).toEqual([live, oldSource, source].sort());
    expect(await getSetting('lastRestore')).toMatchObject({
      backupCreatedAt: current.metadata.createdAt,
      backupVersion: current.metadata.app.version,
      outcome: 'restored',
      reason: null,
      keptDatabase: null,
    });
    expect(await getSetting('jwtRevokedBefore')).not.toBeNull();
  }, 90_000);

  it('brings a backup from an older extension up to the version the image has', async () => {
    await startLive();

    await orchestrateRestore(older.zip, fakeApp(), older.metadata, olderVersion);
    await startUp();

    expect(await contents(live)).toEqual(older.contents);
    expect(await extensionVersion(live)).toBe(newest);
  }, 90_000);

  it('loads a backup at a neighbor of the version that made it', async () => {
    const unavailable = databaseName('unavailable');
    await createAtVersion(unavailable, NEIGHBOR_VERSION, MIGRATIONS);
    await seedPlays(unavailable, 250);
    const before = await contents(unavailable);
    await queryIn(
      unavailable,
      `UPDATE _timescaledb_catalog.metadata SET value = '2.28.5' WHERE key = 'timescaledb_version'`
    );
    const backup = await backUp(unavailable);
    await startLive();

    await swapIn(await loadBeside(backup.dumpPath, NEIGHBOR_VERSION, '2.28.5'));

    expect(await contents(live)).toEqual(before);
    expect(await extensionVersion(live)).toBe(newest);
  }, 90_000);

  it('keeps the owner, locale, comment, privileges and settings of the live database', async () => {
    const role = databaseName('role');
    await admin(`CREATE ROLE ${quote(role)}`);
    try {
      await admin(
        `CREATE DATABASE ${quote(live)} TEMPLATE template0 OWNER ${quote(role)} ENCODING 'SQL_ASCII'
         LC_COLLATE 'C' LC_CTYPE 'C' CONNECTION LIMIT 90`
      );
      await queryIn(live, 'CREATE TABLE sessions (id int); CREATE TABLE users (id uuid)');
      await admin(`COMMENT ON DATABASE ${quote(live)} IS 'It''s ours'`);
      await admin(`REVOKE CONNECT ON DATABASE ${quote(live)} FROM PUBLIC`);
      await admin(`GRANT CREATE ON DATABASE ${quote(live)} TO ${quote(role)} WITH GRANT OPTION`);
      await admin(`ALTER DATABASE ${quote(live)} SET search_path TO "$user", public, "Odd, one"`);
      await admin(`ALTER ROLE ${quote(role)} IN DATABASE ${quote(live)} SET work_mem TO '5MB'`);
      const describeDatabase = () =>
        admin(
          `SELECT pg_get_userbyid(datdba) AS owner, encoding, datcollate, datctype, datlocprovider,
             datconnlimit, shobj_description(d.oid, 'pg_database') AS comment,
             (SELECT array_agg(format('%s %s %s', grantee, privilege_type, is_grantable)
                ORDER BY grantee, privilege_type) FROM aclexplode(datacl)) AS privileges,
             (SELECT jsonb_agg(jsonb_build_array(setrole::regrole, setconfig) ORDER BY setrole)
                FROM pg_db_role_setting WHERE setdatabase = d.oid) AS settings
           FROM pg_database d WHERE datname = $1`,
          [live]
        );
      const before = await describeDatabase();
      await useDatabase(live);

      await swapIn(await loadBeside(current.dumpPath, newest, newest));

      expect(await describeDatabase()).toEqual(before);
      expect((await contents(live)).plays).toBe(current.contents.plays);
    } finally {
      await dropOwnDatabases([source, oldSource]);
      await admin(`DROP ROLE ${quote(role)}`);
    }
  }, 90_000);

  it('works for a database name that needs quoting', async () => {
    const name = databaseName('Odd "name" 100%');
    await startLive(name);
    const backup = await backUp(name);
    await queryIn(name, "DELETE FROM sessions WHERE started_at > now() - interval '20 days'");

    await orchestrateRestore(backup.zip, fakeApp(), backup.metadata, newest);
    await startUp();

    expect(await contents(name)).toEqual(backup.contents);
  }, 90_000);

  it('keeps two databases apart whose names only differ at the end of 63 bytes', async () => {
    const names = ['a', 'b'].map((end) => databaseName('é').padEnd(61, 'x') + end);
    let loaded: Awaited<ReturnType<typeof loadBeside>>;
    for (const name of names) {
      await startLive(name, source);
      loaded = await loadBeside(current.dumpPath, newest, newest);
    }
    expect(await ownDatabases()).toHaveLength(6);

    await finishRestore(await swapIn(loaded!));

    const left = await ownDatabases();
    expect(left).toHaveLength(5);
    expect(left).toEqual(expect.arrayContaining(names));
  }, 90_000);

  it('gives up no data from before any restore but its own', async () => {
    const before = await startLive();
    const id = await swapIn(await loadBeside(current.dumpPath, newest, newest));
    const previous = `${live}_before_restore`;

    expect(await finishRestore('another')).toEqual({ keptDatabase: null });
    await expect(swapBack('another', 'damaged row')).rejects.toThrow('belongs to another restore');
    await expect(markRestore('another', { verdict: 'keep' })).rejects.toThrow('another restore');

    expect(await contents(previous)).toEqual(before);
    expect(await settleRestore()).toEqual({ state: 'swapped', id, starts: 1 });
  }, 90_000);

  it('does not take a load that began since for its own swap back', async () => {
    await startLive();
    const id = await swapIn(await loadBeside(current.dumpPath, newest, newest));
    const other = await swapBackElsewhere();

    await expect(swapBack(id, 'damaged row')).rejects.toThrow('belongs to another restore');

    expect((await contents(live)).plays).toBe(300);
    expect(await ownDatabases()).toContain(other);

    /** Another server on the same database finishes this restore and begins the next. */
    async function swapBackElsewhere(): Promise<string> {
      await finishRestore(id);
      await loadBeside(current.dumpPath, newest, newest);
      return `${live}_restore`;
    }
  }, 90_000);

  it('refuses a database user that is no superuser, before anything is tried', async () => {
    const role = databaseName('plain');
    await admin(`CREATE ROLE ${quote(role)} CREATEDB LOGIN PASSWORD 'pw'`);
    try {
      await startLive();
      await admin(`ALTER DATABASE ${quote(live)} OWNER TO ${quote(role)}`);
      const url = new URL(urlFor(live));
      url.username = role;
      url.password = 'pw';
      await useUrl(url.toString());

      expect(await checkRestore(current.metadata)).toEqual({
        ok: false,
        message: SUPERUSER_NEEDED,
      });
    } finally {
      await useWorkerDatabase();
      await dropOwnDatabases([source, oldSource]);
      await admin(`DROP ROLE ${quote(role)}`);
    }
  }, 90_000);

  it('swaps while another client keeps reconnecting', async () => {
    await startLive();
    const loaded = await loadBeside(current.dumpPath, newest, newest);
    let stop = false;
    const seen: number[] = [];
    const client = (async () => {
      while (!stop) {
        await queryIn<{ n: number }>(
          live,
          'SELECT count(*)::int AS n, pg_sleep(0.02) FROM sessions'
        )
          .then(([row]) => seen.push(row!.n))
          .catch(() => undefined);
      }
    })();

    const id = await swapIn(loaded);
    await vi.waitFor(() => expect(seen.at(-1)).toBe(300), 10_000);
    await swapBack(id, 'damaged row');
    await vi.waitFor(() => expect(seen.at(-1)).toBe(400), 10_000);
    stop = true;
    await client;

    expect(new Set(seen)).toEqual(new Set([400, 300]));
  }, 90_000);

  it('keeps the old database when it holds a schema that is not ours', async () => {
    const before = await startLive();
    await queryIn(live, 'CREATE SCHEMA grafana; CREATE TABLE grafana.notes (id int)');

    await orchestrateRestore(current.zip, fakeApp(), current.metadata, newest);
    await startUp();

    const kept = (await getSetting('lastRestore'))?.keptDatabase;
    expect(kept).toMatch(new RegExp(`^${live}_kept_\\d{14}$`));
    expect(await contents(kept!)).toEqual(before);
    expect(
      await admin(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = $1 AND backend_type = 'TimescaleDB Background Worker Scheduler'`,
        [kept]
      )
    ).toEqual([]);
    expect(await contents(live)).toEqual(current.contents);
    await startUp();
    expect(await ownDatabases()).toContain(kept);
  }, 90_000);
});

describe('a restore that fails', () => {
  async function expectLiveUntouched(before: Contents, reason: RegExp): Promise<void> {
    expect(await contents(live)).toEqual(before);
    expect(await ownDatabases()).toEqual([live, oldSource, source].sort());
    expect(await getSetting('lastRestore')).toMatchObject({
      backupVersion: current.metadata.app.version,
      outcome: 'failed',
      reason: expect.stringMatching(reason) as string,
      keptDatabase: null,
    });
  }

  it('leaves the live rows alone when the dump is damaged', async () => {
    const before = await startLive();

    await orchestrateRestore(await damagedZip(), fakeApp(), current.metadata, newest);

    await expectLiveUntouched(before, /pg_restore/);
  }, 90_000);

  it('leaves a live database whose extension is older than the image alone', async () => {
    const before = await startLive(live, oldSource);

    await orchestrateRestore(await damagedZip(), fakeApp(), current.metadata, newest);

    await expectLiveUntouched(before, /pg_restore/);
    expect(await extensionVersion(live)).toBe(olderVersion);
  }, 90_000);

  it('leaves the live rows alone when the program loading the backup dies midway', async () => {
    const slow = databaseName('slow');
    await copyDatabase(slow, source);
    // Loading the row waits in the check, long enough for the kill to come in between
    await queryIn(
      slow,
      `CREATE FUNCTION wait() RETURNS boolean LANGUAGE sql AS 'SELECT true';
       CREATE TABLE slow_load (i int CHECK (wait()));
       INSERT INTO slow_load VALUES (1);
       CREATE OR REPLACE FUNCTION wait() RETURNS boolean LANGUAGE plpgsql
         AS 'BEGIN PERFORM pg_sleep(60); RETURN true; END'`
    );
    const backup = await backUp(slow);
    await useWorkerDatabase();
    await admin(`DROP DATABASE ${quote(slow)} WITH (FORCE)`);
    const before = await startLive();
    const restoring = orchestrateRestore(backup.zip, fakeApp(), backup.metadata, newest);
    await vi.waitFor(
      async () => {
        const rows = await admin(
          `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event = 'PgSleep'`,
          [`${live}_restore`]
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 60_000, interval: 100 }
    );
    const children = execFileSync('pgrep', ['-P', String(process.pid), '-l']).toString();
    const running = /(\d+) psql/.exec(children) ?? /(\d+) pg_restore/.exec(children);
    process.kill(Number(running![1]), 'SIGKILL');

    await restoring;

    const clientMajor = await getClientMajorVersion('pg_restore');
    const { pgVersion } = current.metadata.database;
    const loader = clientMajor >= 17 && parseInt(pgVersion, 10) < 17 ? 'psql' : 'pg_restore';
    await expectLiveUntouched(before, new RegExp(`^${loader} failed \\(SIGKILL\\)`));
  }, 90_000);

  it('never enters maintenance when pg_restore cannot read the dump', async () => {
    const before = await startLive();
    setServerMode('ready');
    const junk = join(scratchDir(), 'database.dump');
    await writeFile(junk, 'not a dump');

    const zip = await zipOf(current.metadata, junk);
    await orchestrateRestore(zip, fakeApp(), current.metadata, newest);

    await expectLiveUntouched(before, /pg_restore cannot read the backup/);
    expect(getServerMode()).toBe('ready');
  }, 90_000);

  it('never enters maintenance when the backup cannot be unpacked', async () => {
    const before = await startLive();
    setServerMode('ready');

    await orchestrateRestore('/nowhere.zip', fakeApp(), current.metadata, newest);

    await expectLiveUntouched(before, /ENOENT/);
    expect(getServerMode()).toBe('ready');
  }, 90_000);

  it('refuses a dump that holds no Tracearr tables', async () => {
    const empty = databaseName('empty');
    await admin(`CREATE DATABASE ${quote(empty)} TEMPLATE template0`);
    await queryIn(empty, 'CREATE EXTENSION timescaledb');
    const dumpPath = join(scratchDir(), 'database.dump');
    execFileSync('pg_dump', ['-Fc', '-f', dumpPath, '-d', urlFor(empty)]);
    const before = await startLive();

    await expect(loadBeside(dumpPath, newest, newest)).rejects.toThrow(
      'The backup does not contain a Tracearr database'
    );

    expect(await contents(live)).toEqual(before);
    expect(await ownDatabases()).not.toContain(`${live}_restore`);
  }, 90_000);

  it('puts the old rows back when migrations fail on the restored data', async () => {
    const unmigratable = databaseName('unmigratable');
    await copyDatabase(unmigratable, source);
    // With the journal gone every migration runs again, and the first finds its tables in place
    await queryIn(unmigratable, 'TRUNCATE drizzle.__drizzle_migrations');
    const backup = await backUp(unmigratable);
    await useWorkerDatabase();
    await admin(`DROP DATABASE ${quote(unmigratable)} WITH (FORCE)`);
    const before = await startLive();

    await orchestrateRestore(backup.zip, fakeApp(), backup.metadata, newest);

    await expectLiveUntouched(before, /already exists/);
  }, 90_000);

  it('puts the old rows back when TimescaleDB cannot be set up on the restored data', async () => {
    const before = await startLive();
    vi.mocked(initTimescaleDB).mockRejectedValueOnce(
      Object.assign(new Error('no hypertable today'), { code: 'TS101' })
    );

    await orchestrateRestore(current.zip, fakeApp(), current.metadata, newest);

    await expectLiveUntouched(before, /no hypertable today/);
  }, 90_000);
});

it('lists restore points that older versions left, by name', async () => {
  await writeFile(join(backupDir, 'restore-point-20260711-120000.dump'), '');

  expect(await listLeftoverRestorePoints()).toEqual(['restore-point-20260711-120000.dump']);
});

describe('checking a backup before maintenance begins', () => {
  it('refuses a backup from a newer PostgreSQL than this server', async () => {
    const zip = await zipOf(withDatabase({ pgVersion: '99.1' }), current.dumpPath);

    expect((await validateBackup(zip)).errors).toEqual([
      expect.stringMatching(/created on PostgreSQL 99 but this server runs PostgreSQL \d+/),
    ]);
  });

  const withDatabase = (database: Partial<BackupMetadata['database']>): BackupMetadata => ({
    ...current.metadata,
    database: { ...current.metadata.database, ...database },
  });

  it('accepts a backup this server can load', async () => {
    await startLive();
    expect(await checkRestore(older.metadata)).toEqual({ ok: true, loadAt: olderVersion });
  });

  it.each([
    [
      '2.99.0',
      /made with TimescaleDB 2\.99\.0.*newest.*is 2\.\d+\.\d+\. Update the database image/,
    ],
    ['2.20.99', /made with TimescaleDB 2\.20\.99.*does not include/],
    ['unknown', /does not say which TimescaleDB version/],
  ])(
    'refuses a backup made with TimescaleDB %s and says why',
    async (timescaleVersion, message) => {
      await startLive();
      expect(await checkRestore(withDatabase({ timescaleVersion }))).toEqual({
        ok: false,
        message: expect.stringMatching(message) as string,
      });
    }
  );

  it('refuses a version the server lists but cannot load, before anything stops', async () => {
    const versions = await availableTimescaleVersions();
    const unloadable = await firstUnloadable(versions);
    // The PostgreSQL 15 image can load everything it lists
    if (!unloadable) return;
    const before = await startLive();

    expect(await checkRestore(withDatabase({ timescaleVersion: unloadable }))).toEqual({
      ok: false,
      message: expect.stringContaining(`made with TimescaleDB ${unloadable}, which`) as string,
    });

    expect(await contents(live)).toEqual(before);
    expect(await ownDatabases()).toEqual([live, oldSource, source].sort());
  }, 90_000);

  it('refuses when the PostgreSQL client tools are missing', async () => {
    await startLive();
    vi.stubEnv('PATH', '/nowhere');
    try {
      expect(await checkRestore(current.metadata)).toEqual({
        ok: false,
        message: expect.stringMatching(/client tools.*pg_restore not found/) as string,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses when the database server has no room for a second copy', async () => {
    await startLive();
    expect(await checkRestore(withDatabase({ databaseSize: 1024 ** 5 }))).toEqual({
      ok: false,
      message: expect.stringMatching(/1048578\.0 GB.*free/) as string,
    });
  });

  it('carries on when the database server does not say how much room it has', async () => {
    await startLive();
    const { query } = pg.Client.prototype;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      if (String(args[0]).includes('FROM PROGRAM')) return Promise.reject(new Error('no df here'));
      return (query as (...sent: unknown[]) => unknown).apply(this, args);
    } as never);

    expect(await checkRestore(withDatabase({ databaseSize: 1024 ** 5 }))).toMatchObject({
      ok: true,
    });
  });

  it.each(['_restore', '_before_restore'])(
    'refuses to touch a database someone else named %s',
    async (suffix) => {
      await startLive();
      await admin(`CREATE DATABASE ${quote(live + suffix)}`);
      await queryIn(live + suffix, 'CREATE TABLE notes (id int)');

      expect(await checkRestore(current.metadata)).toEqual({
        ok: false,
        message: expect.stringContaining(`"${live}${suffix}"`) as string,
      });
      await expect(loadBeside(current.dumpPath, newest, newest).then(swapIn)).rejects.toThrow(
        `"${live}${suffix}"`
      );
      expect(await queryIn(live + suffix, 'SELECT * FROM notes')).toEqual([]);
    },
    90_000
  );
});

describe('settling a restore at startup', () => {
  it('reports nothing on an ordinary start', async () => {
    await startLive();
    expect(await settleRestore()).toEqual({ state: 'none' });
  });

  it.each(['_restore', '_before_restore'])(
    'starts normally next to a database someone else named %s',
    async (suffix) => {
      const before = await startLive();
      await admin(`CREATE DATABASE ${quote(live + suffix)}`);
      await queryIn(live + suffix, 'CREATE TABLE notes (id int)');

      expect(await settleRestore()).toEqual({ state: 'none' });
      expect(await finishRestore('any')).toEqual({ keptDatabase: null });

      expect(await ownDatabases()).toContain(live + suffix);
      expect(await contents(live)).toEqual(before);
    }
  );

  it("does not take another user's database for the data from before a restore", async () => {
    const before = await startLive();
    const role = `${live}_other`;
    await admin(`CREATE ROLE ${quote(role)}`);
    onTestFinished(() => admin(`DROP ROLE ${quote(role)}`).then(() => undefined));
    const beside = `${live}_before_restore`;
    await admin(`CREATE DATABASE ${quote(beside)} OWNER ${quote(role)}`);
    onTestFinished(() => admin(`DROP DATABASE IF EXISTS ${quote(beside)}`).then(() => undefined));
    await queryIn(beside, 'CREATE TABLE sessions (id int)');
    const mark = `Tracearr restore of "${live}" {"id":"x","verdict":"undo"}`;
    await admin(`COMMENT ON DATABASE ${quote(beside)} IS ${pg.escapeLiteral(mark)}`);

    expect(await anythingToSettle()).not.toBe('restore');
    expect(await settleRestore()).toEqual({ state: 'none' });

    expect(await ownDatabases()).toContain(beside);
    expect(await contents(live)).toEqual(before);
  });

  it("never opens another user's database, not even to see whether it is empty", async () => {
    await startLive();
    const role = `${live}_other`;
    await admin(`CREATE ROLE ${quote(role)}`);
    onTestFinished(() => admin(`DROP ROLE ${quote(role)}`).then(() => undefined));
    const beside = [`${live}_restore`, `${live}_before_restore`];
    for (const name of beside) {
      await admin(`CREATE DATABASE ${quote(name)} OWNER ${quote(role)}`);
      onTestFinished(() => admin(`DROP DATABASE IF EXISTS ${quote(name)}`).then(() => undefined));
    }
    const mark = `Tracearr restore of "${live}" {"id":"x","verdict":"undo"}`;
    await admin(`COMMENT ON DATABASE ${quote(beside[1]!)} IS ${pg.escapeLiteral(mark)}`);

    expect(await settleRestore()).toEqual({ state: 'none' });
    expect(await checkRestore(current.metadata)).toMatchObject({ ok: false });
    await expect(loadBeside(current.dumpPath, newest, newest)).rejects.toThrow();

    const opened = await admin(
      'SELECT datname, sessions::int FROM pg_stat_database WHERE datname = ANY($1) ORDER BY datname',
      [beside]
    );
    expect(opened).toEqual([...beside].reverse().map((datname) => ({ datname, sessions: 0 })));
  });

  it('never runs a function that somebody put into the postgres database', async () => {
    const before = await startLive();
    // The text makes PostgreSQL prefer it over its own, which takes a name
    await admin(`CREATE FUNCTION public.shobj_description(oid, text) RETURNS text AS $$
      BEGIN
        IF current_setting('application_name') = 'tracearr-restore' THEN
          RAISE EXCEPTION 'ran with the rights of Tracearr';
        END IF;
        RETURN pg_catalog.shobj_description($1, $2::name);
      END $$ LANGUAGE plpgsql`);
    onTestFinished(() =>
      admin('DROP FUNCTION public.shobj_description(oid, text)').then(() => undefined)
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const id = await swapIn(await loadBeside(current.dumpPath, newest, newest));
    expect(await settleRestore()).toEqual({ state: 'swapped', id, starts: 1 });
    await markRestore(id, { verdict: 'undo' });
    await settleRestore();

    expect(JSON.stringify(logged.mock.calls)).not.toContain('ran with the rights');
    logged.mockRestore();
    expect(await contents(live)).toEqual(before);
  }, 90_000);

  describe('when the owner of the live database is changed by hand after a swap', () => {
    async function changeOwner(from: string, to: string): Promise<string> {
      for (const name of new Set([from, to])) {
        if (name === 'test') continue;
        await admin(`CREATE ROLE ${quote(name)}`);
        onTestFinished(async () => {
          await useWorkerDatabase();
          await dropOwnDatabases([source, oldSource]);
          await admin(`DROP ROLE ${quote(name)}`);
        });
      }
      await startLive();
      await admin(`ALTER DATABASE ${quote(live)} OWNER TO ${quote(from)}`);
      const id = await swapIn(await loadBeside(current.dumpPath, newest, newest));
      await admin(`ALTER DATABASE ${quote(live)} OWNER TO ${quote(to)}`);
      return id;
    }

    it('still knows the data from before when a superuser owns it', async () => {
      const id = await changeOwner('test', databaseName('new_owner'));

      expect(await anythingToSettle()).toBe('restore');
      expect(await settleRestore()).toEqual({ state: 'swapped', id, starts: 1 });
    }, 90_000);

    it('leaves it alone when it cannot tell, and says how to go on', async () => {
      const [from, to] = [databaseName('old_owner'), databaseName('new_owner')];
      const id = await changeOwner(from, to);
      const previous = `${live}_before_restore`;
      const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const howTo = `ALTER DATABASE ${quote(previous)} OWNER TO ${quote(to)}`;

      expect(await settleRestore()).toEqual({ state: 'none' });

      expect(said).toHaveBeenCalledWith(expect.stringContaining(howTo));
      expect(await checkRestore(current.metadata)).toEqual({
        ok: false,
        message: expect.stringContaining(howTo) as string,
      });
      expect((await contents(previous)).plays).toBe(400);
      await admin(howTo);
      expect(await settleRestore()).toEqual({ state: 'swapped', id, starts: 1 });
    }, 90_000);

    it('sets up no new install when nothing is live beside it', async () => {
      const [from, to] = [databaseName('old_owner'), databaseName('new_owner')];
      await changeOwner(from, to);
      await useWorkerDatabase();
      await admin(`DROP DATABASE ${quote(live)} WITH (FORCE)`);
      await admin(`CREATE DATABASE ${quote(live)} OWNER ${quote(to)}`);
      await useDatabase(live);

      await expect(resumeRestore(fakeApp().log)).rejects.toThrow('_before_restore');

      expect((await contents(`${live}_before_restore`)).plays).toBe(400);
    }, 90_000);
  });

  it('clears an empty database that a restore had only just created', async () => {
    await startLive();
    await admin(`CREATE DATABASE ${quote(`${live}_restore`)} TEMPLATE template0`);

    expect(await checkRestore(current.metadata)).toMatchObject({ ok: true });
    expect(await settleRestore()).toEqual({ state: 'none' });

    expect(await ownDatabases()).not.toContain(`${live}_restore`);
  });

  it('clears a database whose removal was cut off, though nothing marks it as ours', async () => {
    await startLive();
    const halfGone = `${live}_restore`;
    await admin(`CREATE DATABASE ${quote(halfGone)}`);
    await queryIn(halfGone, 'CREATE TABLE sessions (id int)');
    await admin('UPDATE pg_database SET datconnlimit = -2 WHERE datname = $1', [halfGone]);

    expect(await checkRestore(current.metadata)).toMatchObject({ ok: true });

    expect(await ownDatabases()).not.toContain(halfGone);
  });

  it('sets up a new install next to an empty database of the same name', async () => {
    await admin(`CREATE DATABASE ${quote(live)}`);
    await admin(`CREATE DATABASE ${quote(`${live}_restore`)} TEMPLATE template0`);
    await useDatabase(live);

    expect(await settleRestore()).toEqual({ state: 'none' });
  });

  it('goes back to the old data when the database that went live has nothing in it', async () => {
    const before = await startLive();
    await swapIn(await loadBeside(current.dumpPath, newest, newest));
    await queryIn(live, 'DROP SCHEMA public CASCADE');

    expect(await settleRestore()).toMatchObject({ state: 'undone' });

    expect(await contents(live)).toEqual(before);
    expect(await ownDatabases()).toEqual([live, oldSource, source].sort());
  }, 90_000);

  it('removes what a cut off backup or restore had unpacked, and nothing that is in use', async () => {
    await startLive();
    const folder = async (name: string, untouchedMinutes: number) => {
      const path = join(backupDir, 'tmp', name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'database.dump'), '');
      const when = new Date(Date.now() - untouchedMinutes * 60_000);
      await utimes(join(path, 'database.dump'), when, when);
      await utimes(path, when, when);
      return path;
    };
    const old = [await folder('tracearr-restore-cut', 60), await folder('tracearr-backup-cut', 60)];
    const kept = [
      await folder('tracearr-restore-elsewhere', 1),
      await folder('tracearr-backup-elsewhere', 1),
      await folder('something-of-the-owner', 60),
    ];

    await resumeRestore(fakeApp().log);

    await vi.waitFor(() => expect(old.map(existsSync)).toEqual([false, false]));
    expect(kept.map(existsSync)).toEqual([true, true, true]);
  });

  it('refuses to start on an empty database while a restore is left over', async () => {
    await startLive();
    await loadBeside(current.dumpPath, newest, newest);
    await useWorkerDatabase();
    await admin(`DROP DATABASE ${quote(live)} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${quote(live)}`);
    await useDatabase(live);

    await expect(resumeRestore(fakeApp().log)).rejects.toThrow(`"${live}" is empty`);

    expect(await ownDatabases()).toContain(`${live}_restore`);
  }, 90_000);
});
