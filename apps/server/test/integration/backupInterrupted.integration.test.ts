/**
 * TimescaleDB's jobs are off while a backup runs. Whatever ends the backup command, they come back.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-backup-cut-${process.pid}`;
  return process.env.BACKUP_DIR;
});

import { closeAuth } from '../../src/lib/auth.js';
import { validateBackup } from '../../src/services/backup.js';
import { ADVISORY_LOCKS } from '../../src/db/advisoryLocks.js';
import {
  dumpWhole,
  resumeStoppedJobs,
  startJobsUnlessDumping,
} from '../../src/services/databaseDump.js';
import { getSetting, resetSettingsCache, setSetting } from '../../src/services/settings.js';
import {
  HOOK_TIMEOUT,
  admin,
  copyDatabase,
  databaseName,
  dropOwnDatabases,
  queryIn,
  scratchDir,
  seedPlays,
  urlFor,
  useDatabase,
  useWorkerDatabase,
} from './restoreFixtures.js';

const SERVER = join(import.meta.dirname, '../..');
const TEST_TIMEOUT = 60_000;
const live = databaseName('live');

interface Command {
  child: ChildProcess;
  dir: string;
  ended: Promise<number | null>;
}
const commands: Command[] = [];
let locker: pg.Client;

/** `scripts/backup.ts` in a process of its own, stopped at pg_dump's lock on a table. */
async function startBlocked(): Promise<Command> {
  await locker.query('BEGIN');
  await locker.query('LOCK TABLE automations IN ACCESS EXCLUSIVE MODE');
  const dir = scratchDir();
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/backup.ts', '--json'], {
    cwd: SERVER,
    env: { ...process.env, DATABASE_URL: urlFor(live), BACKUP_DIR: dir },
    stdio: 'ignore',
  });
  const command = {
    child,
    dir,
    ended: once(child, 'exit').then(([code]) => code as number | null),
  };
  commands.push(command);
  await vi.waitFor(async () => expect(await dumps(`wait_event_type = 'Lock'`)).toHaveLength(1), {
    timeout: 30_000,
    interval: 50,
  });
  return command;
}

const dumps = (where: string) =>
  admin(
    `SELECT 1 FROM pg_stat_activity
     WHERE datname = $1 AND application_name = 'pg_dump' AND ${where}`,
    [live]
  );

const jobsAreNoted = async () => {
  resetSettingsCache();
  return getSetting('jobsStoppedForDump');
};

/** What this process asked of the scheduler, which not every database of the test server has. */
const asked: string[] = [];

beforeEach(async () => {
  await copyDatabase(live);
  await seedPlays(live, 30);
  await useDatabase(live);
  locker = new pg.Client({ connectionString: urlFor(live) });
  locker.on('error', () => undefined);
  await locker.connect();
  asked.length = 0;
  const { query } = pg.Client.prototype;
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const action = /(start|stop)_background_workers/.exec(String(args[0]))?.[1];
    if (action) asked.push(action);
    return (query as (...sent: unknown[]) => unknown).apply(this, args);
  } as never);
}, HOOK_TIMEOUT);

