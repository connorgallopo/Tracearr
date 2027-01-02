/**
 * Loads a backup into a second database beside the live one and swaps their names.
 *
 * The names say how far a restore got, so any start can tell where one was cut off:
 * `<db>_restore` is a backup still loading, or data that is no longer needed, and is dropped;
 * `<db>_before_restore` is the data from before a swap that has not been given up yet.
 * Both carry a comment that names the live database, because an owner may have a database
 * of their own under the same name, and that one is never touched. The comment on
 * `<db>_before_restore` also counts the starts on the restored data and says how they ended.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import {
  imageForOldBackup,
  pickRestoreVersion,
  TIME_MS,
  type BackupMetadata,
  type LastRestore,
} from '@tracearr/shared';
import { db } from '../db/client.js';
import {
  libpqEnvironment,
  libpqTarget,
  liveDatabaseName,
  missingTimescaleLibrary,
  setBackgroundWorkers,
  withDatabase,
} from '../db/connection.js';
import { updateTimescaleBeside } from '../db/extensionUpdate.js';
import { floorToUtcDay } from '../db/sessions/rules.js';
import { getBackfillMarker, refreshLibraryAggregates } from '../db/timescale.js';
import { execCommand, getClientMajorVersion } from './backup.js';
import { keepAccessClosed } from './restoreAccess.js';
import { getSetting, setSetting, type AggregatesBehind } from './settings.js';

const { escapeIdentifier, escapeLiteral } = pg;

const MAX_NAME_BYTES = 63;
const SWAP_ATTEMPTS = 5;
/** Loading alone writes about 1 GB of WAL before PostgreSQL recycles any. */
const SPARE_BYTES = 2 * 1024 ** 3;

const TO_CONSOLE = {
  info: (message: string) => console.log(`[Restore] ${message}`),
  warn: (message: string) => console.warn(`[Restore] ${message}`),
};

/**
 * `<live><suffix>`, cut to PostgreSQL's limit. PostgreSQL would cut the end off a longer name
 * without an error, so a cut name carries a hash of the whole one to stay unique.
 */
function nameBeside(live: string, suffix: string): string {
  if (Buffer.byteLength(live + suffix) <= MAX_NAME_BYTES) return live + suffix;
  const tail = `_${createHash('sha256').update(live).digest('hex').slice(0, 8)}${suffix}`;
  const head = Array.from(live);
  while (Buffer.byteLength(head.join('') + tail) > MAX_NAME_BYTES) head.pop();
  return head.join('') + tail;
}

interface Names {
  live: string;
  incoming: string;
  previous: string;
}

function databaseNames(): Names {
  const live = liveDatabaseName();
  return {
    live,
    incoming: nameBeside(live, '_restore'),
    previous: nameBeside(live, '_before_restore'),
  };
}

/** What the comment on a database that belongs to a restore says about it. */
interface Mark {
  /** The same on both databases of one restore. */
  id: string;
  /** Starts tried on the restored data, the one under way included. */
  starts?: number;
  /** Why the last of them failed. */
  reason?: string;
  /** When PostgreSQL was last started, as of the start under way. */
  databaseSince?: string;
  /** 'keep' once a start has finished, 'undo' once the restored data is given up. */
  verdict?: 'keep' | 'undo';
  /** What the backup lacks, for the notice. */
  incomplete?: LastRestore['incomplete'];
  /** Stays here until the restored data carries it itself. */
  aggregatesBehind?: AggregatesBehind;
}

const markPrefix = (live: string) => `Tracearr restore of ${JSON.stringify(live)} `;

/** Comment on a database user that only exists for the length of a load. */
const roleMark = () => markPrefix(liveDatabaseName()).trimEnd();

const writeMark = (mark: Mark) => markPrefix(liveDatabaseName()) + JSON.stringify(mark);

function readMark(comment: string | null | undefined): Mark | null {
  const prefix = markPrefix(liveDatabaseName());
  if (!comment?.startsWith(prefix)) return null;
  try {
    const mark = JSON.parse(comment.slice(prefix.length)) as Partial<Mark>;
    return typeof mark.id === 'string' ? { ...mark, id: mark.id } : null;
  } catch {
    return null;
  }
}

/** On a database that is the owner's from then on, so no start takes it for a leftover. */
const keptPrefix = () =>
  `Data from before a Tracearr restore of ${JSON.stringify(liveDatabaseName())} `;

/** The restore that a database belongs to or was kept by. */
function restoreIdOf(comment: string | null | undefined): string | null {
  const kept = keptPrefix();
  if (comment?.startsWith(kept)) return comment.slice(kept.length);
  return readMark(comment)?.id ?? null;
}

/** Run on a connection of its own. TimescaleDB wants a fresh session after most of these steps. */
const on = <T>(database: string, run: (client: pg.Client) => Promise<T>): Promise<T> =>
  withDatabase(database, 'tracearr-restore', run);

/**
 * Whether a database that is not ours can be used to work from. Our images put TimescaleDB in it as
 * well, and it is only updated where the server has no library for its version.
 */
async function isUsable(database: string): Promise<boolean> {
  try {
    await on(database, trustOnlyPostgres);
    return true;
  } catch (err) {
    if (missingTimescaleLibrary(err) === null) return false;
    await updateTimescaleBeside(database, TO_CONSOLE);
    return on(database, trustOnlyPostgres).then(
      () => true,
      () => false
    );
  }
}

/** A database cannot be renamed or dropped from a connection to itself. */
async function onAnother<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const usePostgres = databaseNames().live !== 'postgres' && (await isUsable('postgres'));
  if (!usePostgres) await isUsable('template1');
  return on(usePostgres ? 'postgres' : 'template1', async (client) => {
    await trustOnlyPostgres(client);
    return run(client);
  });
}

/**
 * For a database others may create functions in, which PostgreSQL can prefer over its own and would
 * run with our rights. Not for a load: creating the extension needs the public schema.
 */
const trustOnlyPostgres = (client: pg.Client) => client.query('SET search_path = pg_catalog');

/**
 * A database is created and marked in two statements, and dropping one can stop halfway. One
 * without a mark that is empty or that PostgreSQL calls invalid may be ours from such a moment, and
 * is no loss to anyone if it is not: 'unclaimed'.
 */
type Owner = 'nobody' | 'us' | 'unclaimed' | 'someone';

interface Found {
  /** The live database holds Tracearr's tables. */
  liveReady: boolean;
  databaseSince: string;
  incoming: Owner;
  previous: Owner;
  previousMark: Mark | null;
  incomingMark: Mark | null;
  /** What to tell about a marked database whose owner says it may not be ours, or null. */
  doubtful: string | null;
}

