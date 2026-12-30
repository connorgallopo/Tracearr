/**
 * One fake per media server type, answering every IMediaServerClient method the way that
 * server's real client does. Defaults come from recorded responses (mediaServerResponses/),
 * sanitized and run through the real parsers; pass a vi.fn override for what a test controls.
 */

import { vi } from 'vitest';
import { assertNever, type JellyfinEmbyServerType } from '@tracearr/shared';
import * as plexParser from '../services/mediaServer/plex/parser.js';
import { parseSessionsResponse as parseJellyfinSessions } from '../services/mediaServer/jellyfin/parser.js';
import { parseSessionsResponse as parseEmbySessions } from '../services/mediaServer/emby/parser.js';
import * as tofaParser from '../services/mediaServer/tofa/parser.js';
import { mapTofaRequest } from '../services/mediaServer/tofa/requests.js';
import type { TofaLibraryFiles, TofaMediaPage } from '../services/mediaServer/tofa/types.js';
import { SiloClient } from '../services/mediaServer/silo/client.js';
import * as siloParser from '../services/mediaServer/silo/parser.js';
import { mapSiloRequest } from '../services/mediaServer/silo/requests.js';
import type { SiloCatalogItem, SiloPage, SiloProfile } from '../services/mediaServer/silo/types.js';
import {
  parseLibrariesResponse,
  parseLibraryItemsResponse,
  parseUsersResponse,
} from '../services/mediaServer/shared/jellyfinEmbyParser.js';
import {
  NOT_NEEDED,
  cursorDate,
  type IMediaServerClient,
  type LibraryLevel,
  type MediaLibraryItem,
  type MediaSession,
  type NotNeeded,
  type ServerRequests,
  type SyncCursor,
} from '../services/mediaServer/types.js';
import { normalizeClient } from '../utils/platformNormalizer.js';
import plex from './mediaServerResponses/plex.json' with { type: 'json' };
import jellyfin from './mediaServerResponses/jellyfin.json' with { type: 'json' };
import emby from './mediaServerResponses/emby.json' with { type: 'json' };
import tofa from './mediaServerResponses/tofa.json' with { type: 'json' };
import silo from './mediaServerResponses/silo.json' with { type: 'json' };

type Overrides = Partial<Omit<IMediaServerClient, 'serverType'>>;
type ItemsSince = Awaited<ReturnType<IMediaServerClient['getLibraryItemsSince']>>;
type Paging = { offset?: number; limit?: number };
type PlexListing = { MediaContainer: { totalSize: number; Metadata: unknown[] } };
type JellyfinEmbyListing = { Items: unknown[]; TotalRecordCount: number };

const plexListings: Record<string, Record<string, PlexListing>> = {
  items: plex.items,
  leaves: plex.leaves,
  seasons: plex.seasons,
  albums: plex.albums,
};

function plexLevel(libraryId: string, level: LibraryLevel): PlexListing | undefined {
  switch (level) {
    case 'items':
      return plexListings.items?.[libraryId];
    case 'containers':
      return plexListings.seasons?.[libraryId] ?? plexListings.albums?.[libraryId];
    case 'leaves':
      return plexListings.leaves?.[libraryId];
    default:
      return assertNever(level);
  }
}

function plexPage(listing: PlexListing | undefined, paging?: Paging) {
  if (!listing) return { items: [], totalCount: 0 };
  const offset = paging?.offset ?? 0;
  const metadata = listing.MediaContainer.Metadata.slice(offset, offset + (paging?.limit ?? 100));
  return {
    items: plexParser.parseLibraryItemsResponse({
      MediaContainer: { ...listing.MediaContainer, Metadata: metadata },
    }),
    totalCount: listing.MediaContainer.totalSize,
  };
}

