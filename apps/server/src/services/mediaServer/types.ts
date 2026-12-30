/**
 * Media Server Integration Types
 *
 * Common interfaces for Plex and Jellyfin media server integrations.
 * Enables code reuse across different media server implementations.
 */

import {
  assertNever,
  type PlayerDetails,
  type ServerType,
  type SourceVideoDetails,
  type SourceAudioDetails,
  type StreamVideoDetails,
  type StreamAudioDetails,
  type TranscodeInfo,
  type SubtitleInfo,
} from '@tracearr/shared';
import type { MappedRequest } from '../requests/mapping.js';

// ============================================================================
// Session Types
// ============================================================================

/**
 * Unified session representation across media servers
 * Contains common fields needed for session tracking and display
 */
export interface MediaSession {
  /** Unique session identifier from media server */
  sessionKey: string;

  /** Media item identifier (ratingKey for Plex, itemId for Jellyfin) */
  mediaId: string;

  /**
   * Identifier of the file/version being played (Plex Media.id, JF/Emby
   * PlayState.MediaSourceId). Server-scoped, unstable across library rebuilds.
   */
  serverVersionKey?: string;

  /** User information */
  user: {
    id: string;
    username: string;
    thumb?: string;
    /** The profile that plays, where one account holds several (tofa, Silo) */
    profileName?: string;
    /** The server's id for that profile */
    profileId?: string;
  };

  /** Media metadata */
  media: {
    title: string;
    type: 'movie' | 'episode' | 'track' | 'live' | 'photo' | 'trailer' | 'unknown';
    /** Duration in milliseconds */
    durationMs: number;
    /** Release year */
    year?: number;
    /** Poster/thumbnail path */
    thumbPath?: string;
  };

  /** Episode-specific metadata (only present for episodes) */
  episode?: {
    showTitle: string;
    showId?: string;
    /**
     * Season 0 (Specials) and episode 0 are valid values, distinct from a
     * genuinely missing/unavailable number (null) - never coerce one into the other.
     */
    seasonNumber: number | null;
    episodeNumber: number | null;
    /** Season name (e.g., "Season 1") */
    seasonName?: string;
    /** Show poster path */
    showThumbPath?: string;
  };

  /** Live TV-specific metadata (only present for live TV streams) */
  live?: {
    /** Channel name (e.g., "HBO", "ESPN") */
    channelTitle: string;
    /** Channel number or identifier */
    channelIdentifier?: string;
    /** Channel logo/thumbnail path */
    channelThumb?: string;
  };

  /** Music track metadata (only present for tracks) */
  music?: {
    /** Artist name (undefined if unknown) */
    artistName?: string;
    /** Album name */
    albumName?: string;
    /** Track number in album */
    trackNumber?: number;
    /** Disc number for multi-disc albums */
    discNumber?: number;
    /** Album artwork path (fallback when track has no artwork) */
    albumThumbPath?: string;
  };

  /** Playback state */
  playback: {
    state: 'playing' | 'paused' | 'buffering';
    /** Current position in milliseconds */
    positionMs: number;
    /** Progress percentage (0-100) */
    progressPercent: number;
  };

  /** Player/device information */
  player: {
    /** Friendly device name */
    name: string;
    /** Unique device identifier */
    deviceId: string;
    /** Product/app name (e.g., "Plex for iOS") */
    product?: string;
    /** Device type (e.g., "iPhone") */
    device?: string;
    /** Platform (e.g., "iOS") */
    platform?: string;
    /** App version as the server reports it */
    version?: string;
    /** Connection facts the server sent; each is undefined where it sent none */
    details?: PlayerDetails;
  };

  /** Network information */
  network: {
    /** Client IP address (prefer public IP for geo) */
    ipAddress: string;
    /** Whether client is on local network */
    isLocal: boolean;
    /** The client reached the server through its relay, which hides the client's address */
    relayed?: boolean;
  };