interface BesideRow {
  datname: string;
  comment: string | null;
  owner: string;
  liveOwner: string;
  trusted: boolean;
  /** A DROP DATABASE that was cut off leaves this behind, and the database cannot be opened. */
  invalid: boolean;
}

/**
 * Whether the comment on a database can be our mark. Every user can write one on a database of their
 * own, so it counts on one with the owner of the live database, which is how ours are made, and on a
 * superuser's, who needs no such trick.
 */
const TRUSTED = `(datdba = (SELECT datdba FROM pg_database WHERE datname = current_database())
  OR (SELECT rolsuper FROM pg_roles WHERE oid = datdba))`;

async function findDatabases(): Promise<Found> {
  const { live, incoming, previous } = databaseNames();
  const { liveReady, databaseSince, rows } = await on(live, async (client) => ({
    liveReady: await holdsTracearr(client),
    databaseSince: await databaseStart(client),
    rows: (
      await client.query<BesideRow>(
        `SELECT datname, shobj_description(oid, 'pg_database') AS comment,
           pg_get_userbyid(datdba) AS owner, ${TRUSTED} AS trusted,
           (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database())
             AS "liveOwner",
           datconnlimit = -2 AS invalid
         FROM pg_database WHERE datname = ANY($1)`,
        [[incoming, previous]]
      )
    ).rows,
  }));
  const markOf = (name: string) => {
    const row = rows.find(({ datname }) => datname === name);
    return row?.trusted ? readMark(row.comment) : null;
  };
  const doubtful = rows.find(({ trusted, comment }) => !trusted && readMark(comment));
  const ownerOf = async (name: string): Promise<Owner> => {
    const row = rows.find(({ datname }) => datname === name);
    if (!row) return 'nobody';
    if (markOf(name)) return 'us';
    // Not even opened: what its owner put in it would run with our rights
    if (!row.trusted) return 'someone';
    return row.invalid || (await isEmpty(name)) ? 'unclaimed' : 'someone';
  };
  const previousMark = markOf(previous);
  return {
    liveReady,
    databaseSince,
    incoming: await ownerOf(incoming),
    previous: previousMark ? 'us' : rows.some((r) => r.datname === previous) ? 'someone' : 'nobody',
    previousMark,
    incomingMark: markOf(incoming),
    doubtful: doubtful ? describeDoubtful(live, doubtful) : null,
  };
}

const describeDoubtful = (live: string, { datname, owner, liveOwner }: BesideRow) =>
  `The database "${datname}" is marked as part of a restore, but it belongs to the database user ` +
  `"${owner}" and "${live}" to "${liveOwner}", so Tracearr leaves it alone. If you changed the ` +
  `owner of "${live}" after a restore, run ALTER DATABASE ${escapeIdentifier(datname)} OWNER TO ` +
  `${escapeIdentifier(liveOwner)} and restart Tracearr to finish that restore. If the database is ` +
  'not yours, rename or drop it.';

/**
 * When PostgreSQL was last started. After a crash of one of its processes it starts all others again
 * without starting anew itself, which only their start times show, to a user who may see them.
 */
async function databaseStart(client: pg.Client): Promise<string> {
  const { rows } = await client.query<{ at: string }>(
    `SELECT extract(epoch FROM coalesce(
       (SELECT backend_start FROM pg_stat_activity WHERE backend_type = 'checkpointer'),
       pg_postmaster_start_time()))::text AS at`
  );
  return rows[0]?.at ?? '';
}

/**
 * What an earlier restore left for this start: nothing, only things to clear away, or data that
 * decides what the start runs on. Asked on the app's own pool, so that an ordinary start needs no
 * right and no connection that Tracearr did not need before.
 */
export async function anythingToSettle(): Promise<'nothing' | 'leftovers' | 'restore'> {
  const { incoming, previous } = databaseNames();
  const { rows } = await db.execute<{
    name: string | null;
    comment: string;
    trusted: boolean;
    ready: boolean;
  }>(
    sql`SELECT datname AS name, shobj_description(oid, 'pg_database') AS comment,
          ${sql.raw(TRUSTED)} AS trusted, to_regclass('public.sessions') IS NOT NULL AS ready
        FROM pg_database WHERE datname IN (${incoming}, ${previous})
        UNION ALL
        SELECT NULL, description, true, true FROM pg_shdescription
        WHERE classoid = 'pg_authid'::regclass AND description = ${roleMark()}`
  );
  // An empty live database next to a marked one is no new install
  const decides = rows.some(
    ({ name, comment, trusted, ready }) =>
      readMark(comment) && ((name === previous && trusted) || !ready)
  );
  if (decides) return 'restore';
  return rows.length > 0 ? 'leftovers' : 'nothing';
}

