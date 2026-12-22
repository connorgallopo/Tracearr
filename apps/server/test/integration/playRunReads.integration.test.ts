/**
 * The two reads behind the played-for clock: a viewer's recent Tracearr-captured streams on one
 * device, and the latest completed firing of each rule and node on a run's streams.
 *
 * Run with: pnpm --filter @tracearr/server test:integration playRunReads
 */

import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createTestAutomation,
  createTestRun,
  createTestServer,
  createTestServerUser,
  createTestSession,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { automationRuns, sessions, terminationLogs } from '../../src/db/schema.js';
import { firingKey } from '../../src/services/automations/wakes/playClock.js';
import {
  loadLastFirings,
  loadRunStreams,
} from '../../src/services/automations/wakes/playRunReads.js';
import type { MediaType, RunOutcome } from '@tracearr/shared';

const MIN = 60_000;
const HOUR = 60 * MIN;

async function viewer() {
  const server = await createTestServer();
  const user = await createTestUser();
  const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
  return { serverId: server.id, serverUserId: serverUser.id };
}

async function setMediaType(id: string, mediaType: MediaType) {
  await db.update(sessions).set({ mediaType }).where(eq(sessions.id, id));
}

describe('loadRunStreams', () => {
  it("reads the viewer's Tracearr-captured streams on the device newest first, without music or photos", async () => {
    const base = { ...(await viewer()), deviceId: 'tv' };
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo);

    const movie = await createTestSession({
      ...base,
      mediaType: 'movie',
      startedAt: at(3 * HOUR),
      stoppedAt: at(2 * HOUR),
      durationMs: 50 * MIN,
      pausedDurationMs: 2 * MIN,
    });
    const trailer = await createTestSession({
      ...base,
      startedAt: at(35 * MIN),
      stoppedAt: at(33 * MIN),
      durationMs: 2 * MIN,
    });
    await setMediaType(trailer.id, 'trailer');
    const episode = await createTestSession({
      ...base,
      mediaType: 'episode',
      startedAt: at(30 * MIN),
      lastPausedAt: at(MIN),
      pausedDurationMs: 4 * MIN,
    });

    await createTestSession({ ...base, mediaType: 'track', startedAt: at(20 * MIN) });
    const photo = await createTestSession({ ...base, startedAt: at(10 * MIN) });
    await setMediaType(photo.id, 'photo');
    await createTestSession({ ...base, externalSessionId: 'imported-1', startedAt: at(40 * MIN) });
    await createTestSession({ ...base, deviceId: 'phone', startedAt: at(15 * MIN) });
    await createTestSession({ ...base, startedAt: at(49 * HOUR), stoppedAt: at(48 * HOUR + MIN) });

    const streams = await loadRunStreams(base, new Date(now));

    expect(streams.map((s) => s.id)).toEqual([episode.id, trailer.id, movie.id]);
    expect(streams[0]).toEqual({
      id: episode.id,
      mediaType: 'episode',
      startedAt: now - 30 * MIN,
      stoppedAt: null,
      durationMs: null,
      pausedDurationMs: 4 * MIN,
      lastPausedAt: now - MIN,
      stoppedByTracearr: false,
    });
    expect(streams[1]?.mediaType).toBe('trailer');
    expect(streams[2]).toEqual({
      id: movie.id,
      mediaType: 'movie',
      startedAt: now - 3 * HOUR,
      stoppedAt: now - 2 * HOUR,
      durationMs: 50 * MIN,
      pausedDurationMs: 2 * MIN,
      lastPausedAt: null,
      stoppedByTracearr: false,
    });
  });

  it('marks a stream stopped by Tracearr only from a successful termination log', async () => {
    const base = { ...(await viewer()), deviceId: 'tv' };
    const now = Date.now();
    const stopped = async (minutesAgo: number) =>
      createTestSession({
        ...base,
        startedAt: new Date(now - minutesAgo * MIN),
        stoppedAt: new Date(now - (minutesAgo - 5) * MIN),
      });
    const terminated = await stopped(30);
    const forceStopped = await stopped(20);
    const failedStop = await stopped(10);
    await db.update(sessions).set({ forceStopped: true }).where(eq(sessions.id, forceStopped.id));
    await db.insert(terminationLogs).values(
      [
        { session: terminated, success: true },
        { session: failedStop, success: false },
      ].map(({ session, success }) => ({
        ...base,
        sessionId: session.id,
        sessionStartedAt: session.startedAt,
        trigger: 'rule' as const,
        success,
      }))
    );

    const streams = await loadRunStreams(base, new Date(now));

    expect(streams.map((s) => [s.id, s.stoppedByTracearr])).toEqual([
      [failedStop.id, false],
      [forceStopped.id, false],
      [terminated.id, true],
    ]);
  });
});

describe('loadLastFirings', () => {
  it('returns the latest completed firing per rule and node on the streams asked for', async () => {
    const base = await viewer();
    const now = Date.now();
    const streamStarted = (minutesAgo: number) =>
      createTestSession({ ...base, startedAt: new Date(now - minutesAgo * MIN) });
    const first = await streamStarted(60);
    const second = await streamStarted(30);
    const elsewhere = await streamStarted(10);
    const ruleA = await createTestAutomation({ kind: 'notification' });
    const ruleB = await createTestAutomation({ kind: 'notification' });
    const notAsked = await createTestAutomation({ kind: 'notification' });

    async function fired(
      automationId: string,
      sessionId: string,
      triggerId: string,
      minutesAgo: number,
      outcome: RunOutcome = 'completed'
    ) {
      const run = await createTestRun({
        automationId,
        sessionId,
        serverUserId: base.serverUserId,
        kind: 'notification',
        outcome,
        data: { triggerId },
      });
      await db
        .update(automationRuns)
        .set({ createdAt: new Date(now - minutesAgo * MIN) })
        .where(eq(automationRuns.id, run.id));
    }

    await fired(ruleA.id, first.id, 'n1', 50);
    await fired(ruleA.id, second.id, 'n1', 20);
    await fired(ruleA.id, first.id, 'n2', 40);
    await fired(ruleB.id, second.id, 'n1', 5, 'stopped_by_condition');
    await fired(ruleA.id, elsewhere.id, 'n1', 2);
    await fired(notAsked.id, first.id, 'n1', 1);

    const firings = await loadLastFirings([first.id, second.id], [ruleA.id, ruleB.id]);

    expect(firings).toEqual(
      new Map([
        [firingKey(ruleA.id, 'n1'), now - 20 * MIN],
        [firingKey(ruleA.id, 'n2'), now - 40 * MIN],
      ])
    );
  });

  it('returns an empty map for an empty id list without reading', async () => {
    const select = vi.spyOn(db, 'select');

    expect(await loadLastFirings([], ['00000000-0000-0000-0000-000000000001'])).toEqual(new Map());
    expect(await loadLastFirings(['00000000-0000-0000-0000-000000000001'], [])).toEqual(new Map());
    expect(select).not.toHaveBeenCalled();
  });
});
