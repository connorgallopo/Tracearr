/**
 * Database client and connection pool
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import {
  KEEP_ALIVE,
  liveDatabaseName,
  missingTimescaleLibrary,
  READABLE,
  UNNAMED,
  withDatabase,
} from './connection.js';
import * as schema from './schema.js';

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL environment variable is required');
}

// Set by the connection budget service; survives recreatePool()
let poolMaxOverride: number | null = null;
let pageReadMaxOverride: number | null = null;

/** Until the connection budget has asked the database what it has room for. */
const DEFAULT_POOL_MAX = 10;

/** A server that is down is noticed after this long, by everything that opens a connection. */
const CONNECT_TIMEOUT_MS = 5000;

/** A server that answers is only busy, so a request waits its turn for a connection this long. */
const TURN_TIMEOUT_MS = 30_000;

/** The pool has one timeout for both waits, so opening a connection keeps its own here. */
class PoolClient extends pg.Client {
  constructor(config?: pg.ClientConfig) {
    super({ ...config, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  }
}

/**
 * Since 16, COUNT(DISTINCT) is fed by a sort of all rows, which takes twice as long over a whole
 * history. The setting can't be a connection option: 15 does not know it and would refuse to connect.
 */
const NEW_CONNECTION = `${READABLE};
  SELECT set_config('enable_presorted_aggregate', 'off', false)
  WHERE current_setting('server_version_num')::int >= 160000`;

/** Connections that page reads leave free, so a poll never waits behind the pages people open. */
export const KEPT_FROM_PAGES = 2;

const readingPage = new AsyncLocalStorage<true>();

/** Runs `work`, and all it goes on to call, as the read of a page. */
export function asPageRead<T>(work: () => T): T {
  return readingPage.run(true, work);
}

type ConnectCallback = Parameters<pg.Pool['connect']>[0];

/**
 * Page reads wait for their turn before they get in line for a connection. So whatever else asks
 * is first in line, also for the next connection a page gives back.
 */
class AppPool extends Pool {
  private pageReads = 0;
  private readonly waiting: (() => void)[] = [];

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    if (!readingPage.getStore()) return callback ? super.connect(callback) : super.connect();
    const connected = this.connectForPage();
    if (!callback) return connected;
    connected.then(
      (client) => callback(undefined, client, client.release.bind(client)),
      (err: unknown) => callback(err as Error, undefined, () => undefined)
    );
  }

  private async connectForPage(): Promise<pg.PoolClient> {
    if (this.pageReads >= this.pageReadMax()) await this.pageTurn();
    else this.pageReads++;
    try {
      const client = await super.connect();
      const release = client.release.bind(client);
      client.release = (err) => {
        release(err);
        this.endPageRead();
      };
      return client;
    } catch (err) {
      this.endPageRead();
      throw err;
    }
  }

  pageReadMax(): number {
    return pageReadMaxOverride ?? Math.max(1, (this.options.max ?? 0) - KEPT_FROM_PAGES);
  }

  private pageTurn(): Promise<void> {
    return new Promise((resolve, reject) => {
      const turn = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(turn), 1);
        reject(new Error('timeout exceeded when waiting for other page reads'));
      }, TURN_TIMEOUT_MS);
      this.waiting.push(turn);
    });
  }

  /** The turn goes straight to the page that waited longest, and is given up when none does. */
  private endPageRead(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.pageReads--;
  }
}

