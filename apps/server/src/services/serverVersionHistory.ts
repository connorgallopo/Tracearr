import { desc, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { servers, serverVersions } from '../db/schema.js';

export async function recordServerVersion(
  serverId: string,
  version: string,
  at: Date
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Two readers at once would both miss the other's row. NO KEY lets rows that reference the
    // server go on being inserted meanwhile.
    const [server] = await tx
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for('no key update');
    if (!server) return false;

    const [latest] = await tx
      .select({ version: serverVersions.version, firstSeenAt: serverVersions.firstSeenAt })
      .from(serverVersions)
      .where(eq(serverVersions.serverId, serverId))
      .orderBy(desc(serverVersions.firstSeenAt))
      .limit(1);
    // A read that began before the newest one can still carry the version from before an update
    if (latest && (latest.version === version || latest.firstSeenAt > at)) return false;

    await tx.insert(serverVersions).values({ serverId, version, firstSeenAt: at });
    return true;
  });
}