async function holdsTracearr(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT to_regclass('public.sessions') IS NOT NULL AS found`
  );
  return rows[0]?.found ?? false;
}

async function isEmpty(database: string): Promise<boolean> {
  return on(database, async (client) => {
    await trustOnlyPostgres(client);
    const { rows } = await client.query<{ empty: boolean }>(
      `SELECT NOT EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
       ) AND NOT EXISTS (
         SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
       ) AS empty`
    );
    return rows[0]?.empty ?? false;
  }).catch(() => false);
}

const STILL_FINISHING = 'The last restore is still being finished. Try again in a minute.';

/** Why no restore can start next to the databases that are there, or null when one can. */
function namesInTheWay(found: Found): string | null {
  const { incoming, previous } = databaseNames();
  if (found.previous === 'us') {
    return STILL_FINISHING;
  }
  if (found.doubtful) return found.doubtful;
  const taken =
    found.incoming === 'someone' ? incoming : found.previous === 'someone' ? previous : null;
  if (!taken) return null;
  return (
    `The database server already has a database named "${taken}", which Tracearr did not make. ` +
    'Rename or drop it, then restore again.'
  );
}

// ---------------------------------------------------------------------------
// Before anything changes
// ---------------------------------------------------------------------------

/**
 * Versions the server lists, newest first. It lists some it cannot load, so this is what a backup
 * may need and `checkRestore` is what finds out.
 */
export async function availableTimescaleVersions(): Promise<string[]> {
  const { rows } = await db.execute<{ version: string }>(
    sql`SELECT version FROM pg_available_extension_versions
        WHERE name = 'timescaledb' AND version ~ '^\\d+\\.\\d+\\.\\d+$'
        ORDER BY string_to_array(version, '.')::int[] DESC`
  );
  return rows.map((row) => row.version);
}

/** With the system it was built on, "18.7 (Ubuntu 18.7-1.pgdg22.04+5)" for one. */
export async function postgresVersion(): Promise<string> {
  const { rows } = await db.execute<{ server_version: string }>(sql`SHOW server_version`);
  return rows[0]?.server_version ?? '';
}

/** Free bytes on the disk that holds the database, or null when the server will not say. */
export async function freeBytesOnServer(client: pg.Client): Promise<number | null> {
  try {
    await client.query('CREATE TEMP TABLE free_space (line text)');
    await client.query(`COPY free_space FROM PROGRAM 'df -Pk .'`);
    const { rows } = await client.query<{ line: string }>('SELECT line FROM free_space');
    const free = rows
      .map((row) => /\s\d+\s+\d+\s+(\d+)\s+\d+%\s/.exec(row.line)?.[1])
      .find((match) => match !== undefined);
    if (free === undefined) throw new Error(`df answered: ${rows.map((r) => r.line).join(' | ')}`);
    return Number(free) * 1024;
  } catch (err) {
    console.warn('[Database] Could not read free space on the database server, carrying on:', err);
    return null;
  }
}

const inGigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export type RestoreCheck = { ok: true; loadAt: string } | { ok: false; message: string };

let checking = false;
let finishing = false;

/**
 * Whether this server can load the backup, found out while everything still runs. The last step
 * does what a restore begins with, a second database with TimescaleDB at the version it needs,
 * because a server lists versions whose library it does not have.
 */
export async function checkRestore(metadata: BackupMetadata): Promise<RestoreCheck> {
  if (checking) return refuse('Another restore is being checked. Try again in a minute.');
  if (finishing) return refuse(STILL_FINISHING);
  checking = true;
  try {
    return await findLoadableVersion(metadata);
  } finally {
    checking = false;
  }
}

const refuse = (message: string): RestoreCheck => ({ ok: false, message });

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function refuseVersion(
  backup: string,
  { reason, newest }: Exclude<ReturnType<typeof pickRestoreVersion>, { ok: true }>,
  serverVersion: string
): RestoreCheck {
  if (reason === 'unreadable') {
    return refuse(
      'This backup does not say which TimescaleDB version it was made with, so it cannot be restored.'
    );
  }
  const image = imageForOldBackup(backup, serverVersion);
  if (reason === 'too_new') {
    return refuse(
      `This backup was made with TimescaleDB ${backup}, and the newest version your database image ` +
        `has is ${newest}. Update the database image${image ? ` to ${image}` : ''}, then restore again.`
    );
  }
  if (image) {
    return refuse(
      `This backup was made with TimescaleDB ${backup}, which your database image does not have. ` +
        `To restore it, set up a new, empty install with the database image ${image} and restore ` +
        'the backup there. After that, change the image back to the one you use now. Tracearr then ' +
        'updates the database by itself.'
    );
  }
  return refuse(
    `This backup was made with TimescaleDB ${backup}, which your database image does ` +
      'not include, so it cannot be restored here.'
  );
}

/** TimescaleDB's restore mode and its background workers are for superusers only. */
export const SUPERUSER_NEEDED =
  'Restore requires PostgreSQL superuser privileges. Please ensure your database user has ' +
  'superuser privileges and try again.';

export async function isSuperuser(): Promise<boolean> {
  const { rows } = await db.execute<{ usesuper: boolean }>(
    sql`SELECT usesuper FROM pg_user WHERE usename = current_user`
  );
  return rows[0]?.usesuper ?? false;
}

async function findLoadableVersion(metadata: BackupMetadata): Promise<RestoreCheck> {
  if (!(await isSuperuser())) return refuse(SUPERUSER_NEEDED);

  const { timescaleVersion, databaseSize } = metadata.database;
  let versions = await availableTimescaleVersions();
  let pick = pickRestoreVersion(timescaleVersion, versions);
  const serverVersion = await postgresVersion();
  if (!pick.ok) return refuseVersion(timescaleVersion, pick, serverVersion);

  const inTheWay = namesInTheWay(await findDatabases());
  if (inTheWay) return refuse(inTheWay);

  const prepared = await on(databaseNames().live, async (client) => {
    const { rows } = await client.query<{ gid: string }>(
      'SELECT gid FROM pg_prepared_xacts WHERE database = current_database()'
    );
    return rows.map(({ gid }) => JSON.stringify(gid));
  });
  if (prepared.length > 0) {
    return refuse(
      `Another program left a prepared transaction open in your database: ${prepared.join(', ')}. ` +
        'It keeps the restore from putting the new data in place. Finish it with COMMIT PREPARED or ' +
        'ROLLBACK PREPARED, then restore again.'
    );
  }

  try {
    await getClientMajorVersion('pg_restore');
  } catch (err) {
    return refuse(`Restore needs the PostgreSQL client tools: ${messageOf(err)}`);
  }

  let free: number | null;
  try {
    free = await onAnother(freeBytesOnServer);
  } catch (err) {
    console.error('[Restore] Could not connect to a second database:', err);
    return refuse(
      'Restore needs to connect to the "postgres" or "template1" database on your database ' +
        'server, and neither can be opened. Allow the Tracearr database user to connect to one of them.'
    );
  }
  const needed = databaseSize + SPARE_BYTES;
  if (free !== null && free < needed) {
    return refuse(
      `Restoring this backup needs about ${inGigabytes(needed)} on the disk that holds your ` +
        `database, and ${inGigabytes(free)} is free. Your current data stays until the restore has ` +
        'finished, so both have to fit. Free up space, then restore again.'
    );
  }

  try {
    while (pick.ok) {
      const { loadAt } = pick;
      try {
        await createIncoming();
      } catch (err) {
        console.error('[Restore] Could not create a second database:', err);
        return refuse(`Restore could not create a second database: ${messageOf(err)}`);
      }
      try {
        await createTimescale(loadAt);
      } catch (err) {
        console.warn(`[Restore] The server lists TimescaleDB ${loadAt} but cannot load it:`, err);
        versions = versions.filter((version) => version !== loadAt);
        pick = pickRestoreVersion(timescaleVersion, versions);
        continue;
      }
      return { ok: true, loadAt };
    }
    return refuseVersion(timescaleVersion, pick, serverVersion);
  } finally {
    await dropIncoming().catch((err: unknown) => {
      console.error('[Restore] Could not drop the database made for the check:', err);
    });
  }
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

/** Column names moved between PostgreSQL versions, so the row is read as JSON. */
interface DatabaseRow {
  datlocprovider?: 'b' | 'c' | 'i';
  datcollate: string;
  datctype: string;
  datlocale?: string | null;
  daticulocale?: string | null;
  daticurules?: string | null;
}

/** A fresh, empty `<db>_restore` like the live database, and the id it is marked with. */
async function createIncoming(): Promise<string> {
  await dropIncoming();
  return onAnother(createLikeLive);
}

const createTimescale = (version: string) =>
  on(databaseNames().incoming, (client) =>
    client.query(`CREATE EXTENSION timescaledb VERSION ${escapeLiteral(version)}`)
  );

async function createLikeLive(client: pg.Client): Promise<string> {
  const { live, incoming } = databaseNames();
  const { rows } = await client.query<{
    owner: string;
    encoding: string;
    tablespace: string;
    row: DatabaseRow;
  }>(
    `SELECT pg_get_userbyid(d.datdba) AS owner, pg_encoding_to_char(d.encoding) AS encoding,
       t.spcname AS tablespace, to_jsonb(d) AS row
     FROM pg_database d JOIN pg_tablespace t ON t.oid = d.dattablespace WHERE d.datname = $1`,
    [live]
  );
  const [like] = rows;
  if (!like) throw new Error(`Database "${live}" does not exist`);

  const { row } = like;
  const locale = row.datlocale ?? row.daticulocale;
  const options = [
    `OWNER ${escapeIdentifier(like.owner)}`,
    `ENCODING ${escapeLiteral(like.encoding)}`,
    `LC_COLLATE ${escapeLiteral(row.datcollate)}`,
    `LC_CTYPE ${escapeLiteral(row.datctype)}`,
    `TABLESPACE ${escapeIdentifier(like.tablespace)}`,
  ];
  if (row.datlocprovider === 'c') options.push('LOCALE_PROVIDER libc');
  if (row.datlocprovider === 'i' && locale) {
    options.push('LOCALE_PROVIDER icu', `ICU_LOCALE ${escapeLiteral(locale)}`);
    if (row.daticurules) options.push(`ICU_RULES ${escapeLiteral(row.daticurules)}`);
  }
  if (row.datlocprovider === 'b' && locale) {
    options.push('LOCALE_PROVIDER builtin', `BUILTIN_LOCALE ${escapeLiteral(locale)}`);
  }

  await client.query(
    `CREATE DATABASE ${escapeIdentifier(incoming)} TEMPLATE template0 ${options.join(' ')}`
  );
  const id = randomUUID();
  await client.query(
    `COMMENT ON DATABASE ${escapeIdentifier(incoming)} IS ${escapeLiteral(writeMark({ id }))}`
  );
  return id;
}

/** What belongs to the database and not to its contents, so no dump carries it. */
async function copyDatabaseSettings(client: pg.Client): Promise<void> {
  const { live, incoming } = databaseNames();
  await client.query('BEGIN');
  // Copied as stored: ALTER DATABASE ... SET would quote a list like search_path a second time
  await client.query(
    `INSERT INTO pg_db_role_setting (setdatabase, setrole, setconfig)
     SELECT (SELECT oid FROM pg_database WHERE datname = $2), setrole, config
     FROM pg_db_role_setting, LATERAL (
       SELECT array_agg(entry) AS config FROM unnest(setconfig) entry
       WHERE NOT starts_with(entry, 'timescaledb.restoring=')
     ) kept
     WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = $1) AND config IS NOT NULL`,
    [live, incoming]
  );
  const { rows } = await client.query<{ statement: string }>(
    `SELECT format('ALTER DATABASE %I CONNECTION LIMIT %s', $2::text, datconnlimit) AS statement
     FROM pg_database WHERE datname = $1
     UNION ALL
     SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', $2::text)
     FROM pg_database WHERE datname = $1 AND datacl IS NOT NULL
     UNION ALL
     SELECT format('GRANT %s ON DATABASE %I TO %s%s', privilege_type, $2::text,
       CASE grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee)) END,
       CASE WHEN is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
     FROM pg_database, aclexplode(datacl) WHERE datname = $1`,
    [live, incoming]
  );
  for (const { statement } of rows) await client.query(statement);
  await client.query('COMMIT');
}

const UNKNOWN_BEFORE_17 = 'SET transaction_timeout = 0;';

/**
 * Drops the one setting that servers before PostgreSQL 17 do not know from the settings pg_restore
 * writes first. The same line further down is an owner's data or part of a function, so nothing is
 * looked at after the first line that is not a setting, a comment or blank.
 */
function dropUnknownSetting(): Transform {
  let held: Buffer | null = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!held) return done(null, chunk);
      held = Buffer.concat([held, chunk]);
      for (let end = held.indexOf('\n'); end !== -1; end = held.indexOf('\n')) {
        const line = held.toString('latin1', 0, end);
        const found = line === UNKNOWN_BEFORE_17;
        if (!found) this.push(held.subarray(0, end + 1));
        held = held.subarray(end + 1);
        if (
          found ||
          !/^(--.*|\\restrict .*|SET .*|SELECT pg_catalog\.set_config\(.*|)$/.test(line)
        ) {
          this.push(held);
          held = null;
          break;
        }
      }
      done();
    },
    flush(done) {
      done(null, held);
    },
  });
}

/** Resolves once the process is gone, with what it had to say if it did not exit 0. */
function failureOf(name: string, child: ChildProcess): Promise<string | null> {
  const stderr: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  return new Promise((done) => {
    child.on('error', (err) => done(`${name} failed: ${err.message}`));
    child.on('close', (code, signal) => {
      const said = Buffer.concat(stderr).toString().trim();
      done(code === 0 ? null : `${name} failed (${signal ?? `exit code ${code}`}): ${said}`);
    });
  });
}

/** Run a dump into `<db>_restore`, all of it or an error. */
async function loadDump(dumpPath: string, selection: string[]): Promise<void> {
  const { incoming } = databaseNames();
  const target = ['-d', libpqTarget(incoming)];
  const env = { ...process.env, ...libpqEnvironment() };
  const options = ['--no-owner', '--no-acl', ...selection];

  const clientMajor = await getClientMajorVersion('pg_restore');
  const serverMajor = await on(incoming, async (client) => {
    const { rows } = await client.query<{ server_version_num: string }>('SHOW server_version_num');
    return Math.floor(Number(rows[0]?.server_version_num) / 10_000);
  });

  if (clientMajor < 17 || serverMajor >= 17) {
    const failure = await failureOf(
      'pg_restore',
      spawn('pg_restore', [...options, '--single-transaction', ...target, dumpPath], {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    );
    if (failure) throw new Error(failure);
    return;
  }

  // psql commits what it was given when pg_restore breaks off, which only fills a database that
  // is dropped for it
  const reader = spawn('pg_restore', [...options, '-f', '-', dumpPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const writer = spawn(
    'psql',
    ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-f', '-', ...target],
    { env, stdio: ['pipe', 'ignore', 'pipe'] }
  );
  const failures = await Promise.all([
    failureOf('psql', writer),
    failureOf('pg_restore', reader),
    pipeline(reader.stdout, dropUnknownSetting(), writer.stdin).then(
      () => null,
      (err: unknown) => `Passing the dump on failed: ${String(err)}`
    ),
  ]);
  const failed = failures.filter((failure) => failure !== null);
  if (failed.length > 0) throw new Error(failed.join('; '));
}

/** What pg_restore prints about a dump, or an error. */
async function readDump(args: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await execCommand('pg_restore', args);
  if (exitCode !== 0) throw new Error(`pg_restore cannot read the backup: ${stderr.trim()}`);
  return stdout;
}

/** The entries of a dump without the toolkit extension, which nothing of ours uses. */
export const withoutToolkit = (list: string) =>
  list.replace(/^\d+; .* EXTENSION (?:- )?timescaledb_toolkit\b.*$/gm, ';$&');

/** Options that leave out what the server does not offer and the data does not need. */
async function selectLoadable(dumpPath: string): Promise<string[]> {
  const offered = await onAnother(async (client) => {
    const { rows } = await client.query(
      `SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb_toolkit'`
    );
    return rows.length > 0;
  });
  if (offered) return [];
  const listPath = `${dumpPath}.list`;
  await writeFile(listPath, withoutToolkit(await readDump(['-l', dumpPath])));
  return ['-L', listPath];
}

