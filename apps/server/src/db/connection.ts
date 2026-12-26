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

/** A client like the app's own, on another database of the same server. */
export function createClientOn(database: string, applicationName: string): pg.Client {
  const client = new pg.Client({ connectionString: databaseUrl(), ...KEEP_ALIVE });
  Object.assign(parametersOf(client), { database, application_name: applicationName });
  client.database = database;
  return client;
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

/** Run on a connection of its own. */
export async function withDatabase<T>(
  database: string,
  applicationName: string,
  run: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = createClientOn(database, applicationName);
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
