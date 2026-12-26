/**
 * Databases of their own for the restore suites. A restore creates, renames and drops whole
 * databases, so these never run against the worker's shared one.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupMetadata } from '@tracearr/shared';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { vi } from 'vitest';
import { recreatePool } from '../../src/db/client.js';
import { runMigrationsGuarded } from '../../src/db/migrationRunner.js';
import { initTimescaleDB } from '../../src/db/timescale.js';
import { createBackup, extractDump } from '../../src/services/backup.js';
import { resetSettingsCache } from '../../src/services/settings.js';

/** Dropping a database waits for a checkpoint, which takes long while other suites are writing. */
export const HOOK_TIMEOUT = 120_000;

const MIGRATED_TEMPLATE = 'tracearr_test_template';
const workerUrl = process.env.DATABASE_URL!;
const prefix = `tracearr_rst_${randomBytes(3).toString('hex')}`;

export const quote = (name: string) => pg.escapeIdentifier(name);
export const databaseName = (label: string) => `${prefix}_${label}`;

export function urlFor(database: string): string {
  const url = new URL(workerUrl);
  url.pathname = `/${encodeURI(database)}`;
  return url.toString();
}

export async function queryIn<Row = Record<string, unknown>>(
  database: string,
  text: string,
  params?: unknown[]
): Promise<Row[]> {
  const client = new pg.Client({ connectionString: urlFor(database) });
  client.on('error', () => undefined);
  await client.connect();
  try {
    return (await client.query(text, params)).rows as Row[];
  } finally {
    await client.end().catch(() => undefined);
  }
}

export const admin = <Row = Record<string, unknown>>(text: string, params?: unknown[]) =>
  queryIn<Row>('postgres', text, params);

/** Every database this file made that still exists, by name. */
export async function ownDatabases(): Promise<string[]> {
  const rows = await admin<{ datname: string }>(
    'SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname',
    [prefix]
  );
  return rows.map((row) => row.datname);
}

export async function dropOwnDatabases(except: string[] = []): Promise<void> {
  for (const name of await ownDatabases()) {
    if (!except.includes(name)) await admin(`DROP DATABASE ${quote(name)} WITH (FORCE)`);
  }
}

