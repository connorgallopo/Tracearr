/**
 * User Mapping Module
 *
 * Creates a mapping from external user IDs (Plex user_id, Jellyfin GUID)
 * to Tracearr server user IDs.
 *
 * Used by every history importer.
 */

import type { ServerType } from '@tracearr/shared';
import { UnrecoverableError } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { serverUserExternalAliases, servers, serverUsers, users } from '../../db/schema.js';
import { NotFoundError } from '../../utils/errors.js';
import { isHttpStatus } from '../../utils/http.js';
import { notFolding } from '../../utils/representativeAccount.js';
import { sanitizeText } from '../../utils/sanitizeText.js';
import { plexAccountIdOf } from '../mediaServer/byServerType.js';
import { syncServer } from '../sync.js';
import { getServerUserByExternalId, recomputeIdentityAggregates } from '../userService.js';

/**
 * Syncs the server's users before an import maps plays to them. A user list that could not be
 * read stops the import: at once when the server is gone or refused the key, otherwise for a retry.
 * Returns the ids of every account the server listed, one the sync could not store included.
 */
export async function syncImportUsers(serverId: string): Promise<ReadonlySet<string>> {
  const users = await syncServer(serverId, { syncUsers: true, syncLibraries: false });
  if (users.usersRead) return new Set(users.listedUserIds);
  const message = users.errors.join('; ') || 'The server user list could not be read';
  const permanent =
    users.usersError instanceof NotFoundError || isHttpStatus(users.usersError, 401, 403);
  throw permanent ? new UnrecoverableError(message) : new Error(message);
}

/**
 * Create a mapping from external user IDs to Tracearr server user IDs
 *
 * For Plex servers, this indexes by BOTH externalId (local PMS ID) AND plexAccountId (plex.tv ID).
 * This is necessary because:
 * - Sessions use local PMS ID (owner = "1")
 * - Tautulli uses plex.tv ID (owner = "150112024")
 * - For shared users, both IDs are the same
 *
 * @param serverId - The server ID to get users for
 * @returns Map where key is externalId or plexAccountId (as string) and value is serverUser.id
 */
export async function createUserMapping(serverId: string): Promise<Map<string, string>> {
  const tracearrUsers = await db
    .select()
    .from(serverUsers)
    .where(and(eq(serverUsers.serverId, serverId), notFolding));

  const userMap = new Map<string, string>();
  for (const serverUser of tracearrUsers) {
    // Index by externalId (local PMS ID - used by live sessions)
    if (serverUser.externalId) {
      userMap.set(serverUser.externalId, serverUser.id);
    }
    // Also index by plexAccountId (plex.tv ID - used by Tautulli)
    // For shared users these are the same, but for owner they differ
    if (serverUser.plexAccountId && serverUser.plexAccountId !== serverUser.externalId) {
      userMap.set(serverUser.plexAccountId, serverUser.id);
    }
  }

  // An account folded into another by a merge is gone from server_users, but the server still
  // reports its plays under the old id; a live account claiming the same id wins, as it does live
  const aliases = await db
    .select({
      externalId: serverUserExternalAliases.externalId,
      serverUserId: serverUserExternalAliases.serverUserId,
    })
    .from(serverUserExternalAliases)
    .where(eq(serverUserExternalAliases.serverId, serverId));
  for (const alias of aliases) {
    if (!userMap.has(alias.externalId)) userMap.set(alias.externalId, alias.serverUserId);
  }

  return userMap;
}

/**
 * Look up a Tracearr server user ID from an external ID
 *
 * Handles both string and number external IDs by normalizing to string.
 *
 * @param userMap - The user mapping from createUserMapping
 * @param externalId - The external user ID (Plex number or Jellyfin GUID)
 * @returns The Tracearr server user ID, or null if not found
 */
export function lookupUser(
  userMap: Map<string, string>,
  externalId: string | number
): string | null {
  return userMap.get(String(externalId)) ?? null;
}

/**
 * Accounts for the people a source has plays of but the server no longer has.
 */
export interface DepartedAccounts {
  /** The account idFor would find without adding one */
  knownIdFor(
    externalId: string | number | null | undefined,
    name: string | null | undefined
  ): string | undefined;
  /** Whether idFor finds or adds an account the mapping lacks: the source names it and is this server's own. */
  canAdd(externalId: string | number | null | undefined, name: string | null | undefined): boolean;
  /**
   * The account id for a person the server does not list under this id, added on first use; null
   * when the source gives no usable id or name. Ask only for a play that is about to be imported, so
   * nobody is added without one.
   */
  idFor(
    externalId: string | number | null | undefined,
    name: string | null | undefined,
    playedAt: Date
  ): Promise<string | null>;
  readonly added: number;
  /** Named accounts not added because the source, or the person, may be another than it seems */
  readonly heldBack: number;
  /**
   * Once after the last insert and any join dates: last activity from the imported plays, and the
   * rollups of the people whose dates it or the join dates moved.
   */
  finish(): Promise<void>;
}

