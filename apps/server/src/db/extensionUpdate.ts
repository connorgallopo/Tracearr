/**
 * Brings the TimescaleDB extension of a database to the version its server ships. A newer database
 * image never does that itself: it may lack the library of the old version, and then nothing can be
 * read, or it has it and TimescaleDB quietly runs no jobs for an old version on a new PostgreSQL.
 */

import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { isNewerVersion } from '@tracearr/shared';
import { mayPass, PassingFailure } from '../lib/passingFailure.js';
import { db } from './client.js';
import {
  cancelRunning,
  liveDatabaseName,
  missingTimescaleLibrary,
  READABLE,
  UNNAMED,
  withDatabase,
} from './connection.js';

const EXTENSIONS = ['timescaledb', 'timescaledb_toolkit'];

export interface UpdateLog {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

interface Extension {
  name: string;
  installed: string;
  /** What the server ships, or null when it has no library for `installed` and answers nothing. */
  offered: string | null;
}

/** TIMESCALEDB_AUTO_UPDATE=false turns it off. */
export function mayUpdateTimescale(): boolean {
  const setting = process.env.TIMESCALEDB_AUTO_UPDATE?.trim().toLowerCase() ?? '';
  return !['false', '0', 'no', 'off'].includes(setting);
}

const isBehind = ({ installed, offered }: Extension) =>
  offered === null || isNewerVersion(offered, installed);

export interface UpdateLimits {
  /** Another program can hold a lock for good. PostgreSQL waits this long for each. */
  lockTimeout?: string;
  /** For the whole update, because a pooler may drop the setting above. */
  giveUpAfterMs?: number;
}

/** An update of 1,500 compressed chunks takes about a second. */
const LIMITS = { lockTimeout: '30s', giveUpAfterMs: 120_000 };
const CANCEL_GRACE_MS = 5_000;

/**
 * Beside running services. PostgreSQL looks for deadlocks after a second and ends whoever looks
 * first, so with less than that it is nearly always the update that gives way.
 */
const TRY_LIMITS = { lockTimeout: '800ms', giveUpAfterMs: 5_000 };

/** On a session that has run nothing, as far as that is up to us. */
const inFreshSession = <T>(
  database: string,
  run: (client: pg.Client) => Promise<T>,
  lockTimeout = LIMITS.lockTimeout
): Promise<T> =>
  withDatabase(database, UNNAMED, run, {
    settings: { lock_timeout: lockTimeout, statement_timeout: '0' },
    connectionTimeoutMillis: 10_000,
  });

async function readExtensions(database: string): Promise<Extension[]> {
  try {
    return await inFreshSession(database, async (client) => {
      await client.query(READABLE);
      const { rows } = await client.query<Extension>(
        `SELECT name, installed_version AS installed, default_version AS offered
         FROM pg_available_extensions WHERE name = ANY($1) AND installed_version IS NOT NULL`,
        [EXTENSIONS]
      );
      return rows;
    });
  } catch (err) {
    const installed = missingTimescaleLibrary(err);
    if (!installed) throw err;
    return [{ name: 'timescaledb', installed, offered: null }];
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

const updateOf = (name: string) => `ALTER EXTENSION ${name} UPDATE`;

const byHand = (database: string, name: string) =>
  `psql -X -d "${database}" -c '${updateOf(name)}'`;

/** More than a pooler keeps open for one user as a rule. */
const MAX_USED_SESSIONS = 50;

/** What TimescaleDB answers in a session that has run anything before, which a pooler hands out. */
const wasUsedBefore = (err: unknown) => messageOf(err).includes('already been loaded');

/** Trying often enough to find an unused session is part of each update already. */
const mayWorkLater = (err: unknown) => mayPass(err) && !wasUsedBefore(err);

async function runWithin(client: pg.Client, statement: string, giveUpAfterMs: number) {
  const tooLong = new PassingFailure(
    'it took too long, maybe because another program holds a lock'
  );
  let canceled = false;
  const cancel = setTimeout(() => {
    canceled = true;
    cancelRunning(client);
  }, giveUpAfterMs);
  let abandon: NodeJS.Timeout | undefined;
  const abandoned = new Promise<never>((_, reject) => {
    abandon = setTimeout(reject, giveUpAfterMs + CANCEL_GRACE_MS, tooLong);
  });
  try {
    await Promise.race([client.query(statement), abandoned]);
  } catch (err) {
    throw canceled ? tooLong : err;
  } finally {
    clearTimeout(cancel);
    clearTimeout(abandon);
  }
}

/**
 * A pooler would hand it out again, with the wrong version loaded. In one query with the rollback,
 * because from the end of the transaction on the next statement can go to another session.
 */
async function endSession(client: pg.Client): Promise<void> {
  // The end it asks for is no error
  client.removeAllListeners('error').on('error', () => undefined);
  await Promise.race([
    client.query('ROLLBACK; SELECT pg_terminate_backend(pg_backend_pid())').catch(() => null),
    new Promise((done) => setTimeout(done, 1000)),
  ]);
}

/**
 * A pooler hands out sessions that were used before. Each is ended, until it has to open a new one.
 * 'try' takes the update back. Either way the transaction stays open after it, which ties the session
 * to us. With BEGIN in front that is so after a failure as well, but TimescaleDB 2.28 takes a BEGIN for
 * use of the session, so every other attempt has it behind, where PostgreSQL includes what came before.
 */
async function alterExtension(
  mode: 'update' | 'try',
  database: string,
  name: string,
  { lockTimeout, giveUpAfterMs = LIMITS.giveUpAfterMs }: UpdateLimits
): Promise<void> {
  const update = updateOf(name);
  for (let attempt = 1; ; attempt++) {
    const statement = attempt % 2 === 1 ? `BEGIN; ${update}` : `${update}; BEGIN`;
    try {
      await inFreshSession(
        database,
        async (client) => {
          let updated = false;
          try {
            await runWithin(client, statement, giveUpAfterMs);
            if (mode === 'try') return;
            await client.query('COMMIT');
            updated = true;
          } finally {
            if (!updated) await endSession(client);
          }
        },
        lockTimeout
      );
      return;
    } catch (err) {
      if (!wasUsedBefore(err) || attempt >= MAX_USED_SESSIONS) throw err;
    }
  }
}

interface Updated {
  extensions: Extension[];
  /** Why TimescaleDB itself is still behind. */
  failure: unknown;
}

/**
 * Update what is behind in one database. A failure is only a warning: with the library of the old
 * version in place, everything goes on as before.
 */
async function updateExtensions(
  database: string,
  before: Extension[],
  log: UpdateLog,
  limits: UpdateLimits = {}
): Promise<Updated> {
  let extensions = before;
  let failure: unknown = null;
  for (const name of EXTENSIONS) {
    const extension = extensions.find((found) => found.name === name);
    if (!extension || !isBehind(extension)) continue;
    const { installed, offered } = extension;
    log.info(
      `Updating ${name} in the database "${database}" from ${installed} to ${offered ?? 'the version of the server'}`
    );
    const reason = await alterExtension('update', database, name, limits).then(
      () => null,
      (err: unknown) => err ?? new Error('unknown')
    );
    extensions = await readExtensions(database);
    const after = extensions.find((found) => found.name === name);
    // Another instance may have done it in the meantime
    if (reason === null || !after || !isBehind(after)) continue;
    if (name === 'timescaledb') failure = reason;
    log.warn(
      `Could not update ${name} in the database "${database}" from ${installed}: ` +
        `${messageOf(reason)}. It is tried again ${mayWorkLater(reason) ? 'later' : 'on the next start'}. ` +
        `To do it yourself, run as the owner of the extension: ${byHand(database, name)}` +
        (wasUsedBefore(reason)
          ? '. Run it on the database itself, not through a connection pooler'
          : '')
    );
  }
  return { extensions, failure };
}

/**
 * For a database that Tracearr is about to open beside the live one. The caller finds out by itself
 * when it cannot be used.
 */
export async function updateTimescaleBeside(database: string, log: UpdateLog): Promise<void> {
  if (!mayUpdateTimescale()) return;
  try {
    await updateExtensions(database, await readExtensions(database), log);
  } catch (err) {
    log.warn(`Could not look at TimescaleDB in the database "${database}": ${messageOf(err)}`);
  }
}

const RETRY_AFTER_MS = 60 * 60_000;

/** TimescaleDB as the last start of this process left it, to tell when the server was changed. */
let lastStart: Partial<Extension> | null = null;
/** When to try again what may work later, such as an update that waited for a lock. */
let retryAt: number | null = null;
/** A try went through since the last start, so when that start fails, trying again proves nothing. */
let tried = false;

const timescaleIn = (extensions: Extension[]) =>
  extensions.find(({ name }) => name === 'timescaledb');

function cannotBeRead(database: string, installed: string): Error {
  return new Error(
    `The database "${database}" is at TimescaleDB ${installed}, and the database server has no ` +
      'library for that version, so nothing can be read until the extension is updated. ' +
      (mayUpdateTimescale()
        ? 'Tracearr could not do that. '
        : 'Tracearr leaves that to you because of TIMESCALEDB_AUTO_UPDATE. ') +
      `Run as the owner of the extension: ${byHand(database, 'timescaledb')}, on the database ` +
      'itself where Tracearr goes through a connection pooler. Or go back to the database image ' +
      'from before.'
  );
}

/**
 * Update the live database, before a start opens it for anything else. True when sessions from
 * before are at another version, so that the pool has to be made again. Throws only when nothing can
 * be read from the database as it is.
 */
export async function updateTimescaleExtensions(
  log: UpdateLog,
  limits?: UpdateLimits
): Promise<boolean> {
  const database = liveDatabaseName();
  let before: Extension[];
  let after: Extension[];
  const mayRetry = !tried;
  tried = false;
  retryAt = null;
  try {
    before = await readExtensions(database);
    after = before;
    if (mayUpdateTimescale()) {
      const { extensions, failure } = await updateExtensions(database, before, log, limits);
      after = extensions;
      if (failure !== null && mayRetry && mayWorkLater(failure)) {
        retryAt = Date.now() + RETRY_AFTER_MS;
      }
    }
  } catch (err) {
    log.warn(`Could not look at the version of TimescaleDB: ${messageOf(err)}`);
    if (mayRetry) retryAt = Date.now() + RETRY_AFTER_MS;
    return true;
  }

  const timescale = timescaleIn(after);
  if (timescale?.offered === null) throw cannotBeRead(database, timescale.installed);
  if (!mayUpdateTimescale()) {
    for (const { name, installed, offered } of after.filter(isBehind)) {
      log.warn(
        `The extension ${name} is at ${installed} in the database, and the server ships ${offered}. ` +
          'Tracearr leaves it alone because of TIMESCALEDB_AUTO_UPDATE. To update it, remove that ' +
          `setting, or run as the owner of the extension: ${byHand(database, name)}`
      );
    }
  }

  const earlier = [timescaleIn(before), ...(lastStart ? [lastStart] : [])];
  lastStart = timescale ?? {};
  return earlier.some((seen) => seen?.installed !== timescale?.installed);
}

/**
 * Whether TimescaleDB waits for an update: 'changed' once when the image of the server was changed
 * under a running Tracearr, 'retry' when it is time to try again what the last start could not do.
 */
export async function pendingTimescaleUpdate(): Promise<'changed' | 'retry' | null> {
  if (!mayUpdateTimescale()) return null;
  const { rows } = await db.execute<{ installed: string; offered: string }>(
    sql`SELECT installed_version AS installed, default_version AS offered
        FROM pg_available_extensions
        WHERE name = 'timescaledb' AND installed_version IS NOT NULL`
  );
  const [found] = rows;
  if (!found || !isNewerVersion(found.offered, found.installed)) return null;
  if (found.offered !== lastStart?.offered) {
    lastStart = found;
    retryAt = null;
    return 'changed';
  }
  return retryAt !== null && Date.now() >= retryAt ? 'retry' : null;
}

/**
 * Try the update beside running services and take it back. Going through with it here would end
 * every session that has the old version loaded at its next statement, also in the middle of writing
 * a play. A start does it instead, when nothing is being written.
 * What a rollback does not take back: TimescaleDB ends its scheduler and the jobs that are running,
 * which count as crashed. The scheduler comes back by itself.
 */
export async function canUpdateTimescale(log: UpdateLog): Promise<boolean> {
  retryAt = Date.now() + RETRY_AFTER_MS;
  try {
    await alterExtension('try', liveDatabaseName(), 'timescaledb', TRY_LIMITS);
    tried = true;
    return true;
  } catch (err) {
    if (mayWorkLater(err)) {
      log.info(`TimescaleDB can still not be updated, trying again in an hour: ${messageOf(err)}`);
    } else {
      retryAt = null;
      log.warn(`TimescaleDB cannot be updated, trying again on the next start: ${messageOf(err)}`);
    }
    return false;
  }
}
