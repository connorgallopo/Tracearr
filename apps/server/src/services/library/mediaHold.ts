/**
 * Episodes of one show held for one rule while the show is still arriving. A batch lives in
 * Redis between syncs. A send claims it whole, and rows a sync adds before the claim is
 * released open the next batch.
 */

import { and, inArray, isNull } from 'drizzle-orm';
import { REDIS_KEYS, TIME_MS } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { libraryItems } from '../../db/schema.js';
import { getRedis } from '../../lib/redisShared.js';
import {
  MEDIA_BUFFER_CAP,
  SYNCED_MEDIA_COLUMNS,
  toSyncedMediaRow,
  type SyncedMediaRow,
} from './mediaAnnounce.js';

/** A batch sends this long after it opened, however much is still arriving. */
export const MEDIA_HOLD_CEILING_MS = 10 * TIME_MS.MINUTE;

/**
 * A stopped server's timers fire when it is back, however long that took, so a batch has to
 * outlast a night with the server down. Only a batch nobody sends expires.
 */
export const MEDIA_HOLD_TTL_SECONDS = TIME_MS.DAY / 1000;

export interface HoldKey {
  serverId: string;
  showKey: string;
  automationId: string;
}

/** A batch keeps ids, not contents: the send reads each row as it stands then. */
export interface HeldRow {
  libraryItemId: string;
  libraryId: string;
  libraryName: string;
}

// The open batch is a hash of `opened` plus one field per row, numbered from 0 in arrival order.
const ADD_SCRIPT = `redis.call('HSETNX', KEYS[1], 'opened', ARGV[1])
local next = redis.call('HLEN', KEYS[1]) - 1
for i = 4, #ARGV do
  if next >= tonumber(ARGV[3]) then break end
  redis.call('HSET', KEYS[1], tostring(next), ARGV[i])
  next = next + 1
end
redis.call('EXPIRE', KEYS[1], ARGV[2])
return redis.call('HGET', KEYS[1], 'opened')`;

// Only an empty claim takes the open batch: an unreleased claim comes back as it was, so a
// send that dispatched and then failed replays the same subjects, and the send gate stops
// the ones that already went out.
const CLAIM_SCRIPT = `if redis.call('LLEN', KEYS[2]) == 0 then
  local count = redis.call('HLEN', KEYS[1]) - 1
  for i = 0, count - 1 do
    redis.call('RPUSH', KEYS[2], redis.call('HGET', KEYS[1], tostring(i)))
  end
  redis.call('DEL', KEYS[1])
end
redis.call('EXPIRE', KEYS[2], ARGV[1])
return redis.call('LRANGE', KEYS[2], 0, -1)`;

const holdKeys = ({ serverId, automationId, showKey }: HoldKey) =>
  [
    REDIS_KEYS.MEDIA_HOLD(serverId, automationId, showKey),
    REDIS_KEYS.MEDIA_HOLD_CLAIM(serverId, automationId, showKey),
  ] as const;

/** Adds rows to the batch, opening it when there is none. Rows past MEDIA_BUFFER_CAP are left out. */
export async function addToHold(
  key: HoldKey,
  rows: readonly HeldRow[],
  now: number
): Promise<{ openedAt: number }> {
  const [hold] = holdKeys(key);
  const opened = (await getRedis().eval(
    ADD_SCRIPT,
    1,
    hold,
    now,
    MEDIA_HOLD_TTL_SECONDS,
    MEDIA_BUFFER_CAP,
    ...rows.map((row) => JSON.stringify(row))
  )) as string;
  return { openedAt: Number(opened) };
}

/**
 * Takes the batch for sending. A claim an interrupted send left behind comes back unchanged,
 * and the batch opened since waits for the claim after its release.
 */
export async function claimHold(key: HoldKey): Promise<HeldRow[]> {
  const claimed = (await getRedis().eval(
    CLAIM_SCRIPT,
    2,
    ...holdKeys(key),
    MEDIA_HOLD_TTL_SECONDS
  )) as string[];
  return claimed.map((row) => JSON.parse(row) as HeldRow);
}

export async function releaseHold(key: HoldKey): Promise<void> {
  const [, claim] = holdKeys(key);
  await getRedis().del(claim);
}

export async function claimedRowCount(key: HoldKey): Promise<number> {
  const [, claim] = holdKeys(key);
  return getRedis().llen(claim);
}

export async function loadSyncedMediaRows(ids: readonly string[]): Promise<SyncedMediaRow[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select(SYNCED_MEDIA_COLUMNS)
    .from(libraryItems)
    .where(and(inArray(libraryItems.id, [...ids]), isNull(libraryItems.removedAt)));
  return rows.map(toSyncedMediaRow);
}