  /** Stream quality information */
  quality: {
    /** Bitrate in kbps */
    bitrate: number;
    /** Whether stream is being transcoded (video or audio) */
    isTranscode: boolean;
    /** Video decision: 'directplay' | 'copy' | 'transcode' */
    videoDecision: string;
    /** Audio decision: 'directplay' | 'copy' | 'transcode' */
    audioDecision: string;
    /** Video resolution (e.g., "4k", "1080", "720", "480", "sd") */
    videoResolution?: string;
    /** Video width in pixels (preferred for resolution calculation - handles widescreen) */
    videoWidth?: number;
    /** Video height in pixels (fallback for resolution calculation) */
    videoHeight?: number;

    // ============ Source Media Details (Original file) ============
    /** Source video codec (H264, HEVC, VP9, AV1) */
    sourceVideoCodec?: string;
    /** Source audio codec (TrueHD, DTS-HD MA, AAC, FLAC) */
    sourceAudioCodec?: string;
    /** Source audio channel count (2, 6, 8) */
    sourceAudioChannels?: number;
    /** Source video details (JSONB) */
    sourceVideoDetails?: SourceVideoDetails;
    /** Source audio details (JSONB) */
    sourceAudioDetails?: SourceAudioDetails;

    // ============ Stream Output Details (Delivered to client) ============
    /** Stream video codec after transcode */
    streamVideoCodec?: string;
    /** Stream audio codec after transcode */
    streamAudioCodec?: string;
    /** Stream video details (JSONB) */
    streamVideoDetails?: StreamVideoDetails;
    /** Stream audio details (JSONB) */
    streamAudioDetails?: StreamAudioDetails;

    // ============ Transcode & Subtitle Info ============
    /** Transcode processing details (JSONB) */
    transcodeInfo?: TranscodeInfo;
    /** Subtitle stream details (JSONB) */
    subtitleInfo?: SubtitleInfo;
  };

  /**
   * Jellyfin-specific: When the current pause started (from API).
   * More accurate than tracking pause transitions via polling.
   * Plex doesn't provide this field.
   */
  lastPausedDate?: Date;

  /**
   * Plex Session.id - required for termination API (different from sessionKey!)
   * For Jellyfin/Emby, this is the same as sessionKey so can be omitted.
   */
  plexSessionId?: string;
}

// ============================================================================
// User Types
// ============================================================================

/**
 * Unified user representation across media servers
 */
export interface MediaUser {
  /** User ID from media server */
  id: string;
  /** Display name */
  username: string;
  /** Email address (may be empty for local accounts) */
  email?: string;
  /** Avatar/profile image URL; null when the server says the user has none */
  thumb?: string | null;
  /** The server could not read pictures this time, so the stored one stays */
  picturesUnread?: boolean;
  /** Whether user is an administrator */
  isAdmin: boolean;
  /** Whether user account is disabled */
  isDisabled?: boolean;
  /** Plex-specific: whether this is a home/managed user */
  isHomeUser?: boolean;
  /** Library ids the account can open; undefined when it sees every library */
  sharedLibraries?: string[];
  /** Last login timestamp */
  lastLoginAt?: Date;
  /** Last activity timestamp */
  lastActivityAt?: Date;
  /** When the user joined or was added to the media server (Plex and Silo report it) */
  joinedAt?: Date;
  /** tofa only: the cloud account that signs in as this user, null when none may */
  cloudIdentityId?: string | null;
}

/** One of the profiles a server account plays under; a flag is null where the server does not say */
export interface MediaProfile {
  /** The server's profile id */
  id: string;
  name: string;
  thumb: string | null;
  isPrimary: boolean | null;
  isChild: boolean | null;
}

// ============================================================================
// Library Types
// ============================================================================

/**
 * Unified library representation across media servers
 */
export interface MediaLibrary {
  /** Library identifier */
  id: string;
  /** Emby: folder Guid, the form Emby user policies list enabled folders in */
  guid?: string;
  /** Library display name */
  name: string;
  /** Library type (movies, shows, music, photos, etc.) */
  type: string;
  /** Plex: agent identifier */
  agent?: string;
  /** Plex: scanner identifier */
  scanner?: string;
  /** Jellyfin: file system locations */
  locations?: string[];
}

// ============================================================================
// Library Item Types
// ============================================================================

/** What a download pulled from the server, as far as the server reports it */
export interface DeliveredFile {
  bytes: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  container: string | null;
  bitrateKbps: number | null;
  /** WIDTHxHEIGHT; only an Emby sync item states it */
  resolution: string | null;
}

export interface DownloadSourceRequest {
  /** The server's item id (Plex ratingKey, Jellyfin/Emby ItemId) */
  itemKey: string | null;
  /** The file: Plex Context.partID, tofa media_file_id */
  partId: string | null;
  /** Set when the signal names its device: Plex clientIdentifier, Emby sync TargetId, tofa device_id */
  deviceId: string | null;
  /** The account's externalId */
  userId: string | null;
  /** Client and device names the server logged with the download */
  app: string | null;
  device: string | null;
}

