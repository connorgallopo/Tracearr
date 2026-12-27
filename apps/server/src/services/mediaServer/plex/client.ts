/**
 * Plex Media Server Client
 *
 * Implements IMediaServerClient for Plex servers.
 * Provides a unified interface for session tracking, user management, and library access.
 */

import { REDIS_KEYS, assertNever } from '@tracearr/shared';
import { getRedis } from '../../../lib/redisShared.js';
import {
  fetchJson,
  fetchText,
  plexHeaders,
  getPlexClientIdentifier,
  HttpClientError,
  isHttpStatus,
} from '../../../utils/http.js';
import { normalizeClient } from '../../../utils/platformNormalizer.js';
import { probeRefusal } from '../../../utils/ssrf.js';
import { mapWithConcurrency } from '../../../utils/concurrency.js';
import { restAfterAnswer } from '../../../utils/pacing.js';
import {
  FullSyncRequiredError,
  LIBRARY_LEVELS,
  NOT_NEEDED,
  cursorDate,
  type IMediaServerClient,
  type IMediaServerClientWithHistory,
  type LibraryCounts,
  type LibraryLevel,
  type MediaSession,
  type MediaUser,
  type MediaLibrary,
  type MediaLibraryItem,
  type MediaWatchHistoryItem,
  type MediaServerConfig,
  type DownloadSourceDescription,
  type DownloadSourceRequest,
  type NotNeeded,
  type SyncCursor,
} from '../types.js';
import {
  parseSessionsResponse,
  parseUsersResponse,
  parseLibrariesResponse,
  parseWatchHistoryResponse,
  parseServerResourcesResponse,
  parsePlexTvUser,
  parseXmlUsersResponse,
  parseSharedServersXml,
  parseStatisticsResourcesResponse,
  parseStatisticsBandwidthResponse,
  parseMediaMetadataResponse,
  parseLibraryItemsResponse,
  parseFileExistence,
  parseGenresByRatingKey,
  parseListedKeys,
  parseLookedUpItems,
  parseRatingKeys,
  parsePartDetails,
  parseDevicesResponse,
  getTranscodingSessionRatingKeys,
  keepSession,
  type PlexDevice,
  type PlexPartDetails,
  type PlexServerResource,
  type PlexStatisticsDataPoint,
  type PlexBandwidthStats,
  type PlexOriginalMedia,
  type PlexGuideEntry,
  getLiveSessionsWithoutChannel,
  parseGuideEntry,
} from './parser.js';

const PLEX_TV_BASE = 'https://plex.tv';

const DEVICE_TTL_SECONDS = 24 * 60 * 60;
const MISSING_DEVICE_TTL_SECONDS = 60 * 60;

/** ratingKeys per /library/metadata request when filling in genres. */
const METADATA_BATCH_SIZE = 100;
const GENRE_LOOKUP_CONCURRENCY = 3;

/**
 * Drops the per-item elements a genre lookup doesn't read; on a real server
 * this cut a 40-movie batch from about 780 KB to 71 KB.
 */
const GENRE_LOOKUP_PARAMS = new URLSearchParams({
  excludeElements:
    'Media,Role,Director,Writer,Producer,Country,Guid,Rating,Image,UltraBlurColors,Location,Similar,Field',
  excludeFields: 'summary,tagline',
});

/** Leaves out what parseLibraryItem does not read */
const ITEM_LOOKUP_PARAMS = new URLSearchParams({
  includeGuids: '1',
  excludeElements:
    'Role,Director,Writer,Producer,Country,Rating,Image,UltraBlurColors,Location,Similar,Field',
  excludeFields: 'summary,tagline',
});

/**
 * Leaves out most of an item where only its key is read; includeFields does nothing here, and
 * Plex sends Image whatever is excluded. On a real server this cut 1,000 episodes from about
 * 2.6 MB to 0.9 MB.
 */
const KEYS_ONLY_PARAMS = {
  excludeElements:
    'Media,Genre,Role,Director,Writer,Producer,Country,Guid,Rating,Image,UltraBlurColors,Collection,Label,Mood,Style,Similar,Location,Field',
  excludeFields:
    'summary,tagline,file,key,guid,parentGuid,grandparentGuid,slug,grandparentSlug,parentKey,grandparentKey,studio,title,titleSort,originalTitle,parentTitle,grandparentTitle,librarySectionTitle,librarySectionKey,contentRating,thumb,art,theme,parentThumb,grandparentThumb,grandparentArt,grandparentTheme,chapterSource,primaryExtraKey',
};
/** LIBRARY_SYNC_PAGE_SIZE is set for a server that struggles with large pages, so it holds here too */
const KEYS_PAGE_SIZE = Math.min(
  1000,
  Math.max(50, Number(process.env.LIBRARY_SYNC_PAGE_SIZE) || 1000)
);
const SINCE_PAGE_SIZE = 100;
/** Bounds the walk on a server that ignores the filter, where a full scan holds far less in memory */
const SINCE_MAX_PAGES = 500;

/** Least time between two requests of one listing or lookup */
const REQUEST_REST_MS = 50;

/** Plex reads updatedAt>>=N as updated after second N */
const UPDATED_AFTER = 'updatedAt>>';
const LAST_UNIX_SECOND = 2 ** 31 - 1;

function updatedSince(date: Date): Record<string, string> {
  return { [UPDATED_AFTER]: String(Math.floor(date.getTime() / 1000) - 1) };
}

interface SectionListing {
  path: string;
  params: Record<string, string>;
}

function sectionItems(libraryId: string, type?: string): SectionListing {
  return { path: `/library/sections/${libraryId}/all`, params: type ? { type } : {} };
}

