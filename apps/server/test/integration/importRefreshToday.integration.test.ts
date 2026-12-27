/**
 * What an import refreshes when its newest play is from today.
 *
 * Reads take today live from sessions for as long as no refresh has stored it. Once one has, a
 * play that starts later that day is missing until the refresh policy covers the whole day.
 *
 * Run with: pnpm --filter @tracearr/server test:integration importRefreshToday
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { floorToUtcDay } from '../../src/db/sessions/rules.js';
import { refreshAggregates } from '../../src/db/timescale.js';
import { refreshImportAggregates } from '../../src/services/import/aggregates.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const today = floorToUtcDay(new Date());
const todayAt = (minutes: number) => new Date(today.getTime() + minutes * MINUTE_MS);
const earlier = new Date(today.getTime() - 20 * DAY_MS + DAY_MS / 2);

describe('refreshing the aggregates after an import with plays from today', () => {
  let serverId: string;
  let serverUserId: string;

  beforeEach(async () => {
    // Another file on this worker may have stored today already, which emptying the tables keeps.
    // Its rows have to go too: the next refresh sets the watermark by the newest one.
    await storeToday();
    await db.execute(sql`
      UPDATE _timescaledb_catalog.continuous_aggs_watermark
      SET watermark = LEAST(watermark,
        _timescaledb_functions.to_unix_microseconds(${today.toISOString()}::timestamptz))`);
    serverId = (await createTestServer({ type: 'plex' })).id;
    const user = await createTestUser({ role: 'member' });
    serverUserId = (await createTestServerUser({ userId: user.id, serverId })).id;
  });

  const play = (ratingKey: string, startedAt: Date) =>
    createTestSession({
      serverId,
      serverUserId,
      ratingKey,
      startedAt,
      durationMs: 30 * MINUTE_MS,
      totalDurationMs: 60 * MINUTE_MS,
      referenceId: null,
    });

  /** The plays the statistics count, by title. */
  async function counted(): Promise<string[]> {
    const { rows } = await db.execute<{ rating_key: string }>(sql`
      SELECT rating_key FROM daily_content_engagement
      WHERE server_user_id = ${serverUserId} AND valid_session_count > 0
      ORDER BY rating_key`);
    return rows.map((row) => row.rating_key);
  }

  async function storeToday(): Promise<void> {
    await db.execute(sql`
      CALL refresh_continuous_aggregate('daily_content_engagement'::regclass,
        ${today.toISOString()}::timestamptz, ${todayAt(24 * 60).toISOString()}::timestamptz)`);
  }

  it('counts a play that starts after the import, and every imported one', async () => {
    await play('a-earlier', earlier);
    await play('b-imported', todayAt(1));
    await refreshImportAggregates('Test', earlier, todayAt(1));

    await play('c-later', todayAt(2));

    expect(await counted()).toEqual(['a-earlier', 'b-imported', 'c-later']);
  });

  it('counts a later play after a refresh without dates too', async () => {
    await play('b-imported', todayAt(1));
    await refreshAggregates();

    await play('c-later', todayAt(2));

    expect(await counted()).toEqual(['b-imported', 'c-later']);
  });

  it('still shows an imported play where an earlier refresh has stored today already', async () => {
    await play('a-stored', todayAt(1));
    await storeToday();
    await play('b-imported', todayAt(2));
    expect(await counted()).toEqual(['a-stored']);

    await refreshImportAggregates('Test', todayAt(2), todayAt(2));

    expect(await counted()).toEqual(['a-stored', 'b-imported']);
  });
});
