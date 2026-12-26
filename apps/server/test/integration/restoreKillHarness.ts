/**
 * Cuts a restore off before every statement that changes something, starts again, and reports which
 * data is live. A kill before a read leaves the same databases as one before the next change.
 */

import pg from 'pg';
import { expect, vi } from 'vitest';
import { closeAuth } from '../../src/lib/auth.js';
import { loadBeside } from '../../src/services/restoreDatabase.js';
import { confirmRestore, resumeRestore } from '../../src/services/restoreOrchestrator.js';
import { getSetting, setSetting } from '../../src/services/settings.js';
import {
  admin,
  backUpInUse,
  contents,
  copyDatabase,
  databaseName,
  dropOwnDatabases,
  fakeApp,
  ownDatabases,
  quote,
  sealSource,
  seedPlays,
  serverVersions,
  useDatabase,
  useWorkerDatabase,
} from './restoreFixtures.js';

export const LOOP_TIMEOUT = 240_000;
export const LIVE_PLAYS = 40;
export const BACKUP_PLAYS = 30;

const liveSource = databaseName('before');
const backupSource = databaseName('backup');
export const live = databaseName('live');
const loadedSource = databaseName('loaded');
let loadedComment: string;
const SOURCES = [liveSource, backupSource, loadedSource];
let dumpPath: string;
let version: string;

type AnyFunction = (...args: unknown[]) => unknown;

/** Of what a restore sends, only these selects do more than read. */
const CHANGES =
  /^(?!SELECT|BEGIN|SHOW|SET search_path)|_background_workers|_restore\(\)|pg_terminate_backend/;

/**
 * Stands in for the application or PostgreSQL going away: from the nth change a restore sends on,
 * every statement and every new connection fails until `revive`. Closing the connections is what
 * makes the server roll back, as it does when either side is killed.
 */
class Killer {
  private countdown = Infinity;
  dead = false;
  /** The statement that never reached the server, or null when the run got to its end. */
  stoppedAt: string | null = null;

  constructor() {
    this.wrap('query');
    this.wrap('connect');
  }

  private wrap(method: 'query' | 'connect'): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const killer = this;
    const prototype = pg.Client.prototype as unknown as Record<typeof method, AnyFunction>;
    const original = prototype[method];
    prototype[method] = function (this: pg.Client, ...args: unknown[]) {
      const ours =
        (this as unknown as { connectionParameters: { application_name?: string } })
          .connectionParameters.application_name === 'tracearr-restore';
      const text = String(args[0]).replace(/\s+/g, ' ');
      const counts = ours && method === 'query' && CHANGES.test(text);
      if (counts && !killer.dead && --killer.countdown <= 0) killer.kill(text.slice(0, 90));
      if (!killer.dead) return original.apply(this, args);
      const error = new Error('killed');
      const callback = args.at(-1);
      if (typeof callback === 'function') return void (callback as AnyFunction)(error);
      return Promise.reject(error);
    };
  }

  kill(stoppedAt: string): void {
    this.dead = true;
    this.stoppedAt = stoppedAt;
  }

  before(statement: number): void {
    this.countdown = statement;
    this.stoppedAt = null;
  }

  revive(): void {
    this.countdown = Infinity;
    this.dead = false;
  }
}

export const killer = new Killer();

export const load = () => loadBeside(dumpPath, version, version);

/** What `load` leaves behind, copied, which is several times faster. */
export async function copyLoaded(): Promise<{ id: string }> {
  await copyDatabase(`${live}_restore`, loadedSource);
  await admin(
    `COMMENT ON DATABASE ${quote(`${live}_restore`)} IS ${pg.escapeLiteral(loadedComment)}`
  );
  return JSON.parse(loadedComment.slice(loadedComment.indexOf('{'))) as { id: string };
}

/** A start of the application, as far as a restore is concerned. */
export async function start(): Promise<void> {
  const { log } = fakeApp();
  await resumeRestore(log);
  await confirmRestore(log);
}

export async function setUpSources(): Promise<void> {
  ({ newest: version } = await serverVersions());
  await copyDatabase(liveSource);
  await seedPlays(liveSource, LIVE_PLAYS);
  await copyDatabase(backupSource);
  await seedPlays(backupSource, BACKUP_PLAYS);
  await useDatabase(backupSource);
  ({ dumpPath } = await backUpInUse());
  await useWorkerDatabase();
  await sealSource(liveSource);
  await sealSource(backupSource);

  await resetLive();
  await load();
  const [loaded] = await admin<{ comment: string }>(
    `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
    [`${live}_restore`]
  );
  loadedComment = loaded!.comment;
  await sealSource(`${live}_restore`);
  await admin(`ALTER DATABASE ${quote(`${live}_restore`)} RENAME TO ${quote(loadedSource)}`);
}

export async function tearDownSources(): Promise<void> {
  await useWorkerDatabase();
  await closeAuth();
  await dropOwnDatabases();
}

export async function resetLive(): Promise<void> {
  await useWorkerDatabase();
  await dropOwnDatabases(SOURCES);
  await copyDatabase(live, liveSource);
  await useDatabase(live);
  await setSetting('lastRestore', {
    at: '2026-12-26T12:00:00.000Z',
    backupCreatedAt: '2026-12-25T12:00:00.000Z',
    backupVersion: 'v3.4.0',
    outcome: 'failed',
    reason: 'cut off',
    keptDatabase: null,
  });
}

/** Start again after a kill and say which data is live. Anything else fails the test. */
export async function dataAfterNextStart(): Promise<'old' | 'restored'> {
  killer.revive();
  await useDatabase(live);
  await start();

  const { plays, users } = await contents(live);
  expect(users).toBe(1);
  expect([LIVE_PLAYS, BACKUP_PLAYS]).toContain(plays);
  expect(await ownDatabases()).toEqual([...SOURCES, live].sort());
  const data = plays === LIVE_PLAYS ? 'old' : 'restored';
  expect((await getSetting('lastRestore'))?.outcome).toBe(data === 'old' ? 'failed' : 'restored');
  return data;
}

/** The data that was live after each kill, in the order of the statements. */
export async function killBeforeEachStatement(
  prepare: () => Promise<unknown>,
  run: () => Promise<unknown>
): Promise<string> {
  const outcomes: { stoppedAt: string; data: string }[] = [];
  // Nothing answers after a kill, so there is no point in waiting between the swap's retries
  const { setTimeout: wait } = globalThis;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
    wait(run, killer.dead && (ms ?? 0) <= 1_000 ? 0 : ms)) as never);
  for (let statement = 1; ; statement++) {
    await resetLive();
    await prepare();
    killer.before(statement);
    const error = await run().then(
      () => null,
      (err: unknown) => err
    );
    const { stoppedAt } = killer;
    if (stoppedAt === null) {
      expect(error).toBeNull();
      break;
    }
    outcomes.push({ stoppedAt, data: await dataAfterNextStart() });
  }
  if (process.env.DEBUG) console.table(outcomes);
  return outcomes.map(({ data }) => data).join(' ');
}