function sectionLeaves(libraryId: string): SectionListing {
  return { path: `/library/sections/${libraryId}/allLeaves`, params: {} };
}

const SEASON_TYPE = '3';
const ALBUM_TYPE = '9';

/** The listing that holds a library's rows at the level, null where its type has none there */
function listingAt(
  library: { id: string; type: string },
  level: LibraryLevel
): SectionListing | null {
  const containerType = { show: SEASON_TYPE, artist: ALBUM_TYPE }[library.type.toLowerCase()];
  switch (level) {
    case 'items':
      return sectionItems(library.id);
    case 'containers':
      return containerType ? sectionItems(library.id, containerType) : null;
    case 'leaves':
      return containerType ? sectionLeaves(library.id) : null;
    default:
      return assertNever(level);
  }
}

function totalSizeOf(data: unknown): number | undefined {
  return (data as { MediaContainer?: { totalSize?: number } }).MediaContainer?.totalSize;
}

function rowsOn(data: unknown): number {
  const container = data as { MediaContainer?: { Metadata?: unknown[] } };
  return container.MediaContainer?.Metadata?.length ?? 0;
}

/** Whether a listing goes on after the page. Without a total, a full page means it may. */
function hasMoreAfter(data: unknown, offset: number, limit: number): boolean {
  const rows = rowsOn(data);
  const total = totalSizeOf(data);
  return rows > 0 && (total === undefined ? rows >= limit : offset + rows < total);
}

/**
 * Each server's program guide: its DVR guides and the entry, or none, found for each program.
 * Kept across clients, since one is built for every poll and socket event. A new program has a
 * new guid, so an entry stays right for as long as it is kept.
 */
const GUIDE_TTL_MS = 5 * 60 * 1000;
const guideCache = new Map<
  string,
  { guides: string[]; entries: Map<string, Promise<GuideLookup>>; expiresAt: number }
>();

/** answered is false when a guide that did not answer could have listed the program */
type GuideLookup = { entry: PlexGuideEntry | undefined; answered: boolean };

/**
 * Plex Media Server client implementation
 *
 * @example
 * const client = new PlexClient({ url: 'http://plex.local:32400', token: 'xxx' });
 * const sessions = await client.getSessions();
 */
export class PlexClient implements IMediaServerClient, IMediaServerClientWithHistory {
  public readonly serverType = 'plex' as const;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly cacheScope: string;

  constructor(config: MediaServerConfig) {
    this.baseUrl = config.url.replace(/\/$/, '');
    this.token = config.token;
    this.cacheScope = config.id ?? this.baseUrl;
  }

  /**
   * Build headers for Plex API requests
   */
  private buildHeaders(): Record<string, string> {
    return plexHeaders(this.token);
  }

  // ==========================================================================
  // IMediaServerClient Implementation
  // ==========================================================================

  /**
   * Get all active playback sessions
   *
   * For transcoding sessions, this fetches original media metadata from
   * /library/metadata/{ratingKey} to get accurate source bitrates and details,
   * since Plex's session data shows transcoded output during transcodes.
   */
  async getSessions(sessionKey?: string): Promise<MediaSession[]> {
    const raw = await fetchJson<unknown>(`${this.baseUrl}/status/sessions`, {
      headers: this.buildHeaders(),
      service: 'plex',
      timeout: 10000, // 10s timeout to prevent polling hangs
    });
    const data = sessionKey ? keepSession(raw, sessionKey) : raw;

    const transcodingEntries = getTranscodingSessionRatingKeys(data);

    let originalMediaMap: Map<string, PlexOriginalMedia> | undefined;
    if (transcodingEntries.length > 0) {
      // Deduplicate ratingKeys — multiple sessions may play different versions of the same item
      const uniqueRatingKeys = [...new Set(transcodingEntries.map((e) => e.ratingKey))];
      const metadataResults = await Promise.allSettled(
        uniqueRatingKeys.map((ratingKey) => this.getMediaMetadata(ratingKey))
      );

      const rawMetadataByRatingKey = new Map<string, unknown>();
      metadataResults.forEach((result, index) => {
        const ratingKey = uniqueRatingKeys[index];
        if (result.status === 'fulfilled' && result.value && ratingKey) {
          rawMetadataByRatingKey.set(ratingKey, result.value);
        }
      });

      originalMediaMap = new Map();
      for (const { ratingKey, sessionMediaId } of transcodingEntries) {
        const rawData = rawMetadataByRatingKey.get(ratingKey);
        if (!rawData) continue;

        const parsed = parseMediaMetadataResponse(rawData, sessionMediaId);
        if (!parsed) continue;

        if (sessionMediaId) {
          originalMediaMap.set(`${ratingKey}:${sessionMediaId}`, parsed);
        } else {
          originalMediaMap.set(ratingKey, parsed);
        }
      }
    }

    return parseSessionsResponse(data, originalMediaMap, await this.getGuideEntries(data));
  }

  /** The program guide's entry for each live session that does not name its channel */
  private async getGuideEntries(data: unknown): Promise<Map<string, PlexGuideEntry>> {
    const entries = new Map<string, PlexGuideEntry>();
    const sessions = getLiveSessionsWithoutChannel(data);
    if (sessions.length === 0) return entries;

    const guide = await this.getGuide();
    await Promise.all(
      sessions.map(async ({ sessionKey, guid }) => {
        const { entry, answered } = await guide.entries.getOrInsertComputed(guid, () =>
          this.findGuideEntry(guide.guides, guid)
        );
        if (!answered) guide.entries.delete(guid);
        if (entry) entries.set(sessionKey, entry);
      })
    );
    return entries;
  }

