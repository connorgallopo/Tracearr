/**
 * A backup holds the sign-ins, paired phones, pairing codes, passwords and API key of its time.
 * Restored where it came from, it would let in whoever was shut out since: a browser that was
 * signed out, a phone that was removed, somebody who knew the old password. So on the same install
 * these stay as they are now, and only the rest of the data goes back.
 *
 * Roles, blocks, deleted people and linked media server accounts do come back. They can be what the
 * restore is for.
 */

import type pg from 'pg';

async function values(client: pg.Client, text: string): Promise<string[]> {
  return (await client.query<{ v: string }>(text)).rows.map(({ v }) => v);
}

/** An install creates its owner under a random id, so a backup with an owner known here is ours. */
async function isFromHere(now: pg.Client, restored: pg.Client): Promise<boolean> {
  const owners = await values(restored, `SELECT id AS v FROM users WHERE role = 'owner'`);
  const { rows } = await now.query('SELECT 1 FROM users WHERE id = ANY($1::uuid[])', [owners]);
  return rows.length > 0;
}

/**
 * Bring a loaded backup in line with who may get in now, before it goes live. `now` is only read.
 * Compares the secrets themselves, so that one that was replaced under the same id counts as gone.
 */
export async function keepAccessClosed(now: pg.Client, restored: pg.Client): Promise<void> {
  if (!(await isFromHere(now, restored))) return;

  await restored.query('DELETE FROM mobile_sessions WHERE refresh_token_hash <> ALL($1)', [
    await values(now, 'SELECT refresh_token_hash AS v FROM mobile_sessions'),
  ]);
  // A code that was used since would pair a second phone
  await restored.query('DELETE FROM mobile_tokens WHERE token_hash <> ALL($1)', [
    await values(now, 'SELECT token_hash AS v FROM mobile_tokens WHERE used_at IS NULL'),
  ]);

  const { rows: people } = await now.query<{ id: string; key: string | null; pass: string | null }>(
    `SELECT u.id, u.api_token AS key, a.password AS pass
     FROM users u
     LEFT JOIN auth_accounts a ON a.user_id = u.id AND a.provider_id = 'credential'`
  );
  await restored.query(
    `UPDATE users u SET api_token = today.key
     FROM unnest($1::uuid[], $2::text[]) AS today(id, key)
     WHERE u.id = today.id AND u.api_token IS DISTINCT FROM today.key`,
    [people.map(({ id }) => id), people.map(({ key }) => key)]
  );

  // Someone without a password now keeps the one in the backup: it can be their only way in
  const withPassword = people.filter(({ pass }) => pass);
  const passwords = [withPassword.map(({ id }) => id), withPassword.map(({ pass }) => pass)];
  const { rows: tables } = await restored.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'auth_accounts'`
  );
  if (tables.length === 0) {
    // Made before sign-ins had tables. The migration that adds them takes the password from here
    await restored.query(
      `UPDATE users u SET password_hash = today.pass
       FROM unnest($1::uuid[], $2::text[]) AS today(id, pass) WHERE u.id = today.id`,
      passwords
    );
    return;
  }

  await restored.query('DELETE FROM auth_sessions WHERE token <> ALL($1)', [
    await values(now, 'SELECT token AS v FROM auth_sessions'),
  ]);
  await restored.query(
    `UPDATE auth_accounts a SET password = today.pass
     FROM unnest($1::uuid[], $2::text[]) AS today(id, pass)
     WHERE a.user_id = today.id AND a.provider_id = 'credential'`,
    passwords
  );
  await restored.query(
    `INSERT INTO auth_accounts (id, account_id, provider_id, user_id, password)
     SELECT gen_random_uuid()::text, u.id::text, 'credential', u.id, today.pass
     FROM unnest($1::uuid[], $2::text[]) AS today(id, pass) JOIN users u ON u.id = today.id
     WHERE NOT EXISTS (
       SELECT 1 FROM auth_accounts a WHERE a.user_id = u.id AND a.provider_id = 'credential'
     )`,
    passwords
  );
}