/** Database users that own TimescaleDB jobs in the dump, which cannot be loaded without them. */
export function jobOwnersIn(sqlText: string): string[] {
  const lines = sqlText.split('\n');
  const start = lines.findIndex((line) => /^COPY \S+\.bgw_job \(/.test(line));
  const columns = /\((.*)\)/.exec(lines[start] ?? '')?.[1]?.split(', ');
  if (!columns) return [];
  const rows = lines.slice(start + 1, lines.indexOf('\\.', start));
  const owners = rows.map((row) => row.split('\t')[columns.indexOf('owner')] ?? '');
  return [...new Set(owners)].flatMap((owner) => {
    if (/^[a-z_][a-z0-9_$]*$/.test(owner)) return [owner];
    const quoted = /^"((?:[^"]|"")+)"$/.exec(owner)?.[1];
    return quoted ? [quoted.replaceAll('""', '"').replaceAll('\\\\', '\\')] : [];
  });
}

/** Create the ones this server lacks, marked in the same transaction so that a start can tell. */
async function createMissingRoles(names: string[]): Promise<void> {
  if (names.length === 0) return;
  await onAnother(async (client) => {
    const { rows } = await client.query<{ rolname: string }>(
      'SELECT rolname FROM pg_roles WHERE rolname = ANY($1)',
      [names]
    );
    for (const name of names.filter((n) => !rows.some(({ rolname }) => rolname === n))) {
      const role = escapeIdentifier(name);
      await client.query('BEGIN');
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`COMMENT ON ROLE ${role} IS ${escapeLiteral(roleMark())}`);
      await client.query('COMMIT');
    }
  });
}