  /** The DVR guides, kept only when the server answered */
  private async getGuide() {
    const now = Date.now();
    const cached = guideCache.get(this.cacheScope);
    if (cached && cached.expiresAt > now) return cached;

    const dvrs = await this.getSupplementary<{ MediaContainer?: { Dvr?: unknown[] } }>(
      '/livetv/dvrs'
    );
    const guide = {
      guides: (dvrs?.MediaContainer?.Dvr ?? []).flatMap((dvr) => {
        const identifier = (dvr as Record<string, unknown>).epgIdentifier;
        return typeof identifier === 'string' && identifier ? [identifier] : [];
      }),
      entries: new Map<string, Promise<GuideLookup>>(),
      expiresAt: now + GUIDE_TTL_MS,
    };
    if (dvrs) guideCache.set(this.cacheScope, guide);
    return guide;
  }

  /** A session does not say which DVR it plays from, so each guide is asked until one lists it */
  private async findGuideEntry(guides: string[], guid: string): Promise<GuideLookup> {
    let answered = true;
    for (const guide of guides) {
      const metadata = await this.getSupplementary(
        `/${guide}/metadata/${encodeURIComponent(guid)}`
      );
      if (metadata === null) answered = false;
      const entry = parseGuideEntry(metadata);
      if (entry) return { entry, answered: true };
    }
    return { entry: undefined, answered };
  }

  /** Data a session is still complete without: null when the server does not answer */
  private async getSupplementary<T = unknown>(path: string): Promise<T | null> {
    try {
      return await fetchJson<T>(`${this.baseUrl}${path}`, {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 5000,
      });
    } catch {
      return null;
    }
  }

  /**
   * Get raw media metadata for a specific item.
   *
   * Returns the raw response so the caller can parse it with different targetMediaId
   * values per session (e.g., when multiple sessions play different versions of the same item).
   *
   * @param ratingKey - The media item's ratingKey
   */
  async getMediaMetadata(ratingKey: string): Promise<unknown> {
    return this.getSupplementary(`/library/metadata/${ratingKey}`);
  }

  async getPartDetails(ratingKey: string, partId: string): Promise<PlexPartDetails | null> {
    const data = await fetchJson<unknown>(
      `${this.baseUrl}/library/metadata/${encodeURIComponent(ratingKey)}`,
      { headers: this.buildHeaders(), service: 'plex', timeout: 10000 }
    );
    return parsePartDetails(data, partId);
  }

  /** A client by its clientIdentifier, from GET /devices; cached 24 h when found, 1 h when not */
  async getDevice(clientIdentifier: string): Promise<Omit<PlexDevice, 'clientIdentifier'> | null> {
    const redis = getRedis();
    const key = REDIS_KEYS.PLEX_DEVICE(this.cacheScope, clientIdentifier);
    const cached = await redis.get(key);
    if (cached !== null) {
      return cached ? (JSON.parse(cached) as Omit<PlexDevice, 'clientIdentifier'>) : null;
    }

    const data = await fetchJson<unknown>(`${this.baseUrl}/devices`, {
      headers: this.buildHeaders(),
      service: 'plex',
      timeout: 10000,
    });
    const match = parseDevicesResponse(data).find(
      (device) => device.clientIdentifier === clientIdentifier
    );
    if (!match) {
      await redis.set(key, '', 'EX', MISSING_DEVICE_TTL_SECONDS);
      return null;
    }
    const device = { name: match.name, platform: match.platform, product: match.product };
    await redis.set(key, JSON.stringify(device), 'EX', DEVICE_TTL_SECONDS);
    return device;
  }

  /** Plex logs no client address for a download; the part and the app's deviceID are all it has */
  async describeDownloadSource(request: DownloadSourceRequest): Promise<DownloadSourceDescription> {
    const [partResult, deviceResult] = await Promise.allSettled([
      request.itemKey && request.partId
        ? this.getPartDetails(request.itemKey, request.partId)
        : null,
      request.deviceId ? this.getDevice(request.deviceId) : null,
    ]);
    const part = partResult.status === 'fulfilled' ? partResult.value : null;
    const device = deviceResult.status === 'fulfilled' ? deviceResult.value : null;
    return {
      version: part && {
        key: part.mediaId,
        size: part.size,
        container: part.container,
        videoResolution: part.videoResolution,
        videoCodec: part.videoCodec,
        videoDynamicRange: part.videoDynamicRange,
      },
      delivered: part && {
        bytes: part.size,
        videoCodec: part.videoCodec,
        audioCodec: part.audioCodec,
        container: part.container,
        bitrateKbps: null,
        resolution: null,
      },
      device: {
        deviceId: request.deviceId,
        playerName: device?.name ?? null,
        product: device?.product || null,
        platform: device ? normalizeClient(device.platform, undefined, 'plex').platform : null,
      },
      ipAddress: null,
    };
  }

  /**
   * The server's machineIdentifier, needed to address it on app.plex.tv.
   */
  async getServerIdentity(): Promise<string | null> {
    const data = await fetchJson<{ MediaContainer?: { machineIdentifier?: unknown } }>(
      `${this.baseUrl}/identity`,
      { headers: this.buildHeaders(), service: 'plex', timeout: 10000 }
    );
    const id = data.MediaContainer?.machineIdentifier;
    return typeof id === 'string' && id ? id : null;
  }

  /** The version Plex reports for itself, build hash and all. */
  async getSoftwareVersion(): Promise<string | null> {
    const data = await fetchJson<{ MediaContainer?: { version?: unknown } }>(
      `${this.baseUrl}/identity`,
      { headers: this.buildHeaders(), service: 'plex', timeout: 10000 }
    );
    const version = data.MediaContainer?.version;
    return typeof version === 'string' && version ? version : null;
  }

