/**
 * What an uploaded Jellystat backup holds for a server, told before anything is imported: wrong
 * file, wrong server and missing people show here. People are matched with the functions the
 * import uses.
 */

import { jellystatPlaybackActivitySchema, type JellystatBackupSummary } from '@tracearr/shared';
import type { servers } from '../../db/schema.js';
import { createLogger } from '../../utils/logger.js';
import { ensureServerIdentifier } from '../serverIdentity.js';
import {
  activitySpan,
  createNewestNames,
  isAfterCutoff,
  isPluginOrigin,
  storedRuntimeMs,
} from './jellystatActivity.js';
import { isSqliteFile, readJellystatV1Activities } from './jellystatFile.js';
import { readJellystatV2Activities, scanJellystatV2, type JellystatV2Scan } from './jellystatV2.js';
import { exceedsRuntime } from './runtimeBound.js';
import {
  accountIdSpelling,
  accountsByUsername,
  createUserMapping,
  departedAccounts,
  syncImportUsers,
} from './userMapping.js';

const log = createLogger('jellystat');

type Server = typeof servers.$inferSelect;

interface JellystatSource {
  servers: JellystatBackupSummary['servers'];
  /** The server of the file to import, null while the owner has to choose */
  sourceServerId: string | null;
  /**
   * It has another id than the picked server: choosing it says it is the same one before a move.
   * Null when the picked server's own id cannot be read; then the people in the file tell.
   */
  fromAnotherServer: boolean | null;
  leftOut: JellystatV2Scan['leftOut'];
}

/**
 * Which server of a version 2 file is meant: the one asked for, else the one with the picked
 * server's own id. Null for a version 1 file, which holds one server.
 */
export async function chooseJellystatSource(
  path: string,
  server: Server,
  requestedId: string | undefined
): Promise<JellystatSource | null> {
  if (!(await isSqliteFile(path))) return null;
  const pickedId = await ensureServerIdentifier(server);
  const { servers: found, leftOut } = await scanJellystatV2(path);
  const chosen = found.find(({ id }) => id === (requestedId ?? pickedId));
  return {
    servers: found.map(({ id, name, plays }) => ({
      id,
      name,
      plays,
      samePicked: id === pickedId,
    })),
    sourceServerId: chosen?.id ?? null,
    fromAnotherServer: chosen !== undefined && (pickedId === null ? null : chosen.id !== pickedId),
    leftOut,
  };
}

const USER_SYNC_AGE_MS = 5 * 60 * 1000;

// A choice on the page looks at the file again, which needs no new list of the users
const syncedUsers = new Map<string, { at: number; listedIds: ReadonlySet<string> }>();

/** The server's users as the import will have them, or as Tracearr has them when it is down */
async function readListedUsers(serverId: string): Promise<ReadonlySet<string>> {
  const synced = syncedUsers.get(serverId);
  if (synced && Date.now() - synced.at < USER_SYNC_AGE_MS) return synced.listedIds;
  try {
    const listedIds = await syncImportUsers(serverId);
    syncedUsers.set(serverId, { at: Date.now(), listedIds });
    return listedIds;
  } catch (error) {
    log.warn('Could not read the server users before looking at a backup', {
      err: error,
      serverId,
    });
    return new Set();
  }
}

export async function inspectJellystatBackup(
  path: string,
  server: Server,
  choices: { sourceServerId?: string; movedServer: boolean }
): Promise<JellystatBackupSummary> {
  const source = await chooseJellystatSource(path, server, choices.sourceServerId);
  const summary: JellystatBackupSummary = {
    kind: source ? 'jellystat2' : 'jellystat1',
    plays: 0,
    sourceServerId: source?.sourceServerId ?? null,
    firstPlayAt: null,
    lastPlayAt: null,
    servers: source?.servers ?? [],
    departedPeople: 0,
    departedPlays: 0,
    pluginPlays: 0,
    playsAfterServerAdded: 0,
    fromAnotherServer: source?.fromAnotherServer ?? false,
    sameNamePeople: 0,
  };
  if (source && source.sourceServerId === null) return summary;

  const listedIds = await readListedUsers(server.id);
  const userMap = await createUserMapping(server.id);
  const spelling = accountIdSpelling([...listedIds, ...userMap.keys()]);

  const names = createNewestNames();
  // Of people the server does not have, the plays the import would take
  const unknownPlays = new Map<string, number>();
  let hasKnownPeople = false;
  let first = Infinity;
  let last = -Infinity;

  const rows = source?.sourceServerId
    ? readJellystatV2Activities(path, source.sourceServerId, source)
    : readJellystatV1Activities(path);
  for await (const row of rows) {
    const parsed = jellystatPlaybackActivitySchema.safeParse(row);
    if (!parsed.success) continue;
    const activity = parsed.data;
    activity.UserId = spelling(activity.UserId);
    names.add(activity);

    const { startedAt, durationMs } = activitySpan(activity);
    summary.plays++;
    first = Math.min(first, startedAt.getTime());
    last = Math.max(last, startedAt.getTime());
    if (isPluginOrigin(activity)) summary.pluginPlays++;
    const isKnown = userMap.has(activity.UserId) || listedIds.has(activity.UserId);
    hasKnownPeople ||= isKnown;
    if (isAfterCutoff(activity, startedAt, server.createdAt)) summary.playsAfterServerAdded++;
    else if (!isKnown && !exceedsRuntime(durationMs, storedRuntimeMs(activity))) {
      unknownPlays.set(activity.UserId, (unknownPlays.get(activity.UserId) ?? 0) + 1);
    }
  }
  if (summary.plays === 0) return summary;

  summary.firstPlayAt = new Date(first).toISOString();
  summary.lastPlayAt = new Date(last).toISOString();
  summary.fromAnotherServer = source?.fromAnotherServer ?? !hasKnownPeople;

  // Without matchUsernames a person with the username of one account is held back instead of
  // matched, which tells them apart from the people the import adds
  const departed = departedAccounts(server.id, userMap, {
    listedIds,
    byUsername: await accountsByUsername(server.id),
  });
  const sameServer = source !== null || choices.movedServer || hasKnownPeople;
  for (const [userId, plays] of unknownPlays) {
    if (!departed.canAdd(userId, names.get(userId)) || !sameServer) continue;
    summary.departedPeople++;
    summary.departedPlays += plays;
  }
  summary.sameNamePeople = departed.heldBack;
  return summary;
}
