/**
 * Connections to databases other than the live one, and the same connection for pg_dump, psql and
 * pg_restore. DATABASE_URL is only ever taken apart by node-postgres: it accepts forms that `new
 * URL` does not, such as a raw % in the password or a socket, and the app runs fine on those.
 */

import pg from 'pg';

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  return url;
}

interface ConnectionParameters {
  host?: string;
  port: number;
  user?: string;
  password?: string | null;
  database?: string;
  options?: string;
  ssl?: boolean | { rejectUnauthorized?: boolean };
}

/** Not in the public types, and the only place node-postgres keeps what it made of the URL. */
const parametersOf = (client: pg.Client) =>
  (client as unknown as { connectionParameters: ConnectionParameters }).connectionParameters;

function connectionParameters(): ConnectionParameters {
  return parametersOf(new pg.Client({ connectionString: databaseUrl() }));
}

export function liveDatabaseName(): string {
  const { database } = connectionParameters();
  if (!database) throw new Error('DATABASE_URL does not name a database');
  return database;
}

/** A connection that dies without a word is noticed within half a minute, not waited on for good. */
export const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };

export interface ClientOptions {
  /** Settings for a session whose first statement has to be another one. */
  settings?: Record<string, string>;
  connectionTimeoutMillis?: number;
}

/** A client like the app's own, on another database of the same server. */
export function createClientOn(
  database: string,
  applicationName: string,
  { settings = {}, connectionTimeoutMillis }: ClientOptions = {}
): pg.Client {
  const client = new pg.Client({
    connectionString: databaseUrl(),
    connectionTimeoutMillis,
    ...KEEP_ALIVE,
  });
  const parameters = parametersOf(client);
  const options = Object.entries(settings).map(([name, value]) => `-c ${name}=${value}`);
  Object.assign(parameters, {
    database,
    application_name: applicationName,
    ...(options.length > 0
      ? { options: [parameters.options, ...options].filter(Boolean).join(' ') }
      : {}),
  });
  client.database = database;
  return client;
}

/**
 * The TimescaleDB version that a statement failed for because the server has no library for it, or
 * null for any other failure. A newer database image can lack the one that the database is still at.
 */
export function missingTimescaleLibrary(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const { code } = error as { code?: string };
  const [, version] = /timescaledb-(\d+\.\d+\.\d+(?:-\w+)?)/.exec(error.message) ?? [];
  return code === '58P01' && version ? version : missingTimescaleLibrary(error.cause);
}

/** The connection as environment variables, the one form that pg_dump, psql and pg_restore share. */
export function libpqEnvironment(): Record<string, string> {
  const { host, port, user, password, database, options, ssl } = connectionParameters();
  const query = databaseUrl().split('?')[1];
  const files = new URLSearchParams(query);
  const verified = typeof ssl !== 'object' || ssl.rejectUnauthorized !== false;
  const variables = {
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGPASSWORD: password,
    PGDATABASE: database,
    PGOPTIONS: options,
    PGSSLMODE: ssl ? 'require' : null,
    PGSSLCERT: files.get('sslcert'),
    PGSSLKEY: files.get('sslkey'),
    PGSSLROOTCERT: verified ? files.get('sslrootcert') : null,
  };
  return Object.fromEntries(
    Object.entries(variables).filter((entry): entry is [string, string] => Boolean(entry[1]))
  );
}

/**
 * Names the database for `-d`. These settings have no environment variable: without them a tool
 * whose connection dies silently waits for good.
 */
export function libpqTarget(database: string): string {
  const name = database.replace(/[\\']/g, '\\$&');
  return (
    `dbname='${name}' keepalives_idle=10 keepalives_interval=5 keepalives_count=4 ` +
    'tcp_user_timeout=300000'
  );
}

/**
 * Fails when this database cannot be read as it is: where the server has no library for its
 * TimescaleDB version, only the first statement of a session says so. The ones after it run without
 * TimescaleDB, where most plays are missing and new ones are lost, and a pooler hands out sessions
 * that had their first statement long ago. Calling into the library fails every time. Does nothing
 * without TimescaleDB, whose functions were in another schema before 2.12.
 * A plain statement, so that others can follow it in the same query, after a semicolon.
 */
export const READABLE = `DO $$
  DECLARE
    known text;
  BEGIN
    known := coalesce(
      to_regprocedure('_timescaledb_functions.get_os_info()'),
      to_regprocedure('_timescaledb_internal.get_os_info()'))::text;
    IF known IS NOT NULL THEN
      EXECUTE 'SELECT ' || known;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END $$`;

/** What node-postgres keeps of a connection and leaves out of its types. */
interface Internals {
  processID: number;
  secretKey: number;
  connection: {
    connect: (portOrSocket: number | string, host?: string) => void;
    cancel: (processID: number, secretKey: number) => void;
    on: (event: 'connect' | 'error', listener: () => void) => void;
  };
}

/**
 * Make PostgreSQL itself give up what a client is running, also through a pooler. Hanging up does
 * not: a statement that waits for a lock goes on waiting.
 */
export function cancelRunning(client: pg.Client): void {
  const { processID, secretKey } = client as unknown as Internals;
  const { connection } = new pg.Client({ connectionString: databaseUrl() }) as unknown as Internals;
  connection.on('error', () => undefined);
  connection.on('connect', () => connection.cancel(processID, secretKey));
  if (client.host.startsWith('/')) connection.connect(`${client.host}/.s.PGSQL.${client.port}`);
  else connection.connect(client.port, client.host);
}

/**
 * No name for the connection: a pooler sets that with a statement of its own before the first one. A
 * TimescaleDB that is behind can then not be updated, and where its library is missing the pooler
 * only answers "invalid server parameter".
 */
export const UNNAMED = '';

/** Run on a connection of its own. */
export async function withDatabase<T>(
  database: string,
  applicationName: string,
  run: (client: pg.Client) => Promise<T>,
  options?: ClientOptions
): Promise<T> {
  const client = createClientOn(database, applicationName, options);
  client.on('error', (err) => {
    console.error(`[DB Client Error] (${applicationName})`, err.message);
  });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end().catch(() => {
      /* the connection may already be gone */
    });
  }
}

/** Not a superuser, or a TimescaleDB without these functions: nothing that trying again changes. */
const CANNOT_CONTROL_WORKERS = new Set(['42501', '3F000', '42883']);

/**
 * TimescaleDB's scheduler for one database, with the compression, retention and refresh jobs it
 * runs. Best effort: no caller may depend on the jobs being off. False when it may work later.
 */
export async function setBackgroundWorkers(
  action: 'start' | 'stop',
  database?: string
): Promise<boolean> {
  try {
    await withDatabase(database ?? liveDatabaseName(), 'tracearr-workers', (client) =>
      client.query(`SELECT _timescaledb_functions.${action}_background_workers()`)
    );
    return true;
  } catch (err) {
    if (CANNOT_CONTROL_WORKERS.has((err as { code?: string }).code ?? '')) return true;
    const where = database ?? 'the live database';
    console.warn(`[TimescaleDB] Could not ${action} the background workers of ${where}:`, err);
    return false;
  }
}
