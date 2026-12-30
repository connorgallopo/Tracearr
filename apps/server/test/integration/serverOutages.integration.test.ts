/**
 * Outages, versions and runs against the real database: the unique open row, the lock behind a
 * version change and what goes with a deleted server.
 *
 * Run with: pnpm --filter @tracearr/server test:integration serverOutages
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ServerOutageReason } from '@tracearr/shared';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { monitorRuns, serverOutages, servers, serverVersions } from '../../src/db/schema.js';
import {
  markServerDown,
  markServerUp,
  noteCheck,
  readOpenOutages,
  startOutageRecorder,
  stopOutageRecorder,
  type AnnounceHealth,
} from '../../src/services/serverOutages.js';
import { recordServerVersion } from '../../src/services/serverVersionHistory.js';

const at = (time: string) => new Date(`2026-12-30T${time}Z`);

describe('server outages on the real database', () => {
  let serverId: string;
  let healthy: boolean | null = null;
  let announced: string[] = [];
  const cache = {
    setServerHealth: async (_id: string, value: boolean) => {
      const previous = healthy;
      healthy = value;
      return previous;
    },
  };
  let reachable = true;
  const announce: AnnounceHealth = async (type) => reachable && announced.push(type) > 0;
  const failed = (time: string, reason: ServerOutageReason = 'unreachable') => {
    noteCheck(serverId, false, at(time));
    return markServerDown(cache, serverId, reason, at(time), () => true, announce);
  };
  const worked = (time: string) => {
    noteCheck(serverId, true, at(time));
    return markServerUp(cache, serverId, at(time), announce);
  };
  const outages = () =>
    db
      .select()
      .from(serverOutages)
      .where(eq(serverOutages.serverId, serverId))
      .orderBy(serverOutages.startedAt);

  beforeEach(async () => {
    serverId = (await createTestServer({ type: 'plex' })).id;
    healthy = null;
    announced = [];
    reachable = true;
    await db.delete(monitorRuns);
    await startOutageRecorder();
  });

  afterEach(async () => {
    await stopOutageRecorder();
  });

  it('keeps one open row, and the one announcement, when two callers report at once', async () => {
    const changed = await Promise.all([failed('08:00:00'), failed('08:00:00')]);

    expect(changed).toEqual([true, false]);
    expect(announced).toEqual(['server.down']);
    expect(await outages()).toHaveLength(1);
  });

  it('takes over the open row of another instance without announcing it again', async () => {
    const [other] = await db
      .insert(serverOutages)
      .values({
        serverId,
        startedAt: at('07:00:00'),
        markedDownAt: at('07:00:30'),
        reason: 'unauthorized',
      })
      .returning();
    await failed('08:00:00');
    await worked('08:05:00');

    expect(await outages()).toEqual([{ ...other, endedAt: at('08:05:00') }]);
    expect(announced).toEqual(['server.up']);
  });

  it('closes, opens again, and finds an open row after a restart', async () => {
    await failed('08:00:30');
    await worked('08:11:00');
    expect(await readOpenOutages([serverId])).toEqual(new Map());

    await failed('09:00:00');
    await stopOutageRecorder();
    await startOutageRecorder();
    expect((await readOpenOutages([serverId])).get(serverId)).toMatchObject({
      reason: 'unreachable',
      playing: 0,
    });
    await worked('10:00:00');

    expect((await outages()).map(({ endedAt, endSeen }) => [endedAt, endSeen])).toEqual([
      [at('08:11:00'), true],
      [at('10:00:00'), false],
    ]);
    expect(announced).toEqual(['server.down', 'server.up', 'server.down', 'server.up']);
  });

  it('ends the row and opens the next when the reason changes', async () => {
    await failed('08:00:00');
    for (const time of ['09:00:00', '09:00:10', '09:00:20']) await failed(time, 'unauthorized');

    expect((await readOpenOutages([serverId])).get(serverId)).toMatchObject({
      reason: 'unauthorized',
      startedAt: at('09:00:00'),
    });
    await worked('10:00:00');
    expect((await outages()).map(({ reason, endedAt }) => [reason, endedAt])).toEqual([
      ['unreachable', at('09:00:00')],
      ['unauthorized', at('10:00:00')],
    ]);
  });

  it('sends what it owes after a stop, unless another instance led in between', async () => {
    const owedThenRestart = async (between: () => Promise<unknown>) => {
      reachable = false;
      await failed('08:00:00');
      await stopOutageRecorder();
      await between();
      reachable = true;
      await startOutageRecorder();
      await worked('08:05:00');
    };

    await owedThenRestart(async () => undefined);
    expect(announced).toEqual(['server.down', 'server.up']);

    announced = [];
    const later = new Date(Date.now() + 60_000);
    await owedThenRestart(() =>
      db.insert(monitorRuns).values({ startedAt: later, lastAliveAt: later })
    );
    expect(announced).toEqual(['server.up']);
  });

  it('writes one run for each start and moves its last sign of life', async () => {
    await stopOutageRecorder();
    const runs = await db.select().from(monitorRuns);

    expect(runs).toHaveLength(1);
    expect(runs[0]!.lastAliveAt.getTime()).toBeGreaterThan(runs[0]!.startedAt.getTime());
  });

  it('adds one version row for two readers at once, and none for the same version again', async () => {
    await recordServerVersion(serverId, '1.43.5', at('07:00:00'));

    const added = await Promise.all([
      recordServerVersion(serverId, '1.43.6', at('08:00:00')),
      recordServerVersion(serverId, '1.43.6', at('08:00:00')),
    ]);
    expect(added.filter(Boolean)).toHaveLength(1);
    expect(await recordServerVersion(serverId, '1.43.6', at('14:00:00'))).toBe(false);

    const rows = await db
      .select({ version: serverVersions.version, firstSeenAt: serverVersions.firstSeenAt })
      .from(serverVersions)
      .where(eq(serverVersions.serverId, serverId))
      .orderBy(serverVersions.firstSeenAt);
    expect(rows).toEqual([
      { version: '1.43.5', firstSeenAt: at('07:00:00') },
      { version: '1.43.6', firstSeenAt: at('08:00:00') },
    ]);
  });

  it('goes with its server, versions included', async () => {
    await failed('08:00:00');
    await recordServerVersion(serverId, '1.43.6', at('08:00:00'));

    await db.delete(servers).where(eq(servers.id, serverId));

    expect(await outages()).toEqual([]);
    expect(
      await db.select().from(serverVersions).where(eq(serverVersions.serverId, serverId))
    ).toEqual([]);
    await worked('08:05:00');
    expect(announced).toEqual(['server.down']);
  });
});