interface DepartedAccountsOptions {
  /** From syncImportUsers: nobody the server listed has departed, whether Tracearr knows them or not */
  listedIds: ReadonlySet<string>;
  /** False when the source may record another server, whose people would all look departed */
  sameServer?: boolean;
  /**
   * From accountsByUsername, for a server whose accounts got new ids in a reinstall. An unknown
   * person with one of these usernames is likely that account, so they are never added.
   */
  byUsername?: ReadonlyMap<string, string>;
  /** The owner says the server was reinstalled: such a person is that account */
  matchUsernames?: boolean;
}

/** The new account's id, or null when the server already has one under that id */
async function addDepartedAccount(
  ids: { serverId: string; externalId: string; plexAccountId: string | null },
  username: string,
  playedAt: Date
): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [person] = await tx
      .insert(users)
      .values({ username: username.slice(0, 100), lastActivityAt: playedAt })
      .returning({ id: users.id });
    if (!person) throw new Error('Failed to insert user');
    const [account] = await tx
      .insert(serverUsers)
      .values({
        ...ids,
        userId: person.id,
        username: username.slice(0, 255),
        removedAt: new Date(),
        lastActivityAt: playedAt,
      })
      .onConflictDoNothing({ target: [serverUsers.serverId, serverUsers.externalId] })
      .returning({ id: serverUsers.id });
    if (!account) await tx.delete(users).where(eq(users.id, person.id));
    return account?.id ?? null;
  });
}

/** An id of a media server without the dashes and capitals some sources write it with */
export const accountIdKey = (id: string) => id.replaceAll('-', '').toLowerCase();

/**
 * How the server spells an account id a source may write with dashes or in capitals: the known
 * id it differs from by nothing else, or for an unknown GUID the form Jellyfin and Emby use.
 */
export function accountIdSpelling(knownIds: Iterable<string>): (id: string) => string {
  const known = new Map([...knownIds].map((id) => [accountIdKey(id), id]));
  return (id) => {
    const key = accountIdKey(id);
    return known.get(key) ?? (/^[0-9a-f]{32}$/.test(key) ? key : id);
  };
}

function usernameKey(username: string): string {
  return username.toLowerCase();
}

/**
 * The accounts of a server by username, without regard to case; a username several accounts
 * have is left out. For a source whose ids a reinstall replaced.
 */
export async function accountsByUsername(serverId: string): Promise<Map<string, string>> {
  const accounts = await db
    .select({ id: serverUsers.id, username: serverUsers.username })
    .from(serverUsers)
    .where(and(eq(serverUsers.serverId, serverId), notFolding));
  const byKey = Map.groupBy(accounts, (account) => usernameKey(account.username));
  return new Map(
    [...byKey].flatMap(([key, [account, ...others]]) =>
      account && others.length === 0 ? [[key, account.id] as const] : []
    )
  );
}

function accountName(name: string | null | undefined): string {
  return sanitizeText(name ?? '').trim();
}

/**
 * @param userMap - The mapping from createUserMapping; accounts added here are put in it
 */