export interface DownloadSourceDescription {
  /** The source file; key is our serverVersionKey */
  version: {
    key: string;
    size: number | null;
    container: string | null;
    videoResolution: string | null;
    videoCodec: string | null;
    videoDynamicRange: string | null;
  } | null;
  /** What left the server when nothing converted it */
  delivered: DeliveredFile | null;
  /** Named as the sessions table names them */
  device: {
    deviceId: string | null;
    playerName: string | null;
    product: string | null;
    platform: string | null;
  };
  ipAddress: string | null;
}

/**
 * One physical file of a library item (a Plex Media child or a JF/Emby
 * MediaSource). Multi-part files collapse into fileSize + partCount.
 */
export interface MediaItemVersion {
  /** Plex Media.id / JF MediaSource.Id / Emby mediasource_{id}, as reported */
  serverVersionKey: string;
  videoResolution?: string;
  videoCodec?: string;
  videoDynamicRange?: string;
  audioCodec?: string;
  audioChannels?: number;
  audioAtmos?: boolean;
  editionTitle?: string;
  container?: string;
  /** kbps */
  bitrate?: number;
  /** SUM of this version's Parts, bytes */
  fileSize?: number;
  partCount: number;
  filePath?: string;
}

/**
 * Unified library item representation across media servers
 *
 * Used for library scanning and snapshot generation. Contains both
 * metadata and quality information needed for library statistics.
 */
export interface MediaLibraryItem {
  // === Core Identification ===

  /** Server-specific ID (Plex ratingKey, Jellyfin/Emby Id) */
  ratingKey: string;

  /** Item title */
  title: string;

  /** Content type */
  mediaType: 'movie' | 'show' | 'season' | 'episode' | 'artist' | 'album' | 'track' | 'photo';

  /** Release year (optional) */
  year?: number;

  /** When item was added to library */
  addedAt: Date;

  /** When item was last updated/modified on the server (Plex only) */
  updatedAt?: Date;

  // === Quality Fields (all optional) ===

  /** Video resolution string ('4k', '1080p', '720p', 'sd') */
  videoResolution?: string;

  /** Video codec (HEVC, H264, VP9, AV1, etc.) */
  videoCodec?: string;

  /** Normalized dynamic range token (see @tracearr/shared normalizeDynamicRange),
   * e.g. 'sdr', 'hdr10', 'dolby vision'. */
  videoDynamicRange?: string;

  /** Audio codec (TrueHD, DTS-HD MA, AAC, FLAC, etc.) */
  audioCodec?: string;

  /** Audio channel count (2, 6, 8) */
  audioChannels?: number;

  /** File size in bytes (SUM across versions) */
  fileSize?: number;

  /** Container format (mkv, mp4, avi, etc.) */
  container?: string;

  /**
   * Every physical file of this item, one entry per Plex Media child /
   * JF-Emby MediaSource. Empty for containers (shows, seasons, albums).
   * The flat quality fields above are rollups over this list.
   */
  versions?: MediaItemVersion[];

  /** Hash over the sorted version tuples; drives sync change detection */
  versionsFingerprint?: string;

  // === External ID Fields (filled by Phase 3 enrichment or from server data) ===

  /** IMDB ID (e.g., "tt1234567") */
  imdbId?: string;

  /** TMDB numeric ID */
  tmdbId?: number;

  /** TVDB numeric ID */
  tvdbId?: number;

  /** MusicBrainz ID (track/album/artist only) */
  musicBrainzId?: string;

  /** Normalized plex://movie/<id> or plex://episode/<id> guid (Plex only, see normalizePlexGuid) */
  plexGuid?: string | null;

  /** Genre names */
  genres?: string[];

  /** The full genre list could not be read, so `genres` is the listing's cut-down one. */
  genresTruncated?: boolean;

  /** Poster/thumbnail path, relative to the media server (browsing UI) */
  thumbPath?: string;

  // === Hierarchy Fields (for episodes and tracks) ===
  // Uses Plex-style naming: grandparent (show/artist), parent (season/album)
  // For episodes: grandparent=show, parent=season
  // For tracks: grandparent=artist, parent=album

  /** Grandparent title (show name for episodes, artist name for tracks) */
  grandparentTitle?: string;

  /** Grandparent rating key (show ID for episodes, artist ID for tracks) */
  grandparentRatingKey?: string;

  /** Parent title (season name for episodes, album name for tracks) */
  parentTitle?: string;

  /** Parent rating key (season ID for episodes, album ID for tracks) */
  parentRatingKey?: string;