// Plex answers these newest first, by updatedAt
function plexSince(listing: PlexListing | undefined, since: SyncCursor) {
  const updatedUnix = (item: MediaLibraryItem) =>
    item.updatedAt ? Math.floor(item.updatedAt.getTime() / 1000) : 0;
  const sinceUnix = Math.floor(cursorDate(since).getTime() / 1000);
  const items = plexPage(listing, { limit: Infinity })
    .items.filter((item) => updatedUnix(item) >= sinceUnix)
    .sort((a, b) => updatedUnix(b) - updatedUnix(a));
  return { items, totalCount: items.length };
}

function plexSessions(sessionKey?: string): MediaSession[] {
  const data = sessionKey ? plexParser.keepSession(plex.sessions, sessionKey) : plex.sessions;
  const original = new Map<string, plexParser.PlexOriginalMedia>();
  const recordedKey = plex.sessionMetadata.MediaContainer.Metadata[0]?.ratingKey;
  for (const played of plexParser.getTranscodingSessionRatingKeys(data)) {
    const parsed =
      played.ratingKey === recordedKey
        ? plexParser.parseMediaMetadataResponse(
            plex.sessionMetadata,
            played.sessionMediaId,
            played.audioStreamId
          )
        : null;
    if (parsed) original.set(plexParser.originalMediaKey(played), parsed);
  }
  return plexParser.parseSessionsResponse(data, original);
}

export function fakePlexClient(overrides: Overrides = {}): IMediaServerClient {
  const keysIn = (libraryId: string) =>
    new Set(
      Object.values(plexListings).flatMap((listings) =>
        plexPage(listings[libraryId], { limit: Infinity }).items.map((item) => item.ratingKey)
      )
    );
  return {
    serverType: 'plex',
    getSessions: vi.fn(async (sessionKey?: string) => plexSessions(sessionKey)),
    getUsers: vi.fn(async () => plexParser.parseUsersResponse(plex.accounts)),
    getAccountProfiles: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraries: vi.fn(async () => plexParser.parseLibrariesResponse(plex.sections)),
    testConnection: vi.fn(async () => true),
    getServerIdentity: vi.fn(async () => plex.identity.MediaContainer.machineIdentifier),
    getSoftwareVersion: vi.fn(async () => plex.identity.MediaContainer.version),
    describeDownloadSource: vi.fn(async (request) => ({
      version: null,
      delivered: null,
      device: { deviceId: request.deviceId, playerName: null, product: null, platform: null },
      ipAddress: null,
    })),
    terminateSession: vi.fn(async () => true),
    getLibraryItems: vi.fn(async (libraryId: string, paging?: Paging) =>
      plexPage(plexListings.items?.[libraryId], paging)
    ),
    findExistingRatingKeys: vi.fn(async (ratingKeys: string[], library) => {
      const known = keysIn(library.id);
      return new Set(ratingKeys.filter((key) => known.has(key)));
    }),
    getLibraryLeaves: vi.fn(async (libraryId: string, paging?: Paging) =>
      plexPage(plexListings.leaves?.[libraryId], paging)
    ),
    getLibraryItemsSince: vi.fn(
      async (libraryId: string, since: SyncCursor): Promise<ItemsSince> => ({
        ...plexSince(plexListings.items?.[libraryId], since),
        feed: NOT_NEEDED,
      })
    ),
    countLibrary: vi.fn(async (library: { id: string }, since?: SyncCursor) => {
      const count = (level: LibraryLevel) => {
        const listing = plexLevel(library.id, level);
        return (since ? plexSince(listing, since) : plexPage(listing)).totalCount;
      };
      return { items: count('items'), containers: count('containers'), leaves: count('leaves') };
    }),
    listRatingKeys: vi.fn(async (library: { id: string }, level: LibraryLevel) => {
      const { items } = plexPage(plexLevel(library.id, level), { limit: Infinity });
      return new Set(items.map((item) => item.ratingKey));
    }),
    getItemsByRatingKey: vi.fn(async (ratingKeys: string[]) =>
      Object.values(plexListings)
        .flatMap((listings) => Object.values(listings))
        .flatMap((listing) => plexPage(listing, { limit: Infinity }).items)
        .filter((item) => ratingKeys.includes(item.ratingKey))
    ),
    getLibraryRevision: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryLeavesSince: vi.fn(async (libraryId: string, since: SyncCursor) =>
      plexSince(plexListings.leaves?.[libraryId], since)
    ),
    getLibrarySeasons: vi.fn(async (libraryId: string, paging?: Paging) =>
      plexPage(plexListings.seasons?.[libraryId], paging)
    ),
    getLibrarySeasonsSince: vi.fn(async (libraryId: string, since: SyncCursor) =>
      plexSince(plexListings.seasons?.[libraryId], since)
    ),
    getLibraryAlbums: vi.fn(async (libraryId: string, paging?: Paging) =>
      plexPage(plexListings.albums?.[libraryId], paging)
    ),
    getLibraryAlbumsSince: vi.fn(async (libraryId: string, since: SyncCursor) =>
      plexSince(plexListings.albums?.[libraryId], since)
    ),
    checkFilesExist: vi.fn(
      async (ratingKeys: string[]) =>
        new Map(
          [...plexParser.parseFileExistence(plex.checkFiles)].filter(([key]) =>
            ratingKeys.includes(key)
          )
        )
    ),
    getRequests: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getRequestPosterPath: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    ...overrides,
  };
}

