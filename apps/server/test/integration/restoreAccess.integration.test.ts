/**
 * Who can still get in after a restore. On the install a backup came from, a restore must not undo
 * a removed sign-in, a removed phone, a used pairing code, a new password or a new API key. On
 * another install nothing is known about that, and everything comes back as it was.
 *
 * Run with: pnpm --filter @tracearr/server test:integration restoreAccess
 */

import { rm } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-restore-access-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
}));

import { closeAuth, getAuth } from '../../src/lib/auth.js';
import { runStart, stopRecoveryLoop } from '../../src/lib/startSequence.js';
import { setServerMode } from '../../src/serverState.js';
import { keepAccessClosed } from '../../src/services/restoreAccess.js';
import { orchestrateRestore, resumeRestore } from '../../src/services/restoreOrchestrator.js';
import { hashPassword } from '../../src/utils/password.js';
import {
  HOOK_TIMEOUT,
  backUpInUse,
  copyDatabase,
  databaseName,
  dropOwnDatabases,
  fakeApp,
  queryIn,
  sealSource,
  seedAccount,
  serverVersions,
  urlFor,
  useDatabase,
  useWorkerDatabase,
} from './restoreFixtures.js';

const source = databaseName('source');
const live = databaseName('live');
const OWNER = `md5('owner')::uuid`;
let newest: string;
let backup: Awaited<ReturnType<typeof backUpInUse>>;

const session = (name: string) =>
  `INSERT INTO auth_sessions (id, token, user_id, expires_at)
     VALUES ('${name}', '${name}', ${OWNER}, now() + interval '20 days');`;
const phone = (name: string) =>
  `INSERT INTO mobile_sessions (user_id, refresh_token_hash, device_name, device_id, platform)
     VALUES (${OWNER}, '${name}', '${name}', '${name}', 'ios');`;
const code = (name: string) =>
  `INSERT INTO mobile_tokens (token_hash, expires_at, created_by)
     VALUES ('${name}', now() + interval '100 years', ${OWNER});`;
const password = async (user: string, text: string) =>
  `INSERT INTO auth_accounts (id, account_id, provider_id, user_id, password)
     VALUES ('${user}', md5('${user}')::uuid::text, 'credential', md5('${user}')::uuid, '${await hashPassword(text)}');`;

/** What the restored database lets in. */
async function access() {
  const column = async (text: string) =>
    (await queryIn<{ v: string | null }>(live, text)).map((row) => row.v);
  return {
    sessions: await column('SELECT token AS v FROM auth_sessions ORDER BY 1'),
    phones: await column('SELECT refresh_token_hash AS v FROM mobile_sessions ORDER BY 1'),
    codes: await column(
      'SELECT token_hash AS v FROM mobile_tokens WHERE used_at IS NULL ORDER BY 1'
    ),
    apiKey: (await column(`SELECT api_token AS v FROM users WHERE id = ${OWNER}`))[0],
  };
}

const canSignIn = (user: string, text: string) =>
  getAuth()
    .api.signInEmail({ body: { email: `${user}@example.com`, password: text } })
    .then(
      () => true,
      () => false
    );

async function restore(): Promise<void> {
  await useDatabase(live);
  await orchestrateRestore(backup.zip, fakeApp(), backup.metadata, newest);
  const { log } = fakeApp();
  await runStart(log, {
    initializeServices: () => resumeRestore(log),
    initializePostListen: () => Promise.resolve(),
  });
  stopRecoveryLoop();
}