  /** Parent index (season number for episodes, unused for tracks) */
  parentIndex?: number;

  /** Item index (episode number for episodes, track number for tracks) */
  itemIndex?: number;

  // === Debug Field ===

  /** File path (debug only - NEVER use for matching across servers) */
  filePath?: string;
}

// ============================================================================
// Watch History Types
// ============================================================================

/**
 * Unified watch history item representation
 */
export interface MediaWatchHistoryItem {
  /** Media item identifier */
  mediaId: string;
  /** Item title */
  title: string;
  /** Media type */
  type: 'movie' | 'episode' | 'track' | 'live' | 'photo' | 'trailer' | 'unknown';
  /** When item was last watched (Unix timestamp or ISO string) */
  watchedAt: number | string;
  /** User ID who watched (if available) */
  userId?: string;
  /** Episode-specific metadata */
  episode?: {
    showTitle: string;
    seasonNumber?: number;
    episodeNumber?: number;
  };
  /** Play count (Jellyfin-specific) */
  playCount?: number;
}

// ============================================================================
// Media Server Client Interface
// ============================================================================

/** A Jellyfin or Emby user token, as the server reported it at sign-in */
export interface MediaServerAuth {
  externalId: string;
  token: string;
}

/**
 * Configuration for creating a media server client
 */
export interface MediaServerConfig {
  /** Server URL (without trailing slash) */
  url: string;
  /** Authentication token (encrypted) */
  token: string;
  /** Server ID (for logging and reference) */
  id?: string;
  /** Server name (for logging) */
  name?: string;
}

/** A client's answer for a step its server does not need. */
export const NOT_NEEDED = Symbol('not needed');
export type NotNeeded = typeof NOT_NEEDED;

/**
 * Where an incremental library read picks up. Plex, Jellyfin and Emby list what changed after
 * a date; tofa numbers every library change and lists those after a revision.
 */
export type SyncCursor = { kind: 'date'; since: Date } | { kind: 'revision'; since: number };

/**
 * What a server that numbers its changes reports beyond the changed items. A server that lists
 * changes after a date reports no deletions; a full scan finds those.
 */
export interface LibraryChangeFeed {
  /** Items deleted since the cursor; their seasons and episodes go with them */
  deletedIds: string[];
  /** Items listed with every child they still have, so a stored child not listed is gone */
  wholeIds: string[];
  /** The revision the next incremental read picks up from */
  revision: number;
}

/** A server's own requests, mapped, or its answer that requests are turned off there */
export type ServerRequests =
  | {
      requestsOn: true;
      version: string | null;
      requests: MappedRequest[];
      /** Requests the server listed in a state Tracearr cannot map; their stored rows stay as they are */
      unmappedIds?: string[];
    }
  | { requestsOn: false; version: string | null };

/**
 * The levels a library's rows sit on, parents first: movies, shows or artists; seasons or
 * albums; episodes or tracks.
 */
export const LIBRARY_LEVELS = ['items', 'containers', 'leaves'] as const;
export type LibraryLevel = (typeof LIBRARY_LEVELS)[number];
export type LibraryCounts = Record<LibraryLevel, number>;

/** Only a full scan can bring the library up to date, for the reason in the message */
export class FullSyncRequiredError extends Error {}

/** Past this fraction of a library changed, a full scan replaces the incremental sync */
export const INCREMENTAL_CAP_RATIO = 0.3;

/** The date a cursor for a server that lists changes by date picks up from */
export function cursorDate(cursor: SyncCursor): Date {
  switch (cursor.kind) {
    case 'date':
      return cursor.since;
    case 'revision':
      throw new Error('This server lists library changes by date, not by revision');
    default:
      return assertNever(cursor);
  }
}

/**
 * Common interface for media server clients
 *
 * Both PlexClient and JellyfinClient implement this interface,
 * enabling polymorphic usage in the poller, sync, and other services.
 *
 * @example
 * const client = createMediaServerClient(server.type, { url, token });
 * const sessions = await client.getSessions();
 * const users = await client.getUsers();
 */
export interface IMediaServerClient {
  /** The type of media server this client connects to */
  readonly serverType: ServerType;

  /**
   * Get all active playback sessions. sessionKey narrows the result to one
   * session; Plex filters before its per-transcode metadata fetches.
   */
  getSessions(sessionKey?: string): Promise<MediaSession[]>;

  /**
   * Get all users with access to this server
   */
  getUsers(): Promise<MediaUser[]>;