interface JellyfinEmbyResponses {
  systemInfo: { Id: string; Version: string };
  users: unknown[];
  libraries: unknown[];
  sessions: unknown[];
  items: Record<string, JellyfinEmbyListing>;
  leaves: Record<string, JellyfinEmbyListing>;
}

function jellyfinEmbyPage(listing: JellyfinEmbyListing | undefined, paging?: Paging) {
  const offset = paging?.offset ?? 0;
  const raw = listing?.Items.slice(offset, offset + (paging?.limit ?? 100)) ?? [];
  const items = parseLibraryItemsResponse(raw);
  return { items, totalCount: listing?.TotalRecordCount ?? items.length, rawCount: raw.length };
}

// Jellyfin and Emby answer these newest first, by DateCreated
function addedSince(listing: JellyfinEmbyListing | undefined, since: SyncCursor) {
  const items = parseLibraryItemsResponse(listing?.Items ?? [])
    .filter((item) => item.addedAt >= cursorDate(since))
    .sort((a, b) => b.addedAt.getTime() - a.addedAt.getTime());
  return { items, totalCount: items.length };
}

function fakeJellyfinEmbyClient(
  serverType: JellyfinEmbyServerType,
  responses: JellyfinEmbyResponses,
  parseSessions: (sessions: unknown[]) => MediaSession[],
  overrides: Overrides
): IMediaServerClient {
  return {
    serverType,
    getSessions: vi.fn(async () => parseSessions(responses.sessions)),
    getUsers: vi.fn(async () => parseUsersResponse(responses.users)),
    getAccountProfiles: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraries: vi.fn(async () => parseLibrariesResponse(responses.libraries)),
    testConnection: vi.fn(async () => true),
    getServerIdentity: vi.fn(async () => responses.systemInfo.Id),
    getSoftwareVersion: vi.fn(async () => responses.systemInfo.Version),
    // The answer when the server has no record of the item or a session for the device
    describeDownloadSource: vi.fn(async (request) => ({
      version: null,
      delivered: null,
      device: request.deviceId
        ? {
            deviceId: request.deviceId,
            playerName: request.device,
            product: request.app,
            platform: request.app
              ? normalizeClient(request.app, undefined, serverType).platform
              : null,
          }
        : { deviceId: null, playerName: null, product: null, platform: null },
      ipAddress: null,
    })),
    terminateSession: vi.fn(async () => true),
    getLibraryItems: vi.fn(async (libraryId: string, paging?: Paging) =>
      jellyfinEmbyPage(responses.items[libraryId], paging)
    ),
    findExistingRatingKeys: vi.fn(async (ratingKeys: string[], library) => {
      const known = new Set(
        [responses.items[library.id], responses.leaves[library.id]].flatMap((listing) =>
          parseLibraryItemsResponse(listing?.Items ?? []).map((item) => item.ratingKey)
        )
      );
      return new Set(ratingKeys.filter((key) => known.has(key)));
    }),
    getLibraryLeaves: vi.fn(async (libraryId: string, paging?: Paging) =>
      jellyfinEmbyPage(responses.leaves[libraryId], paging)
    ),
    getLibraryItemsSince: vi.fn(
      async (libraryId: string, since: SyncCursor): Promise<ItemsSince> => ({
        ...addedSince(responses.items[libraryId], since),
        feed: NOT_NEEDED,
      })
    ),
    countLibrary: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    listRatingKeys: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getItemsByRatingKey: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryRevision: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryLeavesSince: vi.fn(async (libraryId: string, since: SyncCursor) =>
      addedSince(responses.leaves[libraryId], since)
    ),
    getLibrarySeasons: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibrarySeasonsSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbums: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbumsSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    checkFilesExist: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getRequests: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getRequestPosterPath: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    ...overrides,
  };
}