afterEach(async () => {
  for (const { child } of commands.splice(0)) child.kill('SIGKILL');
  vi.restoreAllMocks();
  await locker.end().catch(() => undefined);
  await useWorkerDatabase();
  await dropOwnDatabases();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await closeAuth();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

/** Who holds or waits for the lock of a dump, and whether that keeps old rows from being cleaned up. */
const holders = () =>
  admin<{ mode: string; granted: boolean; keepsRows: boolean }>(
    `SELECT l.mode, l.granted, a.backend_xmin IS NOT NULL AS "keepsRows"
     FROM pg_locks l JOIN pg_stat_activity a USING (pid)
     WHERE l.locktype = 'advisory' AND a.datname = $1
       AND (l.classid::bigint << 32 | l.objid::bigint) = $2`,
    [live, ADVISORY_LOCKS.databaseDump]
  );

describe('the lock of a dump', () => {
  it(
    'is held all through it, and gone after it in a session that a pooler keeps',
    async () => {
      const kept: pg.Client[] = [];
      const { end } = pg.Client.prototype;
      vi.spyOn(pg.Client.prototype, 'end').mockImplementation(function (this: pg.Client) {
        if (this.database !== live) return (end as (this: pg.Client) => Promise<void>).call(this);
        kept.push(this);
        return Promise.resolve();
      } as never);
      try {
        await dumpWhole(async () => {
          expect(await holders()).toEqual([{ mode: 'ShareLock', granted: true, keepsRows: false }]);
          asked.length = 0;
          await startJobsUnlessDumping();
          expect(asked).toEqual([]);
        });
        await startJobsUnlessDumping();
        expect(asked).toContain('start');
        expect(await holders()).toEqual([]);
      } finally {
        vi.mocked(pg.Client.prototype.end).mockRestore();
        await Promise.all(kept.map((client) => client.end()));
      }
    },
    TEST_TIMEOUT
  );
});

describe('the jobs of TimescaleDB', () => {
  it(
    'come back with the next check after a backup command was killed',
    async () => {
      const { child, ended } = await startBlocked();
      child.kill('SIGKILL');
      await ended;
      expect(await jobsAreNoted()).toBe(true);

      await vi.waitFor(async () => {
        await resumeStoppedJobs();
        expect(asked).toEqual(['start']);
      }, 5_000);

      expect(await jobsAreNoted()).toBe(false);
      await resumeStoppedJobs();
      expect(asked).toEqual(['start']);
    },
    TEST_TIMEOUT
  );

  it(
    'stay off while a backup of another process goes on',
    async () => {
      const { dir, ended } = await startBlocked();

      await resumeStoppedJobs();
      await startJobsUnlessDumping();
      expect(asked).toEqual([]);
      expect(await jobsAreNoted()).toBe(true);

      await locker.query('COMMIT');
      expect(await ended).toBe(0);
      expect(await jobsAreNoted()).toBe(false);
      await startJobsUnlessDumping();
      expect(asked).toEqual(['start']);
      expect(readdirSync(dir).filter((name) => name.endsWith('.zip'))).toHaveLength(1);
    },
    TEST_TIMEOUT
  );

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'are put back by the command itself on %s, which ends pg_dump and leaves no file',
    async (signal, exitCode) => {
      const { child, dir, ended } = await startBlocked();

      child.kill(signal);

      expect(await ended).toBe(exitCode);
      expect(await jobsAreNoted()).toBe(false);
      await locker.query('COMMIT');
      await vi.waitFor(async () => expect(await dumps('true')).toEqual([]), 5_000);
      expect(readdirSync(dir, { recursive: true })).toEqual(['tmp']);
    },
    TEST_TIMEOUT
  );

  it('stay off when the owner stopped them', async () => {
    await queryIn(live, 'SELECT _timescaledb_functions.stop_background_workers()');
    asked.length = 0;

    await resumeStoppedJobs();

    expect(asked).toEqual([]);
  });

  it('wait for the aggregates of a restored backup, and are not forgotten', async () => {
    await setSetting('jobsStoppedForDump', true);
    await setSetting('aggregatesBehind', { plays: {}, library: '2026-01-01T00:00:00Z' });

    await resumeStoppedJobs();
    expect(asked).toEqual([]);

    await setSetting('aggregatesBehind', null);
    await resumeStoppedJobs();
    expect(asked).toEqual(['start']);
  });
});

it(
  'a backup lists the plays it holds, not the ones that arrived while it ran',
  async () => {
    const { dir, ended } = await startBlocked();
    await queryIn(
      live,
      `INSERT INTO sessions (id, server_id, server_user_id, session_key, state, media_type,
         media_title, rating_key, started_at, stopped_at, last_seen_at, duration_ms, ip_address)
       SELECT gen_random_uuid(), server_id, server_user_id, 'later-' || session_key, state, media_type,
         media_title, rating_key, started_at, stopped_at, last_seen_at, duration_ms, ip_address
       FROM sessions WHERE started_at > now() - interval '5 days'`
    );
    await locker.query('COMMIT');
    expect(await ended).toBe(0);

    const [zip = ''] = readdirSync(dir).filter((name) => name.endsWith('.zip'));
    const { metadata } = await validateBackup(join(dir, zip));
    expect(metadata?.counts.sessions).toBe(30);
  },
  TEST_TIMEOUT
);