  /**
   * The profiles an account plays under, by the account's id on the server. Servers whose
   * accounts have no profiles answer NOT_NEEDED.
   */
  getAccountProfiles(accountExternalId: string): Promise<MediaProfile[] | NotNeeded>;

  /**
   * Get all libraries on this server
   */
  getLibraries(): Promise<MediaLibrary[]>;

  /**
   * Test connection to the server
   * @returns true if connection successful, false otherwise
   */
  testConnection(): Promise<boolean>;

  /**
   * The server's own identifier, as its web client addresses it. Distinct from
   * the Tracearr `servers.id` row uuid.
   */
  getServerIdentity(): Promise<string | null>;

  /** The version the server reports for itself, unnormalized (Plex carries a build hash). */
  getSoftwareVersion(): Promise<string | null>;

  /**
   * The file and client behind a download. Best effort per lookup: a failed
   * request leaves its fields null and keeps the rest.
   */
  describeDownloadSource(request: DownloadSourceRequest): Promise<DownloadSourceDescription>;

  /**
   * Terminate a playback session
   *
   * @param sessionId - The session ID to terminate (use terminationId from MediaSession)
   * @param reason - Optional message to display to user before termination
   * @returns true if successful
   * @throws Error if termination fails
   */
  terminateSession(sessionId: string, reason?: string): Promise<boolean>;

  /**
   * Get all items in a library with pagination support
   *
   * Used for library scanning and snapshot generation. Returns items
   * with quality metadata and external IDs when available.
   *
   * @param libraryId - The library identifier
   * @param options - Pagination options; libraryType lets the client narrow the
   *   listing to the item types that library holds. countOnly asks for totalCount alone: it is
   *   right, but items may be empty whatever the library holds and rawCount says nothing. A
   *   client with no cheaper way to count ignores it and answers as it does without.
   * @returns Promise with items array and total count for pagination. rawCount, when
   *   present, is the page's item count before any client-side filtering (e.g. extras) -
   *   callers should use it instead of items.length to decide whether pagination is
   *   exhausted, since a page can filter down to zero parsed items while the server
   *   page itself was full.
   */
  getLibraryItems(
    libraryId: string,
    options?: {
      offset?: number;
      limit?: number;
      libraryType?: string;
      countOnly?: boolean;
    }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number; rawCount?: number }>;

  /**
   * Which of the given rating keys the server still has as items of this
   * library. The full scan uses it to confirm that an item missing from the
   * listing is gone before tombstoning it. tofa cannot look up an episode or
   * season by id, so it is asked only about keys a complete listing of the
   * library left out.
   */
  findExistingRatingKeys(
    ratingKeys: string[],
    library: { id: string; type: string }
  ): Promise<Set<string>>;

  /**
   * How many items the library holds at each level, or how many of them changed since the
   * cursor, without downloading any. A sync of a server that answers compares these with its
   * own rows and reads only what differs. NOT_NEEDED from a server whose changes and removals
   * the sync finds another way, and for a cursor the server cannot count by.
   */
  countLibrary(
    library: { id: string; type: string },
    since?: SyncCursor
  ): Promise<LibraryCounts | NotNeeded>;

  /**
   * The rating key of every item countLibrary counts at the level.
   * @throws when the server stops short of a total it states
   */
  listRatingKeys(
    library: { id: string; type: string },
    level: LibraryLevel
  ): Promise<Set<string> | NotNeeded>;

  /** The items with these rating keys as a library listing returns them; a key the server no longer has is left out. */
  getItemsByRatingKey(ratingKeys: string[]): Promise<MediaLibraryItem[] | NotNeeded>;

  /**
   * Get all leaf items (episodes) from a library with pagination support
   *
   * For TV show libraries, returns all episodes across all shows.
   *
   * @param libraryId - The library identifier
   * @param options - Pagination options
   * @returns Promise with episode items and total count. See getLibraryItems for
   *   the rawCount caveat.
   */
  getLibraryLeaves(
    libraryId: string,
    options?: {
      offset?: number;
      limit?: number;
    }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number; rawCount?: number }>;

  /**
   * Get items added or changed since the cursor. Used for incremental sync.
   *
   * @param libraryId - The library identifier
   * @param since - Only return items added or modified after this point
   * @param options - Pagination options
   * @returns The changed items; totalCount counts each changed entry once, so a show whose
   *   seasons and episodes come with it counts one. feed carries the deletions and the next
   *   revision from a server that numbers its changes, and is NOT_NEEDED from one that lists
   *   changes by date.
   * @throws FullSyncRequiredError when the server no longer holds every change since the cursor
   */
  getLibraryItemsSince(
    libraryId: string,
    since: SyncCursor,
    options?: { offset?: number; limit?: number; libraryType?: string }
  ): Promise<{
    items: MediaLibraryItem[];
    totalCount: number;
    feed: LibraryChangeFeed | NotNeeded;
  }>;