export function fakeJellyfinClient(overrides: Overrides = {}): IMediaServerClient {
  return fakeJellyfinEmbyClient('jellyfin', jellyfin, parseJellyfinSessions, overrides);
}

export function fakeEmbyClient(overrides: Overrides = {}): IMediaServerClient {
  return fakeJellyfinEmbyClient('emby', emby, parseEmbySessions, overrides);
}

const tofaDetail = (id: string) => tofa.mediaBatch.find((detail) => detail.id === id);
const tofaPages: Record<string, TofaMediaPage> = tofa.mediaPages;
const tofaFiles: Record<string, TofaLibraryFiles> = tofa.libraryFiles;

function tofaLeaves(libraryId: string) {
  const files = tofaFiles[libraryId]?.items ?? [];
  const shows = [...new Set(files.map((file) => file.media_id))].flatMap(
    (id) => tofaDetail(id) ?? []
  );
  return shows.flatMap((show) => {
    const { seasons, episodes } = tofaParser.parseTofaShowChildren(show);
    return [...seasons, ...episodes];
  });
}

function tofaSessions(): MediaSession[] {
  const media = new Map(
    tofa.mediaBatch.map((detail) => [detail.id, tofaParser.parseTofaMedia(detail)])
  );
  const nowPlaying = new Map(tofa.nowPlaying.sessions.map((row) => [row.session_id, row]));
  return tofa.playbackSessions.map((row) =>
    tofaParser.parseTofaSession(row, nowPlaying.get(row.session_id), media.get(row.media_id))
  );
}