/** Only a database nobody is connected to can be copied, TimescaleDB's own scheduler included. */
export async function sealSource(name: string): Promise<void> {
  await queryIn(name, 'SELECT _timescaledb_functions.stop_background_workers()');
  await admin(`ALTER DATABASE ${quote(name)} ALLOW_CONNECTIONS false`);
  await admin('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [name]);
}

export async function copyDatabase(name: string, from = MIGRATED_TEMPLATE): Promise<void> {
  await admin(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(from)}`);
}

/** Point the application at a database, the way a deployment's DATABASE_URL would. */
export async function useUrl(url: string): Promise<void> {
  process.env.DATABASE_URL = url;
  await recreatePool();
  resetSettingsCache();
}

export const useDatabase = (name: string) => useUrl(urlFor(name));

export const useWorkerDatabase = () => useUrl(workerUrl);

/** The TimescaleDB version the server runs, and the newest it can still load from the minor before. */
export async function serverVersions(): Promise<{ newest: string; older: string }> {
  const rows = await admin<{ version: string }>(
    `SELECT version FROM pg_available_extension_versions
     WHERE name = 'timescaledb' AND version ~ '^[0-9.]+$'
     ORDER BY string_to_array(version, '.')::int[] DESC`
  );
  const minor = (version: string) => version.replace(/\.\d+$/, '');
  const newest = rows[0]!.version;
  const older = rows.find(({ version }) => minor(version) !== minor(newest))!.version;
  return { newest, older };
}

/** A migrated database whose TimescaleDB extension is at `version`. */
export async function createAtVersion(
  name: string,
  version: string,
  migrations: string
): Promise<void> {
  await admin(`CREATE DATABASE ${quote(name)} TEMPLATE template0`);
  await queryIn(name, `CREATE EXTENSION timescaledb VERSION '${version}'`);
  await useDatabase(name);
  await runMigrationsGuarded(migrations);
  await initTimescaleDB();
}

/** The setting that pg_restore writes from version 17 on and older servers do not know. */
export const SETTING_LINE = 'SET transaction_timeout = 0;';

/** One owner with an account on one server, and nothing played. */
export async function seedAccount(name: string): Promise<void> {
  await queryIn(
    name,
    `INSERT INTO servers (id, name, type, url, token)
       VALUES (md5('server')::uuid, 'Plex', 'plex', 'http://127.0.0.1:9', 'token');
     INSERT INTO users (id, username, name, role) VALUES (md5('owner')::uuid, 'owner', 'Owner', 'owner');
     INSERT INTO server_users (id, user_id, server_id, external_id, username)
       VALUES (md5('account')::uuid, md5('owner')::uuid, md5('server')::uuid, '1', 'owner')`
  );
}

/**
 * One owner and `count` plays, ten hours apart, with everything older than 60 days compressed. The
 * setting line is also in a title, a function body and a row of its own, where it has to survive.
 */
export async function seedPlays(name: string, count: number): Promise<void> {
  await seedAccount(name);
  await queryIn(
    name,
    `INSERT INTO sessions (id, server_id, server_user_id, session_key, state, media_type, media_title,
         rating_key, started_at, stopped_at, last_seen_at, duration_ms, total_duration_ms, progress_ms,
         ip_address)
       SELECT md5('play' || i)::uuid, md5('server')::uuid, md5('account')::uuid, i::text, 'stopped',
         'movie', CASE i WHEN 7 THEN '${SETTING_LINE}' ELSE 'Movie ' || i END, i::text, t, t + interval '1 hour', t + interval '1 hour',
         3600000, 3600000, 3600000, '10.0.0.1'
       FROM (SELECT i, date_trunc('hour', now()) - i * interval '10 hours' AS t
             FROM generate_series(1, ${count}) i) plays;
     CREATE TABLE odd_lines (line text);
     INSERT INTO odd_lines VALUES ('${SETTING_LINE}');
     CREATE FUNCTION odd_body() RETURNS void LANGUAGE plpgsql AS $body$
BEGIN
${SETTING_LINE}
END $body$`
  );
  await queryIn(
    name,
    `SELECT compress_chunk(c, true) FROM show_chunks('sessions', older_than => interval '60 days') c`
  );
  await queryIn(name, `CALL refresh_continuous_aggregate('daily_bandwidth_by_user', NULL, NULL)`);
}

export interface Contents {
  plays: number;
  checksum: string | null;
  users: number;
  bandwidthDays: number;
  /** Where the setting line turned up: a title, a row and a function body. */
  oddLines: number;
}

export async function contents(name: string): Promise<Contents> {
  const [row] = await queryIn<Contents>(
    name,
    `SELECT (SELECT count(*)::int FROM sessions) AS plays,
       (SELECT md5(string_agg(id::text || started_at || duration_ms || media_title, '|' ORDER BY id)) FROM sessions) AS checksum,
       (SELECT count(*)::int FROM users) AS users,
       (SELECT count(*)::int FROM daily_bandwidth_by_user) AS "bandwidthDays",
       ((SELECT count(*) FROM sessions WHERE media_title = $1)
         + (SELECT count(*) FROM odd_lines WHERE line = $1)
         + (SELECT count(*) FROM pg_proc WHERE proname = 'odd_body'
              AND $1 = ANY(string_to_array(prosrc, E'\\n'))))::int AS "oddLines"`,
    [SETTING_LINE]
  );
  return row!;
}

/** At least what was compressed by hand: the policy may have got to more by the time it is read. */
export async function compressedChunks(name: string): Promise<number> {
  const [row] = await queryIn<{ n: number }>(
    name,
    `SELECT count(*)::int AS n FROM timescaledb_information.chunks
     WHERE hypertable_name = 'sessions' AND is_compressed`
  );
  return row!.n;
}

/** A folder of its own under the suite's BACKUP_DIR, which each suite removes at its end. */
export function scratchDir(): string {
  const base = process.env.BACKUP_DIR!;
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, 'made-'));
}

/** Back up the database in use and unpack the dump where a start does not clean it up. */
export async function backUpInUse(): Promise<{
  zip: string;
  metadata: BackupMetadata;
  dumpPath: string;
}> {
  const dir = scratchDir();
  const { filePath, metadata } = await createBackup(dir);
  const extracted = await extractDump(filePath);
  const dumpPath = join(dir, 'database.dump');
  await rename(extracted.dumpPath, dumpPath);
  return { zip: filePath, metadata, dumpPath };
}

export async function extensionVersion(name: string): Promise<string> {
  const [row] = await queryIn<{ extversion: string }>(
    name,
    `SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'`
  );
  return row!.extversion;
}

export function fakeApp(): FastifyInstance {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as FastifyInstance;
}