  /**
   * Get all local users (accounts from /accounts endpoint)
   *
   * Note: For complete user lists including shared users,
   * use PlexClient.getAllUsersWithLibraries() static method.
   */
  async getUsers(): Promise<MediaUser[]> {
    const data = await fetchJson<unknown>(`${this.baseUrl}/accounts`, {
      headers: this.buildHeaders(),
      service: 'plex',
    });

    return parseUsersResponse(data);
  }

  // Plex Home users are accounts of their own, not profiles of one account
  async getAccountProfiles(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  async getRequests(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  async getRequestPosterPath(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  /**
   * Get all libraries on this server
   */
  async getLibraries(): Promise<MediaLibrary[]> {
    const data = await fetchJson<unknown>(`${this.baseUrl}/library/sections`, {
      headers: this.buildHeaders(),
      service: 'plex',
    });

    return parseLibrariesResponse(data);
  }

  /**
   * Test connection to the server
   */
  async testConnection(): Promise<boolean> {
    try {
      await fetchJson<unknown>(`${this.baseUrl}/`, {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 10000,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get all items in a library with pagination and external IDs
   *
   * Uses /library/sections/{id}/all endpoint with includeGuids=1 to get
   * external IDs (IMDB, TMDB, TVDB) in the Guid array.
   *
   * @param libraryId - The library section ID
   * @param options - Pagination options (offset, limit)
   * @returns Items and total count for pagination tracking
   */
  async getLibraryItems(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 100;

    const params = new URLSearchParams({
      includeGuids: '1', // CRITICAL: Required for external IDs
      'X-Plex-Container-Start': String(offset),
      'X-Plex-Container-Size': String(limit),
    });

    const data = await fetchJson<unknown>(
      `${this.baseUrl}/library/sections/${libraryId}/all?${params}`,
      {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 30000, // 30s timeout for large responses
      }
    );

    // Extract totalSize from MediaContainer
    const container = data as { MediaContainer?: { totalSize?: number } };
    const totalCount = container?.MediaContainer?.totalSize ?? 0;

    const items = await this.fillTruncatedGenres(parseLibraryItemsResponse(data));

    return { items, totalCount };
  }

  /** Get movies, shows or artists updated since the given date. */
  async getLibraryItemsSince(
    libraryId: string,
    since: SyncCursor,
    _options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number; feed: NotNeeded }> {
    const listing = sectionItems(libraryId);
    const result = await this.listUpdatedSince(listing, since, { fullGenres: true });
    return { ...result, feed: NOT_NEEDED };
  }

  // Changes are listed after a date, which the sync takes when it saves
  async getLibraryRevision(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  /**
   * Plex list endpoints return at most two Genre tags per item, whatever the
   * item carries. /library/metadata has the full list and takes a
   * comma-separated batch of ratingKeys, so only items that hit the cap are
   * looked up again. A batch that fails leaves its items flagged on the
   * listing's genres rather than failing the listing: Plex can stall on one
   * item's metadata past the timeout, and the rest of that item is already here.
   */
  private async fillTruncatedGenres(items: MediaLibraryItem[]): Promise<MediaLibraryItem[]> {
    const capped = items.filter((item) => (item.genres?.length ?? 0) >= 2);
    const batches: string[][] = [];
    for (let start = 0; start < capped.length; start += METADATA_BATCH_SIZE) {
      batches.push(capped.slice(start, start + METADATA_BATCH_SIZE).map((item) => item.ratingKey));
    }

    const unread = new Set<string>();
    const batchGenres = await mapWithConcurrency(
      batches,
      GENRE_LOOKUP_CONCURRENCY,
      async (ratingKeys) => {
        try {
          const data = await fetchJson<unknown>(
            `${this.baseUrl}/library/metadata/${ratingKeys.join(',')}?${GENRE_LOOKUP_PARAMS}`,
            { headers: this.buildHeaders(), service: 'plex', timeout: 30000 }
          );
          return parseGenresByRatingKey(data);
        } catch (err) {
          console.warn(
            `[PlexClient] Full genres unavailable for ${ratingKeys.length} items (rating keys ${ratingKeys[0]} to ${ratingKeys.at(-1)}), keeping their stored genres:`,
            err instanceof Error ? err.message : err
          );
          for (const key of ratingKeys) unread.add(key);
          return new Map<string, string[]>();
        }
      }
    );
    const fullGenres = new Map(batchGenres.flatMap((genres) => [...genres]));

    return items.map((item) => {
      const genres = fullGenres.get(item.ratingKey);
      if (genres) return { ...item, genres };
      return unread.has(item.ratingKey) ? { ...item, genresTruncated: true } : item;
    });
  }

  /**
   * Which of the given rating keys the section still has. One moved to another section counts as
   * gone, and so does a movie, episode or track in the trash.
   */
  async findExistingRatingKeys(
    ratingKeys: string[],
    library: { id: string; type: string }
  ): Promise<Set<string>> {
    const existing = new Set<string>();
    for await (const data of this.lookUpInBatches(ratingKeys)) {
      for (const key of parseRatingKeys(data, library.id)) existing.add(key);
    }
    return existing;
  }

  async getItemsByRatingKey(ratingKeys: string[]): Promise<MediaLibraryItem[]> {
    const items: MediaLibraryItem[] = [];
    for await (const data of this.lookUpInBatches(ratingKeys, ITEM_LOOKUP_PARAMS)) {
      items.push(...parseLookedUpItems(data));
    }
    return items;
  }

  /** Batched /library/metadata/{keys} answers. A batch with no survivors answers 404 and is skipped. */
  private async *lookUpInBatches(
    ratingKeys: string[],
    params?: URLSearchParams
  ): AsyncGenerator<unknown> {
    const suffix = params ? `?${params}` : '';
    for (let start = 0; start < ratingKeys.length; start += METADATA_BATCH_SIZE) {
      const batch = ratingKeys.slice(start, start + METADATA_BATCH_SIZE);
      const requestedAt = Date.now();
      let data: unknown = null;
      try {
        data = await fetchJson<unknown>(
          `${this.baseUrl}/library/metadata/${batch.join(',')}${suffix}`,
          { headers: this.buildHeaders(), service: 'plex', timeout: 30000 }
        );
      } catch (err) {
        if (!isHttpStatus(err, 404)) throw err;
      }
      const answeredAt = Date.now();
      if (data !== null) yield data;
      if (start + METADATA_BATCH_SIZE < ratingKeys.length) {
        await restAfterAnswer(requestedAt, answeredAt, REQUEST_REST_MS);
      }
    }
  }

  async countLibrary(
    library: { id: string; type: string },
    since?: SyncCursor
  ): Promise<LibraryCounts | NotNeeded> {
    const counts: LibraryCounts = { items: 0, containers: 0, leaves: 0 };
    const filter = since ? updatedSince(cursorDate(since)) : {};
    for (const level of LIBRARY_LEVELS) {
      const listing = listingAt(library, level);
      if (!listing) continue;
      const count = await this.countListing(listing, filter);
      if (count === undefined) return NOT_NEEDED;
      counts[level] = count;
      // A listing that ignores the filter counts everything, even with a date nothing can be after
      const control = { [UPDATED_AFTER]: String(LAST_UNIX_SECOND) };
      if (since && count > 0 && (await this.countListing(listing, control)) !== 0) {
        return NOT_NEEDED;
      }
    }
    return counts;
  }

  /** Undefined when the server does not state a total */
  private async countListing(
    listing: SectionListing,
    filter: Record<string, string>
  ): Promise<number | undefined> {
    return totalSizeOf(await this.fetchListingPage(listing, 0, 0, filter));
  }

  async listRatingKeys(
    library: { id: string; type: string },
    level: LibraryLevel
  ): Promise<Set<string>> {
    const keys = new Set<string>();
    const listing = listingAt(library, level);
    if (!listing) return keys;

    for (let offset = 0, more = true; more;) {
      const requestedAt = Date.now();
      const data = await this.fetchListingPage(listing, offset, KEYS_PAGE_SIZE, KEYS_ONLY_PARAMS);
      const answeredAt = Date.now();
      const page = parseListedKeys(data);
      const total = totalSizeOf(data);
      if (page.length === 0 && total !== undefined && offset < total) {
        throw new Error(`Plex listed ${offset} of ${total} items on ${listing.path}`);
      }
      for (const key of page) keys.add(key);
      more = hasMoreAfter(data, offset, KEYS_PAGE_SIZE);
      offset += page.length;
      if (more) await restAfterAnswer(requestedAt, answeredAt, REQUEST_REST_MS);
    }
    return keys;
  }

  /**
   * Whether each item's files are still on disk, by version key. Only the
   * metadata endpoint with checkFiles=1 answers this: section listings keep
   * reporting a file until the library trash is emptied.
   */
  async checkFilesExist(ratingKeys: string[]): Promise<Map<string, Map<string, boolean>>> {
    const byRatingKey = new Map<string, Map<string, boolean>>();
    for (let start = 0; start < ratingKeys.length; start += METADATA_BATCH_SIZE) {
      const batch = ratingKeys.slice(start, start + METADATA_BATCH_SIZE);
      try {
        const data = await fetchJson<unknown>(
          `${this.baseUrl}/library/metadata/${batch.join(',')}?checkFiles=1`,
          { headers: this.buildHeaders(), service: 'plex', timeout: 30000 }
        );
        for (const [key, versions] of parseFileExistence(data)) byRatingKey.set(key, versions);
      } catch (err) {
        if (err instanceof HttpClientError && err.statusCode === 404) continue;
        throw err;
      }
    }
    return byRatingKey;
  }

  /**
   * Get all leaf items (episodes) from a library section
   *
   * For TV show libraries, this returns all episodes across all shows.
   * Uses the /library/sections/{id}/allLeaves endpoint.
   *
   * @param libraryId - Library section ID
   * @param options - Pagination options
   * @returns Episodes and total count for pagination tracking
   */
  async getLibraryLeaves(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 100;

    const params = new URLSearchParams({
      includeGuids: '1',
      'X-Plex-Container-Start': String(offset),
      'X-Plex-Container-Size': String(limit),
    });

    const data = await fetchJson<unknown>(
      `${this.baseUrl}/library/sections/${libraryId}/allLeaves?${params}`,
      {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 30000,
      }
    );

    const container = data as { MediaContainer?: { totalSize?: number } };
    const totalCount = container?.MediaContainer?.totalSize ?? 0;

    const items = parseLibraryItemsResponse(data);

    return { items, totalCount };
  }

  /** Get leaf items (episodes/tracks) updated since the given date. */
  async getLibraryLeavesSince(
    libraryId: string,
    since: SyncCursor,
    _options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    return this.listUpdatedSince(sectionLeaves(libraryId), since);
  }

  /**
   * Get all seasons in a TV library section (type=3), with pagination.
   * Separate from getLibraryItems/getLibraryLeaves since Plex has no combined
   * shows+seasons+episodes endpoint.
   */
  async getLibrarySeasons(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    return this.getLibraryItemsOfType(libraryId, SEASON_TYPE, options);
  }

  /** Get seasons updated since the given date. */
  async getLibrarySeasonsSince(
    libraryId: string,
    since: SyncCursor,
    _options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    return this.listUpdatedSince(sectionItems(libraryId, SEASON_TYPE), since);
  }

  /**
   * Get all albums in a music library section (type=9), paged like
   * getLibrarySeasons. Album genres hit the same two-tag list cap as artists.
   */
  async getLibraryAlbums(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const result = await this.getLibraryItemsOfType(libraryId, ALBUM_TYPE, options);
    return { ...result, items: await this.fillTruncatedGenres(result.items) };
  }

  /** Get albums updated since the given date. */
  async getLibraryAlbumsSince(
    libraryId: string,
    since: SyncCursor,
    _options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    return this.listUpdatedSince(sectionItems(libraryId, ALBUM_TYPE), since, { fullGenres: true });
  }

  private async getLibraryItemsOfType(
    libraryId: string,
    type: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const data = await this.fetchListingPage(
      sectionItems(libraryId, type),
      options?.offset ?? 0,
      options?.limit ?? 100,
      { includeGuids: '1' }
    );
    return { items: parseLibraryItemsResponse(data), totalCount: totalSizeOf(data) ?? 0 };
  }

  /**
   * Items updated since the date, newest first. The sort is what keeps this right on a server
   * that ignores the filter: the walk ends at the first item older than the date. Genres are
   * filled page by page, so those lookups are rested after too.
   */
  private async listUpdatedSince(
    listing: SectionListing,
    since: SyncCursor,
    options?: { fullGenres?: boolean }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const date = cursorDate(since);
    const sinceUnix = Math.floor(date.getTime() / 1000);
    const changed: MediaLibraryItem[] = [];
    const params = { includeGuids: '1', sort: 'updatedAt:desc', ...updatedSince(date) };
    for (let offset = 0; ;) {
      if (offset >= SINCE_PAGE_SIZE * SINCE_MAX_PAGES) {
        throw new FullSyncRequiredError(`More than ${offset} items changed on ${listing.path}`);
      }
      const requestedAt = Date.now();
      const data = await this.fetchListingPage(listing, offset, SINCE_PAGE_SIZE, params);
      const page = parseLibraryItemsResponse(data);
      const fresh = page.filter(
        (item) => item.updatedAt && Math.floor(item.updatedAt.getTime() / 1000) >= sinceUnix
      );
      changed.push(...(options?.fullGenres ? await this.fillTruncatedGenres(fresh) : fresh));

      if (fresh.length < page.length || !hasMoreAfter(data, offset, SINCE_PAGE_SIZE)) break;
      offset += rowsOn(data);
      await restAfterAnswer(requestedAt, Date.now(), REQUEST_REST_MS);
    }
    return { items: changed, totalCount: changed.length };
  }

  /**
   * One page of a section listing. The paging goes in headers: on a request narrowed to a type
   * Plex ignores it in the query string and returns everything.
   */
  private fetchListingPage(
    listing: SectionListing,
    offset: number,
    limit: number,
    params: Record<string, string> = {}
  ): Promise<unknown> {
    const query = new URLSearchParams({ ...params, ...listing.params });
    const suffix = query.size > 0 ? `?${query}` : '';
    return fetchJson<unknown>(`${this.baseUrl}${listing.path}${suffix}`, {
      headers: {
        ...this.buildHeaders(),
        'X-Plex-Container-Start': String(offset),
        'X-Plex-Container-Size': String(limit),
      },
      service: 'plex',
      timeout: 30000,
    });
  }

  // ==========================================================================
  // IMediaServerClientWithHistory Implementation
  // ==========================================================================

  /**
   * Get watch history from server
   */
  async getWatchHistory(options?: {
    userId?: string;
    limit?: number;
  }): Promise<MediaWatchHistoryItem[]> {
    const limit = options?.limit ?? 100;
    const uri = `/status/sessions/history/all?X-Plex-Container-Start=0&X-Plex-Container-Size=${limit}`;

    const data = await fetchJson<unknown>(`${this.baseUrl}${uri}`, {
      headers: this.buildHeaders(),
      service: 'plex',
    });

    return parseWatchHistoryResponse(data);
  }

  // ==========================================================================
  // Session Control
  // ==========================================================================

  /**
   * Terminate a playback session
   *
   * Requires Plex Pass subscription on the server.
   *
   * @param sessionId - The Session.id from the sessions API (NOT sessionKey!)
   * @param reason - Optional message displayed to the user in their client
   * @returns true if successful, throws on error
   *
   * @example
   * await client.terminateSession('abc123xyz', 'Concurrent stream limit exceeded');
   */
  async terminateSession(sessionId: string, reason?: string): Promise<boolean> {
    const params = new URLSearchParams({ sessionId });
    if (reason) {
      params.set('reason', reason);
    }

    const response = await fetch(`${this.baseUrl}/status/sessions/terminate?${params}`, {
      method: 'POST',
      headers: this.buildHeaders(),
      // Bounds the call so an unresponsive PMS can't wedge the kill worker.
      signal: AbortSignal.timeout(10000),
    });

    if (!response.ok) {
      if (response.status === 401) {
        throw new Error('Plex Pass subscription required for stream termination');
      }
      if (response.status === 403) {
        throw new Error('Invalid or empty session ID');
      }
      if (response.status === 404) {
        throw new Error('Session not found (may have already ended)');
      }
      throw new Error(`Failed to terminate session: ${response.status} ${response.statusText}`);
    }

    return true;
  }

  // ==========================================================================
  // Server Resource Statistics (Undocumented Endpoint)
  // ==========================================================================

  /**
   * Get server resource statistics (CPU, RAM utilization)
   *
   * Uses the undocumented /statistics/resources endpoint.
   * Returns ~27 data points covering ~2.5 minutes of history at 6-second intervals.
   *
   * @param timespan - Interval between data points in seconds (default: 6)
   * @returns Array of resource data points, sorted newest first
   */
  async getServerStatistics(timespan: number = 6): Promise<PlexStatisticsDataPoint[]> {
    const url = `${this.baseUrl}/statistics/resources?timespan=${timespan}`;

    try {
      const data = await fetchJson<unknown>(url, {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 10000,
      });

      return parseStatisticsResourcesResponse(data);
    } catch {
      // Requires Plex Pass — silently return empty when unavailable
      return [];
    }
  }

  /**
   * Get server bandwidth statistics (Local/Remote traffic)
   *
   * Uses the undocumented /statistics/bandwidth endpoint.
   * Returns aggregated per-second points plus per-account/device samples.
   *
   * @param timespan - Plex API timespan parameter (default: 6)
   * @param since - Only rows from this second on, by the server's own clock
   * @returns Bandwidth stats, series sorted newest first
   */
  async getServerBandwidth(timespan: number = 6, since?: number): Promise<PlexBandwidthStats> {
    // Plex reads `at>` as the name: with the `=` encoded as well it answers 400
    const from = since === undefined ? '' : `&at%3E=${since}`;
    const url = `${this.baseUrl}/statistics/bandwidth?timespan=${timespan}${from}`;

    try {
      const data = await fetchJson<unknown>(url, {
        headers: this.buildHeaders(),
        service: 'plex',
        timeout: 10000,
      });

      return parseStatisticsBandwidthResponse(data);
    } catch {
      // Requires Plex Pass — silently return empty when unavailable
      return { points: [], samples: [], accounts: [], devices: [] };
    }
  }

  // ==========================================================================
  // Static Methods - Plex.tv API Operations
  // ==========================================================================

  /**
   * Initiate OAuth flow for Plex authentication
   * Returns a PIN ID and auth URL for user to authorize
   * @param forwardUrl - URL to redirect to after auth (for popup auto-close)
   */
  static async initiateOAuth(forwardUrl?: string): Promise<{ pinId: string; authUrl: string }> {
    const headers = plexHeaders();

    const data = await fetchJson<{ id: number; code: string }>(`${PLEX_TV_BASE}/api/v2/pins`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ strong: 'true' }),
      service: 'plex.tv',
    });

    // Must match the identifier the PIN was created under above, or plex.tv
    // binds the authorisation to a different device and polling never resolves.
    const params = new URLSearchParams({
      clientID: getPlexClientIdentifier(),
      code: data.code,
      'context[device][product]': 'Tracearr',
    });

    if (forwardUrl) {
      params.set('forwardUrl', forwardUrl);
    }

    const authUrl = `https://app.plex.tv/auth#?${params.toString()}`;

    return {
      pinId: String(data.id),
      authUrl,
    };
  }

  /**
   * Check if OAuth PIN has been authorized
   * Returns auth result if authorized, null if still pending
   *
   * Also detects Plex's 2025 "strong" PIN variant, which returns a
   * server-refreshable JWT instead of a long-lived legacy token. The exact
   * response shape for that variant was not confirmed against Plex's
   * authentication docs at implementation time (see forums.plex.tv
   * "Authenticating with Plex", thread 609370), so `parseStrongJwtPin` is a
   * conservative capability check: initiateOAuth does not request the
   * JWK-based strong flow, so real responses never match this shape and
   * this always falls back to the legacy `authToken` path below.
   */
  static async checkOAuthPin(pinId: string): Promise<{
    id: string;
    username: string;
    email: string;
    thumb: string;
    token: string;
    tokenKind: 'jwt' | 'legacy';
    refreshToken: string | null;
    expiresAt: Date | null;
  } | null> {
    const headers = plexHeaders();

    const pin = await fetchJson<StrongPinResponse>(`${PLEX_TV_BASE}/api/v2/pins/${pinId}`, {
      headers,
      service: 'plex.tv',
    });

    const strong = parseStrongJwtPin(pin);
    const token = strong?.accessToken ?? pin.authToken;

    if (!token) {
      return null;
    }

    // Fetch user info with the token
    const user = await fetchJson<Record<string, unknown>>(`${PLEX_TV_BASE}/api/v2/user`, {
      headers: plexHeaders(token),
      service: 'plex.tv',
    });

    return {
      id: String(user.id ?? ''),
      username: String(user.username ?? ''),
      email: String(user.email ?? ''),
      thumb: String(user.thumb ?? ''),
      token,
      tokenKind: strong ? 'jwt' : 'legacy',
      refreshToken: strong?.refreshToken ?? null,
      expiresAt: strong?.expiresAt ?? null,
    };
  }

  /**
   * Refresh a strong-PIN JWT access token server-side.
   *
   * Speculative like `parseStrongJwtPin` above: the refresh request/response
   * shape is unconfirmed, so any unexpected response degrades to `null`
   * rather than throwing. Callers must leave the existing token in place on
   * a `null` result - refresh failures never lock a user out.
   */
  static async refreshStrongToken(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresAt: Date;
  } | null> {
    try {
      const data = await fetchJson<StrongJwtPayload>('https://clients.plex.tv/api/v2/auth/token', {
        method: 'POST',
        headers: {
          ...plexHeaders(),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ refresh_token: refreshToken }),
        service: 'plex.tv',
      });

      // Some refresh flows don't rotate the refresh token on every call -
      // fall back to the one we sent if the response doesn't include a new one.
      const strong = parseStrongJwtPin({
        ...data,
        refreshToken: data.refreshToken ?? refreshToken,
      });
      if (!strong) {
        return null;
      }

      return {
        accessToken: strong.accessToken,
        refreshToken: strong.refreshToken,
        expiresAt: strong.expiresAt,
      };
    } catch {
      return null;
    }
  }

  /**
   * Error types for server admin verification
   */
  static readonly AdminVerifyError = {
    CONNECTION_FAILED: 'CONNECTION_FAILED',
    NOT_ADMIN: 'NOT_ADMIN',
  } as const;

  /**
   * Verify if token has admin access to a Plex server.
   *
   * @throws Error with code 'CONNECTION_FAILED' if server is unreachable
   * @throws Error with code 'NOT_ADMIN' if user doesn't have admin access
   */
  static async verifyServerAdmin(
    token: string,
    serverUrl: string
  ): Promise<{ success: true } | { success: false; code: string; message: string }> {
    const url = serverUrl.replace(/\/$/, '');

    const refusal = probeRefusal(url);
    if (refusal) {
      return {
        success: false,
        code: PlexClient.AdminVerifyError.CONNECTION_FAILED,
        message: refusal,
      };
    }

    const headers = plexHeaders(token);

    // First verify basic server connectivity
    try {
      await fetchJson<unknown>(`${url}/`, {
        headers,
        service: 'plex',
        timeout: 10000,
      });
    } catch (error) {
      // Connection failed - server unreachable, timeout, SSL error, etc.
      const message = error instanceof Error ? error.message : 'Unable to connect to server';

      return {
        success: false,
        code: PlexClient.AdminVerifyError.CONNECTION_FAILED,
        message: `Cannot reach Plex server at ${url}. ${message}`,
      };
    }

    // Then verify admin access by fetching accounts (admin-only endpoint)
    try {
      await fetchJson<unknown>(`${url}/accounts`, {
        headers,
        service: 'plex',
        timeout: 10000,
      });
    } catch {
      // Server is reachable but user doesn't have admin access
      return {
        success: false,
        code: PlexClient.AdminVerifyError.NOT_ADMIN,
        message: 'You must be an admin on this Plex server',
      };
    }

    return { success: true };
  }

  /**
   * Get user's owned Plex servers from plex.tv
   */
  static async getServers(token: string): Promise<PlexServerResource[]> {
    const data = await fetchJson<unknown>(
      `${PLEX_TV_BASE}/api/v2/resources?includeHttps=1&includeRelay=0`,
      {
        headers: plexHeaders(token),
        service: 'plex.tv',
      }
    );

    return parseServerResourcesResponse(data, token);
  }

  /**
   * Get owner account info from plex.tv
   */
  static async getAccountInfo(token: string): Promise<MediaUser> {
    const user = await fetchJson<Record<string, unknown>>(`${PLEX_TV_BASE}/api/v2/user`, {
      headers: plexHeaders(token),
      service: 'plex.tv',
    });

    // No library list: the owner opens every library
    return parsePlexTvUser({ ...user, isAdmin: true });
  }

  /**
   * Get all shared users from plex.tv (XML endpoint)
   */
  static async getFriends(token: string): Promise<MediaUser[]> {
    const headers = {
      ...plexHeaders(token),
      Accept: 'application/xml',
    };

    const xml = await fetchText(`${PLEX_TV_BASE}/api/users`, {
      headers,
      service: 'plex.tv',
    });

    return parseXmlUsersResponse(xml);
  }

  /**
   * Get shared server info (server_token and shared_libraries per user)
   */
  static async getSharedServerUsers(
    token: string,
    machineIdentifier: string
  ): Promise<Map<string, { serverToken: string; sharedLibraries?: string[] }>> {
    const headers = {
      ...plexHeaders(token),
      Accept: 'application/xml',
    };

    // Throws rather than returning an empty map: user sync marks every account
    // missing from the result as removed, so an empty map would remove them all.
    const xml = await fetchText(`${PLEX_TV_BASE}/api/servers/${machineIdentifier}/shared_servers`, {
      headers,
      service: 'plex.tv',
    });

    return parseSharedServersXml(xml);
  }

  /**
   * Get all users with access to a specific server
   * Combines /api/users + /api/servers/{id}/shared_servers
   */
  static async getAllUsersWithLibraries(
    token: string,
    machineIdentifier: string
  ): Promise<MediaUser[]> {
    const [owner, allFriends, sharedServerMap] = await Promise.all([
      PlexClient.getAccountInfo(token),
      PlexClient.getFriends(token),
      PlexClient.getSharedServerUsers(token, machineIdentifier),
    ]);

    // Enrich friends with shared_libraries from shared_servers
    // Only include users who have access to THIS server
    const usersWithAccess = allFriends
      .filter((friend) => sharedServerMap.has(friend.id))
      .map((friend) => ({
        ...friend,
        sharedLibraries: sharedServerMap.get(friend.id)?.sharedLibraries,
      }));

    // Owner always has access to all libraries
    return [owner, ...usersWithAccess];
  }
}

/** Shape of a GET /api/v2/pins/:id response, legacy fields plus speculative strong-JWT fields */
interface StrongPinResponse extends StrongJwtPayload {
  authToken: string | null;
}

/** Speculative strong-PIN JWT fields; unconfirmed against Plex's docs (see checkOAuthPin) */
interface StrongJwtPayload {
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
}

/**
 * Capability check for the strong-PIN JWT variant. Returns null (legacy
 * fallback) unless all three JWT fields are present and well-formed - a
 * partial or malformed payload is treated the same as "not the JWT variant".
 */
function parseStrongJwtPin(
  payload: StrongJwtPayload
): { accessToken: string; refreshToken: string; expiresAt: Date } | null {
  const { accessToken, refreshToken, expiresIn } = payload;

  if (
    typeof accessToken !== 'string' ||
    !accessToken ||
    typeof refreshToken !== 'string' ||
    !refreshToken ||
    typeof expiresIn !== 'number' ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return null;
  }

  return {
    accessToken,
    refreshToken,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
}