export function fakeTofaClient(overrides: Overrides = {}): IMediaServerClient {
  return {
    serverType: 'tofa',
    getSessions: vi.fn(async () => tofaSessions()),
    getUsers: vi.fn(async () => tofaParser.parseUsers(tofa.users, tofa.cloudUsers, tofa.profiles)),
    getAccountProfiles: vi.fn(async (accountExternalId: string) =>
      tofaParser.parseProfiles(
        tofa.userProfiles.filter((profile) => profile.user_id === accountExternalId)
      )
    ),
    getLibraries: vi.fn(async () => tofaParser.parseLibraries(tofa.libraries)),
    testConnection: vi.fn(async () => true),
    getServerIdentity: vi.fn(async () => tofa.systemInfo.server_id),
    getSoftwareVersion: vi.fn(async () => tofa.systemInfo.version),
    describeDownloadSource: vi.fn(async (request) => {
      const download = tofa.downloads.items.find((d) => d.media_file_id === request.partId);
      const file = download
        ? tofaDetail(download.media_id)?.files.find((f) => f.id === download.media_file_id)
        : undefined;
      const addresses = tofaParser.parseTofaDownloadAddresses(tofa.downloadTransfers.items);
      const ipAddress = (download && addresses.get(download.id)) ?? null;
      return tofaParser.parseTofaDownloadSource(request, download, file, ipAddress);
    }),
    terminateSession: vi.fn(async () => true),
    getLibraryItems: vi.fn(async (libraryId: string, paging?: Paging) => {
      const listing = tofaPages[libraryId];
      const offset = paging?.offset ?? 0;
      const ids = (listing?.items ?? [])
        .slice(offset, offset + (paging?.limit ?? 200))
        .map((item) => item.id);
      return {
        items: ids.flatMap((id) => tofaDetail(id) ?? []).map(tofaParser.parseTofaLibraryItem),
        totalCount: listing?.total ?? 0,
        rawCount: ids.length,
      };
    }),
    findExistingRatingKeys: vi.fn(
      async (ratingKeys: string[], library) =>
        new Set(ratingKeys.filter((key) => tofaDetail(key)?.library_id === library.id))
    ),
    getLibraryLeaves: vi.fn(async (libraryId: string, paging?: Paging) => {
      const leaves = tofaLeaves(libraryId);
      const offset = paging?.offset ?? 0;
      const page = leaves.slice(offset, offset + (paging?.limit ?? 200));
      return { items: page, totalCount: leaves.length, rawCount: page.length };
    }),
    getLibraryItemsSince: vi.fn(async (libraryId: string) => {
      const ours = tofa.mediaChanges.changes.filter((change) => change.library_id === libraryId);
      const details = ours
        .filter((change) => change.change_kind === 'upsert')
        .flatMap((change) => tofaDetail(change.media_id) ?? []);
      return {
        items: details.flatMap((detail) => {
          const { seasons, episodes } = tofaParser.parseTofaShowChildren(detail);
          return [tofaParser.parseTofaLibraryItem(detail), ...seasons, ...episodes];
        }),
        totalCount: details.length,
        feed: {
          deletedIds: ours
            .filter((change) => change.change_kind === 'delete')
            .map((change) => change.media_id),
          wholeIds: details.map((detail) => detail.id),
          revision: tofa.mediaChanges.latest_revision,
        },
      };
    }),
    countLibrary: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    listRatingKeys: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getItemsByRatingKey: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryRevision: vi.fn(async () => tofa.mediaChanges.latest_revision),
    getLibraryLeavesSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibrarySeasons: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibrarySeasonsSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbums: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbumsSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    checkFilesExist: vi.fn(async (ratingKeys: string[]) => {
      const existence = new Map<string, Map<string, boolean>>();
      for (const file of Object.values(tofaFiles).flatMap((listing) => listing.items)) {
        const key = file.episode_id ?? file.media_id;
        if (ratingKeys.includes(key)) {
          existence
            .getOrInsertComputed(key, () => new Map())
            .set(file.media_file_id, file.available);
        }
      }
      return existence;
    }),
    getRequests: vi.fn(async (): Promise<ServerRequests> => ({
      requestsOn: true,
      version: tofa.systemInfo.version,
      requests: tofa.requests.map(mapTofaRequest),
    })),
    getRequestPosterPath: vi.fn(async () => null),
    ...overrides,
  };
}

const siloCatalog: Record<string, SiloPage<SiloCatalogItem>> = silo.catalog;
const siloProfiles: Record<string, SiloPage<SiloProfile>> = silo.profiles;

// Silo applies added_after to catalog rows, so a listing since a date is built from those rows
function siloListing(libraryId: string, since?: SyncCursor) {
  const rows = siloCatalog[libraryId]?.items ?? [];
  const added = since ? rows.filter((row) => new Date(row.added_at) >= cursorDate(since)) : rows;
  return siloParser.parseSiloLibraryListing(added, libraryId);
}