export function departedAccounts(
  serverId: string,
  userMap: Map<string, string>,
  { listedIds, sameServer = true, byUsername, matchUsernames = false }: DepartedAccountsOptions
): DepartedAccounts {
  let added = 0;
  const heldBack = new Set<string>();
  let serverType: ServerType | undefined;

  const namesakeOf = (name: string | null | undefined) =>
    byUsername?.get(usernameKey(accountName(name)));

  const canAdd: DepartedAccounts['canAdd'] = (externalId, name) => {
    const id = String(externalId ?? '');
    // Tautulli files plays it can tie to no account under id 0, its Local user
    if (!id || id === '0' || !accountName(name) || listedIds.has(id)) return false;
    if (sameServer && (matchUsernames || !namesakeOf(name))) return true;
    heldBack.add(id);
    return false;
  };

  const knownIdFor: DepartedAccounts['knownIdFor'] = (externalId, name) => {
    const id = String(externalId ?? '');
    const known = userMap.get(id);
    if (known || !matchUsernames || !canAdd(externalId, name)) return known;
    return namesakeOf(name);
  };

  return {
    canAdd,
    knownIdFor,

    async idFor(externalId, name, playedAt) {
      const id = String(externalId ?? '');
      const known = knownIdFor(externalId, name);
      if (known) {
        userMap.set(id, known);
        return known;
      }
      if (!canAdd(externalId, name)) return null;

      if (!serverType) {
        const [server] = await db
          .select({ type: servers.type })
          .from(servers)
          .where(eq(servers.id, serverId))
          .limit(1);
        if (!server) throw new NotFoundError('Server', serverId);
        serverType = server.type;
      }
      const ids = { serverId, externalId: id, plexAccountId: plexAccountIdOf(serverType, id) };
      let accountId = await addDepartedAccount(ids, accountName(name), playedAt);
      if (accountId) added++;
      else accountId = (await getServerUserByExternalId(serverId, id))?.id ?? null;
      if (accountId) userMap.set(id, accountId);
      return accountId;
    },

    get added() {
      return added;
    },

    get heldBack() {
      return heldBack.size;
    },

    // Read back from the plays rather than counted, so a retry covers what an attempt that
    // stopped halfway had inserted
    async finish() {
      const people = await db.execute<{ user_id: string }>(sql`
        WITH moved AS (
          UPDATE server_users su
          SET last_activity_at = newest.stopped_at, updated_at = now()
          FROM (
            SELECT removed.id, play.stopped_at
            FROM server_users removed
            CROSS JOIN LATERAL (
              SELECT s.stopped_at
              FROM sessions s
              WHERE s.server_user_id = removed.id
                AND s.external_session_id IS NOT NULL
                AND s.stopped_at IS NOT NULL
              ORDER BY s.started_at DESC
              LIMIT 1
            ) play
            WHERE removed.server_id = ${serverId} AND removed.removed_at IS NOT NULL
          ) newest
          WHERE su.id = newest.id
            AND (su.last_activity_at IS NULL OR su.last_activity_at < newest.stopped_at)
          RETURNING su.user_id
        )
        SELECT user_id FROM moved
        UNION
        SELECT su.user_id
        FROM server_users su
        JOIN users u ON u.id = su.user_id
        WHERE su.server_id = ${serverId} AND su.removed_at IS NOT NULL
          AND (u.first_joined_at IS NULL OR su.joined_at < u.first_joined_at)
          AND su.joined_at IS NOT NULL
      `);
      await recomputeIdentityAggregates(people.rows.map((row) => row.user_id));
    },
  };
}

export function formatDepartedAccounts(added: number): string | null {
  if (added === 0) return null;
  return `${added} ${added === 1 ? 'account' : 'accounts'} added for people no longer on the server`;
}

/** @param cause - Reads on from "because" */
export function formatHeldBackAccounts(heldBack: number, cause: string): string | null {
  if (heldBack === 0) return null;
  return `${heldBack} ${heldBack === 1 ? 'account was' : 'accounts were'} not added because ${cause}`;
}

/**
 * Tracking for skipped users during import
 */
export interface SkippedUser {
  externalId: string;
  username: string | null;
  count: number;
}

/**
 * Create a tracker for users that couldn't be mapped during import
 */
export function createSkippedUserTracker() {
  const skippedUsers = new Map<string, { username: string | null; count: number }>();

  return {
    /**
     * Track a skipped user
     */
    track(externalId: string | number, username: string | null): void {
      const key = String(externalId);
      const existing = skippedUsers.get(key);
      if (existing) {
        existing.count++;
      } else {
        skippedUsers.set(key, { username, count: 1 });
      }
    },

    /**
     * Get count of unique skipped users
     */
    get size(): number {
      return skippedUsers.size;
    },

    /**
     * Get all skipped users
     */
    getAll(): SkippedUser[] {
      return [...skippedUsers.entries()].map(([externalId, data]) => ({
        externalId,
        username: data.username,
        count: data.count,
      }));
    },

    /**
     * Get top N skipped users by count
     */
    getTop(n: number): SkippedUser[] {
      return this.getAll()
        .sort((a, b) => b.count - a.count)
        .slice(0, n);
    },

    /**
     * Format a warning message about skipped users
     */
    formatWarning(): string | null {
      if (skippedUsers.size === 0) return null;

      const top5 = this.getTop(5)
        .map((u) => `${u.username ?? 'Unknown'} (${u.count} records)`)
        .join(', ');

      const moreUsers = skippedUsers.size > 5 ? ` and ${skippedUsers.size - 5} more` : '';

      return `${skippedUsers.size} users not found in Tracearr: ${top5}${moreUsers}.`;
    },
  };
}
