/**
 * Rows the played-for clock reads, for the playRunReads and playWakes suites: a viewer with an
 * account on a server, the termination log that marks a stream Tracearr stopped, and a firing
 * recorded at the moment it happened.
 */

import { eq } from 'drizzle-orm';
import {
  createTestRun,
  createTestServer,
  createTestServerUser,
  createTestUser,
} from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { automationRuns, terminationLogs } from '../../src/db/schema.js';
import type { RunOutcome } from '@tracearr/shared';

export interface Viewer {
  serverId: string;
  serverUserId: string;
}

export async function viewer(): Promise<Viewer> {
  const server = await createTestServer();
  const user = await createTestUser();
  const serverUser = await createTestServerUser({ serverId: server.id, userId: user.id });
  return { serverId: server.id, serverUserId: serverUser.id };
}

export async function logTermination(
  who: Viewer,
  stream: { id: string; startedAt: Date },
  success = true
): Promise<void> {
  await db.insert(terminationLogs).values({
    ...who,
    sessionId: stream.id,
    sessionStartedAt: stream.startedAt,
    trigger: 'rule',
    success,
  });
}

export async function recordFiring(args: {
  automationId: string;
  sessionId: string;
  serverUserId: string;
  triggerId: string;
  at: Date;
  outcome?: RunOutcome;
}): Promise<void> {
  const run = await createTestRun({
    automationId: args.automationId,
    sessionId: args.sessionId,
    serverUserId: args.serverUserId,
    kind: 'notification',
    outcome: args.outcome ?? 'completed',
    data: { triggerId: args.triggerId },
  });
  await db.update(automationRuns).set({ createdAt: args.at }).where(eq(automationRuns.id, run.id));
}
