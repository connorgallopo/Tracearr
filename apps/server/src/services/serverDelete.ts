import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { db } from '../db/client.js';
import { servers, sessions } from '../db/schema.js';
import { uncapDecompressionForTx } from '../db/timescale.js';
import { dropHeldImport } from '../jobs/importQueue.js';
import { publishServersChanged } from '../jobs/poller/database.js';
import { createLogger } from '../utils/logger.js';
import { clearHistoryCursor } from './import/siloHistory.js';
import { sseManager } from './sseManager.js';

const log = createLogger('servers');

/**
 * The plays go first and by server, which drops packed ones unread. Left to the cascade, each
 * account's plays can come first, and finding those unpacks the history of everybody.
 */
async function deleteServerRow(serverId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await uncapDecompressionForTx(tx);
    await tx.delete(sessions).where(eq(sessions.serverId, serverId));
    await tx.delete(servers).where(eq(servers.id, serverId));
  });
}

/** The cascade removes everything the server held; the poller and its live connection let go of it. */
export async function deleteServer(serverId: string, redis: Redis): Promise<void> {
  await deleteServerRow(serverId);
  await publishServersChanged();
  await dropHeldImport(serverId).catch((error: unknown) => {
    log.error('Dropping the held history import failed after server delete', {
      err: error,
      serverId,
    });
  });
  await clearHistoryCursor(redis, serverId).catch((error: unknown) => {
    log.error('Clearing the history import cursor failed after server delete', {
      err: error,
      serverId,
    });
  });
  sseManager.refresh().catch((error: unknown) => {
    log.error('SSE refresh failed after server delete', { err: error, serverId });
  });
}
