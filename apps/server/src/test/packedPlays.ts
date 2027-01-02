/** Plays for the suites that look at which compressed batches of a chunk a write touches. */

import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';

/** As many rows as TimescaleDB puts in one batch */
export const BATCH_ROWS = 1000;

/** A batch holds the plays of one server, sorted by account: this one's come first */
export const firstAccountId = () => crypto.randomUUID().replace(/^.{8}/, '00000000');

/** As many plays of that account as a batch holds, or fewer, spread over some minutes */
export async function fillBatch(
  serverId: string,
  accountId: string,
  from: Date,
  options: {
    rows?: number;
    minutes?: number;
    mediaId?: string;
    profileId?: string;
    imported?: boolean;
    ipAddress?: string;
  } = {}
): Promise<void> {
  const { rows = BATCH_ROWS, minutes = 40, mediaId = null, profileId = null } = options;
  const { imported = false, ipAddress = '10.0.0.1' } = options;
  await db.execute(sql`
    INSERT INTO sessions (server_id, server_user_id, session_key, external_session_id, state,
      media_type, media_title, rating_key, media_id, profile_id, started_at, stopped_at, last_seen_at,
      duration_ms, ip_address, quality)
    SELECT ${serverId}::uuid, ${accountId}::uuid, 'filler-' || i,
      CASE WHEN ${imported}::boolean THEN 'filler-' || i END, 'stopped',
      'movie', 'Filler', 'rk-new', ${mediaId}::uuid, ${profileId}::uuid, at, at, at, 10000, ${ipAddress}, '1080p'
    FROM generate_series(0, ${rows}::int - 1) i,
      LATERAL (SELECT ${from.toISOString()}::timestamptz
        + i * ${minutes}::int * INTERVAL '1 minute' / ${rows}::int AS at) t
  `);
}