async function dropMadeRoles(): Promise<void> {
  await onAnother(async (client) => {
    const { rows } = await client.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE shobj_description(oid, 'pg_authid') = $1`,
      [roleMark()]
    );
    for (const { rolname } of rows) await client.query(`DROP ROLE ${escapeIdentifier(rolname)}`);
  });
}

/** Jobs run as their owner, and only our own user is sure to have the rights here. */
async function takeOverJobs(client: pg.Client): Promise<void> {
  // The table has moved between TimescaleDB's schemas
  const { rows } = await client.query<{ jobs: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS jobs
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'bgw_job' AND c.relkind = 'r' AND n.nspname LIKE '\\_timescaledb\\_%'`
  );
  for (const { jobs } of rows) {
    await client.query(
      `UPDATE ${jobs} SET owner = current_user::regrole WHERE owner <> current_user::regrole`
    );
  }
}

/** What the swap and the start after it have to know about loaded data. */
export interface Loaded {
  /** Of this restore, on the loaded database and then on the data from before. */
  id: string;
  plays: number;
  aggregatesBehind: AggregatesBehind | null;
}

async function describeLoaded(client: pg.Client): Promise<Omit<Loaded, 'id'>> {
  const { rows } = await client.query<{ n: string }>('SELECT count(*) AS n FROM sessions');
  const aggregatesBehind = await readAggregateEnds(client).catch((err: unknown) => {
    console.warn(
      '[Restore] Could not tell where the aggregates end, leaving them as they are:',
      err
    );
    return null;
  });
  return { plays: Number(rows[0]?.n), aggregatesBehind };
}

/** One that holds nothing reports an end in the year 4714 BC, and starts at the first raw row. */
async function readAggregateEnds(client: pg.Client): Promise<AggregatesBehind> {
  const { rows } = await client.query<{ view: string; source: string; start: string | null }>(
    `SELECT view, source, to_char(CASE WHEN reach > '1900-01-01' THEN reach ELSE oldest END
         AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start
     FROM (
       SELECT format('%I.%I', a.user_view_schema, a.user_view_name) AS view, h.table_name AS source,
         _timescaledb_functions.to_timestamp(
           _timescaledb_functions.cagg_watermark(a.mat_hypertable_id)) AS reach,
         (SELECT min(c.range_start) FROM timescaledb_information.chunks c
          WHERE c.hypertable_schema = h.schema_name AND c.hypertable_name = h.table_name) AS oldest
       FROM _timescaledb_catalog.continuous_agg a
       JOIN _timescaledb_catalog.hypertable h ON h.id = a.raw_hypertable_id
       WHERE h.schema_name = 'public' AND h.table_name IN ('sessions', 'library_snapshots')
     ) ends`
  );
  const ends = rows.flatMap(({ view, source, start }) => (start ? [{ view, source, start }] : []));

  // Made while its own server was still catching up: jobs may have moved the ends since
  const carried = (await hasSettings(client))
    ? (
        await client.query<{ value: AggregatesBehind | null }>(
          `SELECT value FROM settings WHERE name = 'aggregatesBehind'`
        )
      ).rows[0]?.value
    : null;
  const earliest = (...dates: (string | null | undefined)[]) =>
    dates.filter((date) => typeof date === 'string').sort()[0] ?? null;
  return {
    plays: Object.fromEntries(
      ends
        .filter(({ source }) => source === 'sessions')
        .map(({ view, start }) => [view, earliest(start, carried?.plays[view]) ?? start])
    ),
    library: earliest(
      carried?.library,
      ...ends.filter(({ source }) => source === 'library_snapshots').map(({ start }) => start)
    ),
  };
}

/** Settings had a column each before they had a row each. */
async function hasSettings(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'name'`
  );
  return rows.length > 0;
}

/**
 * A backup carries how the last restore on its own server ended, and that the jobs were off for the
 * dump, which is no news about this one.
 */
async function forgetForeignRestore(client: pg.Client): Promise<void> {
  if (!(await hasSettings(client))) return;
  await client.query(
    `DELETE FROM settings WHERE name IN ('lastRestore', 'aggregatesBehind', 'jobsStoppedForDump')`
  );
}

/**
 * Load a dump into `<db>_restore` and bring it to the extension version the server runs. The live
 * database is only read. When any step fails, what was loaded is dropped. No job has run on what is
 * loaded, and none runs until the workers are started.
 */
export async function loadBeside(
  dumpPath: string,
  loadAt: string,
  backupVersion: string
): Promise<Loaded> {
  const { live, incoming } = databaseNames();
  const inTheWay = namesInTheWay(await findDatabases());
  if (inTheWay) throw new Error(inTheWay);

  try {
    const id = await createIncoming();
    await createTimescale(loadAt);
    await on(incoming, (client) => client.query('SELECT timescaledb_pre_restore()'));

    await createMissingRoles(
      jobOwnersIn(await readDump(['-a', '-t', 'bgw_job', '-f', '-', dumpPath]))
    );
    await loadDump(dumpPath, await selectLoadable(dumpPath));
    await on(incoming, takeOverJobs);
    await dropMadeRoles();

    // The dump brought the version it was made at, and TimescaleDB refuses to update from a
    // version that is not the one the extension was created at
    if (loadAt !== backupVersion) {
      await on(incoming, (client) =>
        client.query(
          `UPDATE _timescaledb_catalog.metadata SET value = $1
           WHERE key = 'timescaledb_version' AND value = $2`,
          [loadAt, backupVersion]
        )
      );
    }
    await on(incoming, (client) => client.query('ALTER EXTENSION timescaledb UPDATE'));
    // Ends restore mode, which starts the jobs. They are overdue by the age of the backup. PostgreSQL
    // starts them again when it restarts, so the cleanup of raw library days is switched off too: it
    // would drop days that no aggregate holds yet, and comes back once none are left. Newer versions
    // start the jobs on a rename as well, so none may be due when the swap comes
    await on(incoming, async (client) => {
      await client.query('BEGIN');
      await client.query('SELECT timescaledb_post_restore()');
      await client.query('SELECT _timescaledb_functions.stop_background_workers()');
      await client.query(
        `SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs
         WHERE proc_name = 'policy_retention' AND hypertable_name = 'library_snapshots'`
      );
      await client.query(
        `SELECT alter_job(job_id, next_start => now() + interval '1 hour')
         FROM timescaledb_information.jobs WHERE scheduled AND hypertable_name IS NOT NULL`
      );
      await client.query('COMMIT');
    });

    // A dump holds no planner statistics. Without them queries are slow, not wrong.
    await on(incoming, (client) => client.query('ANALYZE')).catch((err: unknown) => {
      console.warn('[Restore] ANALYZE failed on the loaded backup:', err);
    });

    if (!(await on(incoming, holdsTracearr))) {
      throw new Error('The backup does not contain a Tracearr database');
    }
    const loaded = await on(incoming, describeLoaded);
    await on(incoming, forgetForeignRestore);
    await onAnother(copyDatabaseSettings);
    // Last, so that it goes by who can get in when the two swap
    await on(live, (now) => on(incoming, (restored) => keepAccessClosed(now, restored)));
    return { id, ...loaded };
  } catch (err) {
    await dropIncoming()
      .then(dropMadeRoles)
      .catch((dropErr: unknown) => {
        console.error('[Restore] Could not clear up the unfinished load, will retry:', dropErr);
      });
    throw err;
  }
}

async function dropIncoming(): Promise<void> {
  const { incoming } = databaseNames();
  await onAnother((client) =>
    client.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(incoming)} WITH (FORCE)`)
  );
}

