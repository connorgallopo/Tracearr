/**
 * What each media server runs and what its vendor ships, every six hours on the leader.
 * Both versions land on the server row; a newer release nudges once per version. With update
 * checks turned off only the servers themselves are asked, for the version they run.
 */

import { and, eq } from 'drizzle-orm';
import { assertNever, type ServerType } from '@tracearr/shared';
import { db } from '../db/client.js';
import { servers } from '../db/schema.js';
import { dispatchServerUpdate } from '../services/automations/events/producers.js';
import { createMediaServerClient, TofaClient } from '../services/mediaServer/index.js';
import { liveServerCondition, liveServers } from '../services/liveServers.js';
import { recordServerVersion } from '../services/serverVersionHistory.js';
import { getSettings } from '../services/settings.js';
import { createLogger } from '../utils/logger.js';
import { startPeriodic, type PeriodicTimers } from '../utils/periodic.js';
import {
  SERVER_RELEASE_PAGES,
  isNewerServerVersion,
  latestVersionFor,
  normalizeServerVersion,
  type FeedServerType,
} from '../utils/serverVersions.js';

const logger = createLogger('ServerUpdate');

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 15_000;
const VERSION_READ_GAP_MS = 60_000;

export interface CheckedServer {
  id: string;
  name: string;
  type: ServerType;
  url: string;
  token: string;
}

let timers: PeriodicTimers | null = null;
// serverId -> latest version already nudged for; re-arms when a newer release lands
const nudgedVersions = new Map<string, string>();
// serverId -> when refreshServerVersion last asked it
const versionReads = new Map<string, number>();

export function _resetServerUpdateStateForTests(): void {
  nudgedVersions.clear();
  versionReads.clear();
}

/**
 * Both columns hold normalized versions, so everything downstream compares them as
 * strings. An unreachable or unparseable server keeps whatever the row already holds.
 */
export async function installedVersionOf(server: CheckedServer): Promise<string | null> {
  let reported: string | null;
  try {
    const client = createMediaServerClient({
      type: server.type,
      url: server.url,
      token: server.token,
      id: server.id,
    });
    reported = await client.getSoftwareVersion();
  } catch (error) {
    logger.warn(`${server.name}: could not read its version`, { error });
    return null;
  }
  if (!reported) return null;
  const normalized = normalizeServerVersion(server.type, reported);
  if (!normalized) logger.debug(`${server.name}: unreadable version ${reported}`);
  return normalized;
}

async function tofaUpdateVersion(server: CheckedServer): Promise<string | null> {
  try {
    const client = new TofaClient({ url: server.url, token: server.token, id: server.id });
    const found = await client.getUpdateVersion();
    return found ? normalizeServerVersion(server.type, found) : null;
  } catch (error) {
    logger.warn(`${server.name}: could not read its update state`, { error });
    return null;
  }
}

/**
 * A vendor feed is read once per type however many servers share it; tofa asks each server.
 * Silo reports a build hash and publishes no feed Tracearr reads, so it has no latest version.
 */
function latestVersionOf(
  server: CheckedServer,
  feeds: Map<FeedServerType, Promise<string | null>>
): Promise<string | null> {
  switch (server.type) {
    case 'plex':
    case 'jellyfin':
    case 'emby':
      return feeds.getOrInsertComputed(server.type, latestVersionFor);
    case 'tofa':
      return tofaUpdateVersion(server);
    case 'silo':
      return Promise.resolve(null);
    default:
      return assertNever(server.type);
  }
}

/** One server's write failing leaves the rest of the sweep to run. */
async function storeVersions(
  server: CheckedServer,
  installed: string | null,
  latest: string | null,
  readAt: Date
): Promise<void> {
  if (!installed && !latest) return;
  try {
    await db
      .update(servers)
      .set({
        ...(installed && { version: installed }),
        ...(latest && { latestVersion: latest }),
        updatedAt: new Date(),
      })
      .where(eq(servers.id, server.id));
    if (installed) await recordServerVersion(server.id, installed, readAt);
  } catch (error) {
    logger.warn(`${server.name}: could not store its version`, { error });
  }
}

/**
 * Reads the version of a server that was added or came back, without the caller waiting for it. A
 * connection that keeps dropping asks at most once a minute.
 */
export function refreshServerVersion(serverId: string): void {
  const now = Date.now();
  if (now - (versionReads.get(serverId) ?? 0) < VERSION_READ_GAP_MS) return;
  versionReads.set(serverId, now);
  void readServerVersion(serverId).catch((error: unknown) => {
    logger.warn('Could not refresh a server version', { serverId, error });
  });
}

async function readServerVersion(serverId: string): Promise<void> {
  const [server] = await db
    .select()
    .from(servers)
    .where(and(eq(servers.id, serverId), liveServerCondition));
  const readAt = new Date();
  if (server) await storeVersions(server, await installedVersionOf(server), null, readAt);
}

async function checkServer(server: CheckedServer, latest: string | null): Promise<void> {
  const readAt = new Date();
  const installed = await installedVersionOf(server);
  await storeVersions(server, installed, latest, readAt);

  if (!installed || !latest) return;
  if (!isNewerServerVersion(server.type, latest, installed)) {
    nudgedVersions.delete(server.id);
    return;
  }
  if (nudgedVersions.get(server.id) === latest) return;

  nudgedVersions.set(server.id, latest);
  await dispatchServerUpdate({
    server: { id: server.id, name: server.name, type: server.type },
    installedVersion: installed,
    latestVersion: latest,
    releaseUrl: SERVER_RELEASE_PAGES[server.type],
  });
  logger.info(`${server.name}: ${installed} -> ${latest} available`);
}

export async function runServerUpdateCheck(): Promise<void> {
  try {
    const { serverUpdateCheckEnabled } = await getSettings(['serverUpdateCheckEnabled']);
    const rows = await liveServers();

    const feeds = new Map<FeedServerType, Promise<string | null>>();
    for (const server of rows) {
      const latest = serverUpdateCheckEnabled ? await latestVersionOf(server, feeds) : null;
      await checkServer(server, latest);
    }
  } catch (error) {
    logger.error('Check failed', { error });
  }
}

export function startServerUpdateChecker(): void {
  if (timers) return;
  timers = startPeriodic(INITIAL_DELAY_MS, CHECK_INTERVAL_MS, runServerUpdateCheck);
  logger.info('Checker started (every 6h)');
}

export function stopServerUpdateChecker(): void {
  timers?.stop();
  timers = null;
}