beforeAll(async () => {
  ({ newest } = await serverVersions());
  await copyDatabase(source);
  await seedAccount(source);
  await queryIn(
    source,
    `UPDATE users SET email = 'owner@example.com', api_token = 'key-then';
     INSERT INTO users (id, username, name, email, role, login_access) VALUES
       (md5('mate')::uuid, 'mate', 'Mate', 'mate@example.com', 'admin', 'allow'),
       (md5('late')::uuid, 'late', 'Late', 'late@example.com', 'admin', 'allow');
     ${session('signed-in')} ${session('signed-out-since')}
     ${phone('paired')} ${phone('removed-since')}
     ${code('open')} ${code('used-since')}
     ${await password('owner', 'owner-then')} ${await password('mate', 'mate-then')}`
  );
  await useDatabase(source);
  backup = await backUpInUse();
  await useWorkerDatabase();
  await sealSource(source);
}, HOOK_TIMEOUT);

afterEach(async () => {
  setServerMode('starting');
  await useWorkerDatabase();
  await dropOwnDatabases([source]);
}, HOOK_TIMEOUT);

afterAll(async () => {
  await closeAuth();
  await dropOwnDatabases();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('who can get in after a restore', () => {
  it('stays as it is now on the install the backup came from', async () => {
    await copyDatabase(live, source);
    await queryIn(
      live,
      `DELETE FROM auth_sessions WHERE token = 'signed-out-since';
       DELETE FROM mobile_sessions WHERE refresh_token_hash = 'removed-since';
       UPDATE mobile_tokens SET used_at = now() WHERE token_hash = 'used-since';
       UPDATE users SET api_token = 'key-now' WHERE id = ${OWNER};
       UPDATE auth_accounts SET password = '${await hashPassword('owner-now')}' WHERE id = 'owner';
       ${session('signed-in-later')} ${phone('paired-later')}
       ${await password('late', 'late-now')}`
    );

    await restore();

    expect(await access()).toEqual({
      sessions: ['signed-in'],
      phones: ['paired'],
      codes: ['open'],
      apiKey: 'key-now',
    });
    expect(await canSignIn('owner', 'owner-then')).toBe(false);
    expect(await canSignIn('owner', 'owner-now')).toBe(true);
    expect(await canSignIn('mate', 'mate-then')).toBe(true);
    expect(await canSignIn('late', 'late-now')).toBe(true);
  }, 90_000);

  it('comes back as it was in the backup on another install', async () => {
    await copyDatabase(live);
    await queryIn(
      live,
      `INSERT INTO users (id, username, name, role, api_token)
         VALUES (md5('somebody else')::uuid, 'owner', 'Owner', 'owner', 'key-of-this-install')`
    );

    await restore();

    expect(await access()).toEqual({
      sessions: ['signed-in', 'signed-out-since'],
      phones: ['paired', 'removed-since'],
      codes: ['open', 'used-since'],
      apiKey: 'key-then',
    });
    expect(await canSignIn('owner', 'owner-then')).toBe(true);
  }, 90_000);

  it('gives a backup from before the sign-in tables the password that its migration reads', async () => {
    const old = databaseName('old');
    await copyDatabase(live, source);
    await copyDatabase(old, source);
    await queryIn(
      old,
      `DROP TABLE auth_sessions, auth_accounts, auth_verifications;
       UPDATE users SET password_hash = 'hash-then' WHERE id IN (${OWNER}, md5('late')::uuid)`
    );
    await queryIn(live, `UPDATE auth_accounts SET password = 'hash-now' WHERE id = 'owner'`);

    const clients = [live, old].map((name) => new pg.Client({ connectionString: urlFor(name) }));
    const [now, restored] = clients as [pg.Client, pg.Client];
    await Promise.all(clients.map((client) => client.connect()));
    await keepAccessClosed(now, restored);
    await Promise.all(clients.map((client) => client.end()));

    const rows = await queryIn<{ username: string; password_hash: string }>(
      old,
      `SELECT username, password_hash FROM users WHERE username <> 'mate' ORDER BY 1`
    );
    // The second one has no password now, which is no reason to take the old one away
    expect(rows).toEqual([
      { username: 'late', password_hash: 'hash-then' },
      { username: 'owner', password_hash: 'hash-now' },
    ]);
  }, 60_000);
});