function siloPage(items: MediaLibraryItem[], paging?: Paging) {
  const offset = paging?.offset ?? 0;
  const page = items.slice(offset, offset + (paging?.limit ?? 200));
  return { items: page, totalCount: items.length, rawCount: page.length };
}

function siloSessions(): MediaSession[] {
  const names = siloParser.parseSiloDeviceNames(silo.devices.items);
  return silo.sessions.items.map((row) =>
    siloParser.parseSiloSession(row, names.get(row.device_id))
  );
}

export function fakeSiloClient(overrides: Overrides = {}): IMediaServerClient {
  return {
    serverType: 'silo',
    getSessions: vi.fn(async () => siloSessions()),
    getUsers: vi.fn(async () =>
      siloParser.parseSiloUsers(
        silo.users.items,
        new Map(silo.users.items.map((user) => [user.id, siloProfiles[user.id]?.items ?? []]))
      )
    ),
    getAccountProfiles: vi.fn(async (accountExternalId: string) =>
      siloParser.parseSiloProfiles(siloProfiles[accountExternalId]?.items ?? [], accountExternalId)
    ),
    getLibraries: vi.fn(async () => siloParser.parseSiloLibraries(silo.libraries.items)),
    testConnection: vi.fn(async () => true),
    getServerIdentity: vi.fn(async () => silo.identity.server_id),
    getSoftwareVersion: vi.fn(async () => silo.systemInfo.server_version),
    describeDownloadSource: vi.fn(async (request) =>
      new SiloClient({ url: '', token: '' }).describeDownloadSource(request)
    ),
    terminateSession: vi.fn(async () => true),
    getLibraryItems: vi.fn(async (libraryId: string, paging?: Paging) =>
      siloPage(siloListing(libraryId).items, paging)
    ),
    findExistingRatingKeys: vi.fn(async (ratingKeys: string[], library) => {
      const { items, episodes } = siloListing(library.id);
      const listed = new Set([...items, ...episodes].map((item) => item.ratingKey));
      return new Set(ratingKeys.filter((key) => listed.has(key)));
    }),
    getLibraryLeaves: vi.fn(async (libraryId: string, paging?: Paging) =>
      siloPage(siloListing(libraryId).episodes, paging)
    ),
    getLibrarySeasons: vi.fn(async (libraryId: string, paging?: Paging) =>
      siloPage(siloListing(libraryId).seasons, paging)
    ),
    getLibraryItemsSince: vi.fn(
      async (libraryId: string, since: SyncCursor): Promise<ItemsSince> => {
        const { items } = siloListing(libraryId, since);
        return { items, totalCount: items.length, feed: NOT_NEEDED };
      }
    ),
    getLibraryLeavesSince: vi.fn(async (libraryId: string, since: SyncCursor) => {
      const { episodes } = siloListing(libraryId, since);
      return { items: episodes, totalCount: episodes.length };
    }),
    getLibrarySeasonsSince: vi.fn(async (libraryId: string, since: SyncCursor) => {
      const { seasons } = siloListing(libraryId, since);
      return { items: seasons, totalCount: seasons.length };
    }),
    countLibrary: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    listRatingKeys: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getItemsByRatingKey: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryRevision: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbums: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getLibraryAlbumsSince: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    checkFilesExist: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    getRequests: vi.fn(async (): Promise<ServerRequests> => {
      const usernames = new Map(silo.users.items.map((user) => [user.id, user.username]));
      return {
        requestsOn: true,
        version: silo.systemInfo.server_version,
        requests: silo.requests.items.flatMap((row) => mapSiloRequest(row, usernames) ?? []),
      };
    }),
    getRequestPosterPath: vi.fn(async (): Promise<NotNeeded> => NOT_NEEDED),
    ...overrides,
  };
}