// ---------------------------------------------------------------------------
// Swap
// ---------------------------------------------------------------------------

interface Rename {
  from: string;
  to: string;
  comment: string | null;
}

class OtherRestoreError extends Error {
  constructor() {
    super('The data from before the restore belongs to another restore, leaving it alone');
  }
}

/**
 * Rename the databases of one restore in one transaction, ending whoever is connected to them. A
 * client that reconnects at the wrong moment makes PostgreSQL refuse the rename, so it is tried
 * again, and each try first looks whether the one before went through with only its answer lost.
 * Another server can run on the same database, so nothing counts and nothing is renamed that does
 * not carry the id of this restore.
 */
async function renameAll(
  id: string,
  plan: (comments: Map<string, string | null>) => Rename[]
): Promise<void> {
  const { incoming, previous } = databaseNames();
  for (let attempt = 1; ; attempt++) {
    try {
      await onAnother(async (client) => {
        const comments = async () => {
          const { rows } = await client.query<{ datname: string; comment: string | null }>(
            `SELECT datname, shobj_description(oid, 'pg_database') AS comment FROM pg_database`
          );
          return new Map(rows.map((row) => [row.datname, row.comment]));
        };
        const existing = await comments();
        const renames = plan(existing);
        if (renames.some(({ from }) => !existing.has(from))) {
          const ours = renames.filter(({ comment }) => restoreIdOf(comment) === id);
          if (ours.every(({ to }) => restoreIdOf(existing.get(to)) === id)) return;
          throw new OtherRestoreError();
        }

        await client.query('BEGIN');
        await client.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = ANY($1) AND pid <> pg_backend_pid()`,
          [renames.map((rename) => rename.from)]
        );
        for (const { from, to } of renames) {
          await client.query(
            `ALTER DATABASE ${escapeIdentifier(from)} RENAME TO ${escapeIdentifier(to)}`
          );
        }
        // The rename holds the databases, so their comments cannot change any more
        const held = await comments();
        const beside = renames.filter(({ from }) => from === incoming || from === previous);
        if (beside.some(({ to }) => restoreIdOf(held.get(to)) !== id)) {
          throw new OtherRestoreError();
        }
        for (const { to, comment } of renames) {
          await client.query(
            `COMMENT ON DATABASE ${escapeIdentifier(to)} IS ${comment === null ? 'NULL' : escapeLiteral(comment)}`
          );
        }
        await client.query('COMMIT');
      });
      return;
    } catch (err) {
      if (attempt >= SWAP_ATTEMPTS || err instanceof OtherRestoreError) throw err;
      console.warn(`[Restore] Renaming databases failed (try ${attempt}), trying again:`, err);
      await new Promise((done) => setTimeout(done, 200 * attempt));
    }
  }
}

/**
 * Put a loaded backup live and return the id of its restore. The data from before stays as
 * `<db>_before_restore`, marked with the first start on the restored data, which follows.
 */
export async function swapIn({
  id,
  incomplete,
  aggregatesBehind,
}: Pick<Loaded, 'id'> &
  Partial<Pick<Loaded, 'aggregatesBehind'>> &
  Pick<Mark, 'incomplete'>): Promise<string> {
  const { live, incoming, previous } = databaseNames();
  await setBackgroundWorkers('stop', live);
  await setBackgroundWorkers('stop', incoming);
  const { databaseSince } = await findDatabases();
  const mark: Mark = {
    id,
    starts: 1,
    databaseSince,
    ...(incomplete ? { incomplete } : {}),
    ...(aggregatesBehind ? { aggregatesBehind } : {}),
  };
  await renameAll(id, (comments) => [
    { from: live, to: previous, comment: writeMark(mark) },
    { from: incoming, to: live, comment: comments.get(live) ?? null },
  ]);
  await setBackgroundWorkers('stop', live);
  await setBackgroundWorkers('stop', previous);
  return id;
}

/** Note on the data from before a restore how the starts on the restored data are going. */
export async function markRestore(
  id: string,
  changes: Omit<Partial<Mark>, 'id' | 'databaseSince'>
): Promise<void> {
  const { previous } = databaseNames();
  await onAnother(async (client) => {
    const { rows } = await client.query<{ comment: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
      [previous]
    );
    const mark = readMark(rows[0]?.comment);
    if (mark?.id !== id) throw new OtherRestoreError();
    const next = { ...mark, ...changes };
    if (changes.starts) next.databaseSince = await databaseStart(client);
    await client.query(
      `COMMENT ON DATABASE ${escapeIdentifier(previous)} IS ${escapeLiteral(writeMark(next))}`
    );
  });
}

/** Whether PostgreSQL was started again since the start under way began. */
export async function databaseRestarted(id: string): Promise<boolean> {
  const { databaseSince, previousMark } = await findDatabases();
  return (
    previousMark?.id === id &&
    previousMark.databaseSince !== undefined &&
    previousMark.databaseSince !== databaseSince
  );
}

/**
 * Undo `swapIn`. The restored data is only dropped once the data from before is live again, and says
 * why it was given up until then.
 */
export async function swapBack(id: string, reason: string): Promise<void> {
  const { live, incoming, previous } = databaseNames();
  await setBackgroundWorkers('stop', live);
  await setBackgroundWorkers('stop', previous);
  await renameAll(id, (comments) => [
    { from: live, to: incoming, comment: writeMark({ id, reason }) },
    { from: previous, to: live, comment: comments.get(live) ?? null },
  ]);
  await clearIncoming();
}

/** Drop what a restore no longer needs. It is only disk space, so a failure waits for the next start. */
async function clearIncoming(): Promise<void> {
  await dropIncoming().catch((err: unknown) => {
    console.error('[Restore] Could not drop a leftover database, will retry:', err);
  });
}

// ---------------------------------------------------------------------------
// After the swap, or on the next start
// ---------------------------------------------------------------------------

export type Settled =
  | { state: 'none' }
  /** Restored data is live, and no start has finished on it yet. */
  | {
      state: 'swapped';
      id: string;
      starts: number;
      /** Why the last of them failed, when there was time to note it. */
      reason?: string;
      /** PostgreSQL was started again since the last of them began. */
      databaseRestarted?: boolean;
    }
  /** A start has finished on the restored data. The data from before only has to go. */
  | { state: 'kept'; id: string }
  /** The data from before is live again, and nothing on it says so yet. */
  | { state: 'undone'; reason: string };

/**
 * Work out where a restore stopped, and clear up or undo what can be settled without the restored
 * data. Runs before anything migrates the live database.
 */
export async function settleRestore(): Promise<Settled> {
  const { live, incoming, previous } = databaseNames();
  const found = await findDatabases();
  const { liveReady, incoming: owner, previousMark, incomingMark } = found;

  if (!liveReady && !previousMark && owner === 'us') {
    throw new Error(
      `The database "${live}" is empty, and "${incoming}" is left over from a restore. ` +
        'Tracearr will not set up a new install next to it. Point DATABASE_URL at the database ' +
        `that has your data, or drop "${incoming}" to start over, then restart Tracearr.`
    );
  }
  if (found.doubtful) {
    if (!liveReady && !previousMark) throw new Error(found.doubtful);
    console.error(`[Restore] ${found.doubtful}`);
  }
  if (owner === 'us' || owner === 'unclaimed') await clearIncoming();
  await dropMadeRoles().catch((err: unknown) => {
    console.error('[Restore] Could not drop a database user made for a load, will retry:', err);
  });
  if (!previousMark) {
    return incomingMark?.reason
      ? { state: 'undone', reason: incomingMark.reason }
      : { state: 'none' };
  }

  // It stayed at its version when the start updated the live one, and is read or live from here on
  await updateTimescaleBeside(previous, TO_CONSOLE);

  const { id, starts = 1, reason, verdict, databaseSince } = previousMark;
  if (!liveReady || verdict === 'undo') {
    const why = reason ?? 'The restored database was empty.';
    await swapBack(id, why);
    return { state: 'undone', reason: why };
  }
  return verdict === 'keep'
    ? { state: 'kept', id }
    : {
        state: 'swapped',
        id,
        starts,
        ...(reason ? { reason } : {}),
        ...(databaseSince && databaseSince !== found.databaseSince
          ? { databaseRestarted: true }
          : {}),
      };
}

/** Schemas that are neither PostgreSQL's, TimescaleDB's nor ours. */
async function hasOtherSchemas(client: pg.Client): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_namespace n
       WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'public', 'drizzle')
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
           WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e'
             AND d.refclassid = 'pg_extension'::regclass
             AND e.extname IN ('timescaledb', 'timescaledb_toolkit')
         )
     ) AS found`
  );
  return rows[0]?.found ?? false;
}

/** What earlier restores kept. Whether an owner has used the data since cannot be told, so all stay. */
async function keptBefore(): Promise<string[]> {
  const { rows } = await db.execute<{ name: string }>(
    sql`SELECT datname AS name FROM pg_database
        WHERE starts_with(shobj_description(oid, 'pg_database'), ${keptPrefix()})
          AND ${sql.raw(TRUSTED)} ORDER BY oid`
  );
  return rows.map(({ name }) => name);
}

/** Note on the restored data that the restore is done, and what it still lacks. Safe to repeat. */
export async function recordRestore(id: string): Promise<{ keptDatabase: string | null }> {
  const { live, previous } = databaseNames();
  const { previousMark } = await findDatabases();
  if (previousMark?.id !== id) throw new OtherRestoreError();
  const { incomplete, aggregatesBehind } = previousMark;

  // Moved, so that a repeat does not bring back what has been filled since
  if (aggregatesBehind) {
    await setSetting('aggregatesBehind', aggregatesBehind);
    await markRestore(id, { aggregatesBehind: undefined });
  }

  const { otherSchemas, record } = await on(previous, async (client) => {
    const { rows } = await client.query<{ value: LastRestore }>(
      `SELECT value FROM settings WHERE name = 'lastRestore'`
    );
    return { otherSchemas: await hasOtherSchemas(client), record: rows[0]?.value };
  });
  const stamp = (record?.at ?? new Date().toISOString()).replace(/\D/g, '').slice(0, 14);
  const keptDatabase = otherSchemas || incomplete ? nameBeside(live, `_kept_${stamp}`) : null;
  const alsoKept = (await keptBefore()).filter((name) => name !== keptDatabase);

  // Finishing can take several tries, and the owner may have closed the notice since the first
  const shown = await getSetting('lastRestore');
  if (record && !(shown?.at === record.at && shown.outcome === 'restored')) {
    await setSetting('lastRestore', {
      ...record,
      outcome: 'restored',
      reason: null,
      keptDatabase,
      ...(incomplete ? { incomplete } : {}),
      ...(keptDatabase && alsoKept.length > 0 ? { alsoKept } : {}),
    });
  }
  return { keptDatabase };
}

const REFRESH_WINDOW_DAYS = 30;

/**
 * Fill the aggregates of a restored backup from where they end in it. Reads combine an aggregate with
 * the raw rows after its last refresh, and the refresh jobs only look back a few days: the first of
 * them would move that line past the end of the backup, and what lies between would show up nowhere.
 *
 * It can run for long or wait for a lock, so nothing may wait for it. `signal` ends it between two
 * steps. What is done is noted as it goes, so that the next try goes on from there.
 */
export async function catchUpAggregates(signal: AbortSignal): Promise<void> {
  const behind = await getSetting('aggregatesBehind');
  if (!behind) return;
  let { plays, library } = behind;
  // A rebuild of the whole history of plays is due after the start and covers them
  if (!(await getBackfillMarker())) {
    const views = await aggregateNames();
    // Today stays with the raw plays, which a refresh would hide until the next one
    const today = floorToUtcDay(new Date());
    for (const [view, from] of Object.entries(plays)) {
      // An old backup can have one that a newer Tracearr replaced or dropped
      if (views.has(view)) await refreshPlays(view, new Date(from), today, signal);
      plays = { ...plays, [view]: today.toISOString() };
    }
    signal.throwIfAborted();
    await setSetting('aggregatesBehind', { plays, library });
  }
  if (library) {
    let reached = library;
    const [failed] = await refreshLibraryAggregates(new Date(library), new Date(), {
      delayBetweenBatches: 0,
      dropExpired: true,
      signal,
      onProgress: ({ currentBatchEnd }) => {
        reached = currentBatchEnd;
      },
      // Everything up to here is done once the next stretch begins
      onStretch: async () => {
        signal.throwIfAborted();
        if (reached === library) return;
        library = reached;
        await setSetting('aggregatesBehind', { plays, library });
      },
    });
    if (failed) {
      throw new Error(`Library history from ${failed.startDate} on could not be refreshed`, {
        cause: failed.error,
      });
    }
  }
  signal.throwIfAborted();
  await setSetting('aggregatesBehind', null);
}

async function aggregateNames(): Promise<Set<string>> {
  const { rows } = await db.execute<{ name: string }>(
    sql`SELECT format('%I.%I', view_schema, view_name) AS name
        FROM timescaledb_information.continuous_aggregates`
  );
  return new Set(rows.map(({ name }) => name));
}

/** Only for the aggregates of plays, whose raw rows are never cleaned up: it empties days without. */
async function refreshPlays(
  view: string,
  from: Date,
  end: Date,
  signal: AbortSignal
): Promise<void> {
  const step = REFRESH_WINDOW_DAYS * TIME_MS.DAY;
  for (let start = floorToUtcDay(from).getTime(); start < end.getTime(); start += step) {
    signal.throwIfAborted();
    const until = Math.min(start + step, end.getTime());
    await db.execute(
      sql`CALL refresh_continuous_aggregate(${view}::regclass,
            ${new Date(start).toISOString()}::timestamptz, ${new Date(until).toISOString()}::timestamptz)`
    );
  }
}

/**
 * Give up the data from before a restore, once a start has finished on the restored data. The
 * rename is the point of no return: from then on the old data counts as leftover, or carries a
 * name no later start looks for. Data from before any other restore than `id` is left alone.
 */
export async function finishRestore(id: string): Promise<{ keptDatabase: string | null }> {
  // Its last step drops a database under the name that the next restore loads into
  finishing = true;
  try {
    return await giveUpOldData(id);
  } finally {
    finishing = false;
  }
}

async function giveUpOldData(id: string): Promise<{ keptDatabase: string | null }> {
  const { incoming, previous } = databaseNames();
  const { previousMark, incomingMark } = await findDatabases();
  if (previousMark?.id !== id) {
    // Given up by an earlier try, whose drop did not get through
    if (incomingMark?.id === id) await dropIncoming();
    return { keptDatabase: null };
  }

  const { keptDatabase } = await recordRestore(id);
  await setBackgroundWorkers('stop', previous);
  await renameAll(id, () => [
    {
      from: previous,
      to: keptDatabase ?? incoming,
      comment: keptDatabase ? keptPrefix() + id : writeMark({ id }),
    },
  ]);
  // Newer versions of TimescaleDB start the jobs on a rename
  if (keptDatabase) await setBackgroundWorkers('stop', keptDatabase);
  else await dropIncoming();
  return { keptDatabase };
}
