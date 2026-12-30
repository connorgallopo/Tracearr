import { desc, eq, inArray, sql } from 'drizzle-orm';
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

/** Each server's newest version on record and when it was first seen, for servers that had another before. */
export async function readVersionChanges(
  serverIds: string[]
): Promise<Map<string, { version: string; since: Date }>> {
  if (serverIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([serverVersions.serverId], {
      serverId: serverVersions.serverId,
      version: serverVersions.version,
      since: serverVersions.firstSeenAt,
      recorded: sql<number>`(count(*) over (partition by ${serverVersions.serverId}))::int`,
    })
    .from(serverVersions)
    .where(inArray(serverVersions.serverId, serverIds))
    .orderBy(serverVersions.serverId, desc(serverVersions.firstSeenAt));
  return new Map(
    rows
      .filter(({ recorded }) => recorded > 1)
      .map(({ serverId, version, since }) => [serverId, { version, since }])
  );
}