  /**
   * Get leaf items (episodes/tracks) added or changed since the cursor. tofa lists a changed
   * show's episodes with the show from getLibraryItemsSince, so it answers NOT_NEEDED.
   *
   * @param libraryId - The library identifier
   * @param since - Only return items added or modified after this point
   * @param options - Pagination options
   * @returns Promise with items array and total count for pagination
   */
  getLibraryLeavesSince(
    libraryId: string,
    since: SyncCursor,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number } | NotNeeded>;

  /**
   * The revision of the server's latest library change, which a full scan reads before it lists
   * anything and stores for the next incremental read. A server that lists changes by date
   * answers NOT_NEEDED: the sync takes the date when it saves.
   */
  getLibraryRevision(): Promise<number | NotNeeded>;

  /**
   * Get all seasons for a library with pagination support. JF/Emby return
   * season items through getLibraryLeaves/getLibraryLeavesSince instead, so
   * they answer NOT_NEEDED.
   *
   * @param libraryId - The library identifier
   * @param options - Pagination options
   * @returns Promise with season items and total count
   */
  getLibrarySeasons(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number; rawCount?: number } | NotNeeded>;

  /**
   * Get seasons added or changed since the cursor. Counterpart to
   * getLibrarySeasons; see that method's doc for why JF/Emby answer NOT_NEEDED.
   *
   * @param libraryId - The library identifier
   * @param since - Only return seasons added or modified after this point
   * @param options - Pagination options
   * @returns Promise with season items and total count
   */
  getLibrarySeasonsSince(
    libraryId: string,
    since: SyncCursor,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number } | NotNeeded>;

  /**
   * Get all albums for a music library with pagination support. JF/Emby
   * return MusicAlbum items through getLibraryItems, so they answer NOT_NEEDED.
   *
   * @param libraryId - The library identifier
   * @param options - Pagination options
   * @returns Promise with album items and total count
   */
  getLibraryAlbums(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number } | NotNeeded>;

  /**
   * Get albums added or changed since the cursor. Counterpart to
   * getLibraryAlbums.
   *
   * @param libraryId - The library identifier
   * @param since - Only return albums added or modified after this point
   * @param options - Pagination options
   * @returns Promise with album items and total count
   */
  getLibraryAlbumsSince(
    libraryId: string,
    since: SyncCursor,
    options?: { offset?: number; limit?: number }
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number } | NotNeeded>;

  /**
   * Ask the server whether each item's files are still on disk. Plex listings
   * keep reporting a file until the library trash is emptied, and only the
   * metadata endpoint says whether the file is really there. JF/Emby drop the
   * item instead, so they answer NOT_NEEDED.
   *
   * @param ratingKeys - Server item identifiers to check
   * @returns Rating key -> version key -> whether the file exists
   */
  checkFilesExist(ratingKeys: string[]): Promise<Map<string, Map<string, boolean>> | NotNeeded>;

  /**
   * Every request the server keeps of its own, walking all pages where the server pages
   * them, or its answer that requests are turned off there. The request sync marks any
   * request missing from the list as deleted. Servers without requests of their own answer
   * NOT_NEEDED.
   */
  getRequests(): Promise<ServerRequests | NotNeeded>;

  /**
   * The poster the server serves for a requested title, held in its library or not. Servers
   * without requests of their own answer NOT_NEEDED.
   */
  getRequestPosterPath(
    mediaType: 'movie' | 'tv',
    tmdbId: number
  ): Promise<string | null | NotNeeded>;
}

/**
 * Extended client interface with optional watch history support
 * Not all servers support watch history in the same way
 */
export interface IMediaServerClientWithHistory extends IMediaServerClient {
  /**
   * Get watch history
   * @param options - Optional filters for history retrieval
   */
  getWatchHistory(options?: { userId?: string; limit?: number }): Promise<MediaWatchHistoryItem[]>;
}

// ============================================================================
// Factory Types
// ============================================================================

/**
 * Options for creating a media server client
 */
export interface CreateClientOptions extends MediaServerConfig {
  /** Server type */
  type: ServerType;
}