function createPool(): AppPool {
  const p = new AppPool({
    connectionString: process.env.DATABASE_URL,
    ...KEEP_ALIVE,
    Client: PoolClient,
    max: poolMaxOverride ?? DEFAULT_POOL_MAX,
    // A fresh backend loads every sessions chunk's indexes before it can plan, ~0.1-0.5 s
    // on a long history, so the steady-state pair stays open and only bursts above it close.
    min: 2,
    idleTimeoutMillis: 20000, // Close idle connections after 20s
    connectionTimeoutMillis: TURN_TIMEOUT_MS, // Max wait to acquire a connection from the pool (not running query timeout)
    maxUses: 7500, // Max queries per connection before refresh (prevents memory leaks)
    allowExitOnIdle: false, // Keep pool alive during idle periods
    // Disable JIT — counterproductive for OLTP queries against TimescaleDB hypertables.
    // Custom plans only: under auto, the 6th run of a named statement builds a generic plan that
    // cannot exclude hypertable chunks at plan time (628 ms spike, 47 MB backend vs 2.4 MB).
    options: '-c jit=off -c plan_cache_mode=force_custom_plan',
    // oxlint-disable-next-line typescript/no-misused-promises -- the pool waits for it, its types do not say so
    onConnect: (client) => client.query(NEW_CONNECTION),
  });

  // The pool listens on idle connections only. One that is lost between two statements of a
  // transaction would end the process; the next statement rejects to its caller either way.
  p.on('connect', (client) => {
    client.on('error', (err) => {
      console.error('[DB Connection Error]', err.message);
    });
  });
  // Without this the pool passes on what its idle connections report, with the same result
  p.on('error', () => undefined);

  return p;
}

/**
 * Dedicated non-pooled client for sessions the pool can't hand out (advisory
 * locks, ALTER EXTENSION, migrations). Always carries an error listener: a
 * severed connection (postgres crash/restart) emits 'error' on an idle client,
 * and an unhandled 'error' event kills the process. A query in flight when the
 * connection drops rejects to its caller instead, listener or not.
 * `context` names the owner in the log line.
 */
export function createRawPgClient(context: string): pg.Client {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ...KEEP_ALIVE });
  client.on('error', (err) => {
    console.error(`[DB Client Error] (${context})`, err.message);
  });
  return client;
}

let pool = createPool();
// Exported as `let` so recreatePool() can reassign it. ESM live bindings ensure
// all modules importing `db` automatically see the new instance after reassignment.
export let db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });

/** Transaction handle, or the plain client when there is no surrounding transaction. */
export type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

/**
 * Resize the live pool, and set how much of it page reads may use when that is less than all but
 * KEPT_FROM_PAGES. pg-pool reads options.max on every acquire; connections above a lowered cap
 * drain through idleTimeoutMillis.
 */
export function setPoolMax(max: number, pageReads: number | null = null): void {
  poolMaxOverride = max;
  pageReadMaxOverride = pageReads;
  pool.options.max = max;
}

export function getPoolMax(): number {
  return pool.options.max ?? 0;
}

export function getPageReadMax(): number {
  return pool.pageReadMax();
}

/**
 * Destroy the current pool and create a fresh one.
 * Used after ALTER EXTENSION updates so new connections pick up the updated extension,
 * and during restore to re-establish connections after DB replacement.
 *
 * Safe to call even if the pool was already closed via closeDatabase().
 */
export async function recreatePool(): Promise<void> {
  try {
    await pool.end();
  } catch {
    // Pool may already be closed (e.g. closeDatabase() was called first)
  }
  pool = createPool();
  db = drizzle(pool, { schema });
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

function logConnectError(err: unknown): void {
  const code = (err as { code?: string }).code;
  const message = err instanceof Error ? err.message : String(err);
  console.error('[DB Connect Error]', code ? `${code} ${message}` : message);
}

async function readOutsidePool(): Promise<void> {
  await withDatabase(liveDatabaseName(), UNNAMED, (client) => client.query(READABLE), {
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
}

/**
 * Whether the database is there for a start, which can also begin on one that answers nothing until
 * the start has updated TimescaleDB. Not asked on the pool: its sessions would load the old version.
 */
export async function canStartOnDatabase(): Promise<boolean> {
  try {
    await readOutsidePool();
    return true;
  } catch (err) {
    if (missingTimescaleLibrary(err)) return true;
    logConnectError(err);
    return false;
  }
}

/** Whether the database answers now. A pool with every connection in use says nothing about that. */
export async function checkDatabaseConnection(): Promise<boolean> {
  try {
    if (pool.idleCount <= pool.waitingCount && pool.totalCount >= getPoolMax()) {
      await readOutsidePool();
      return true;
    }
    const client = await pool.connect();
    try {
      await client.query(READABLE);
    } catch (err) {
      client.release(true);
      throw err;
    }
    client.release();
    return true;
  } catch (err) {
    logConnectError(err);
    return false;
  }
}

export async function runMigrations(migrationsFolder: string): Promise<void> {
  await migrate(db, { migrationsFolder });
}
