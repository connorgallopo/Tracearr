/**
 * Jellystat Backup Import Service
 *
 * Parses Jellystat backup files (legacy JSON, 1.1.12 JSONL or the SQLite file of Jellystat 2) and
 * imports historical watch data into Tracearr's sessions table.
 *
 * Key features:
 * - File-based import (upload of a Jellystat backup)
 * - Optional media enrichment via Jellyfin /Items API
 * - GeoIP lookup for IP addresses
 * - Progress tracking via WebSocket
 */

import { readFile } from 'node:fs/promises';
import type {
  JellystatImportProgress,
  JellystatImportResult,
  JellystatLibraryEpisode,
  JellystatLibraryItem,
  JellystatPlaybackActivity,
  JellystatPluginRow,
  SourceAudioDetails,
  SourceVideoDetails,
  StreamAudioDetails,
  StreamVideoDetails,
  SubtitleInfo,
  TranscodeInfo,
} from '@tracearr/shared';
import {
  SERVER_PROFILES,
  jellystatBackupSchema,
  jellystatLibraryEpisodeSchema,
  jellystatLibraryItemSchema,
  jellystatPluginRowSchema,
} from '@tracearr/shared';
import { UnrecoverableError } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '../db/client.js';
import { servers, sessions } from '../db/schema.js';
import { ServerHistoricalError } from './liveServers.js';
import {
  checkAggregateNeedsRebuild,
  refreshAggregates,
  uncapDecompressionForTx,
} from '../db/timescale.js';
import {
  enqueueMaintenanceJob,
  enqueueServerLocationSyncIfBehind,
} from '../jobs/maintenanceQueue.js';
import { batchGetLibraryItemIdentity, type SessionIdentity } from '../jobs/poller/database.js';
import {
  activitySpan,
  createNewestNames,
  isAfterCutoff,
  isPluginOrigin,
  storedRuntimeMs,
} from './import/jellystatActivity.js';
import {
  createJsonlRecordReader,
  isSqliteFile,
  JellystatFileError,
} from './import/jellystatFile.js';
import {
  findStored,
  findStoredAsRecorded,
  findStoredFromPlugin,
  loadStoredPluginPlays,
  rowidsByHash,
  storedIdsOf,
  storedStartBounds,
  type ActivityContext,
} from './import/jellystatPluginPlays.js';
import { startedJellystatUpload } from './import/jellystatUpload.js';
import { readJellystatV2Activities, scanJellystatV2 } from './import/jellystatV2.js';
import { importIdentityByKey } from './import/libraryKeyMatch.js';
import { sanitizeCodec } from '../utils/codecNormalizer.js';
import { extractIpFromEndpoint } from '../utils/parsing.js';
import { normalizeClient } from '../utils/platformNormalizer.js';
import { parseJellystatPlayMethod } from '../utils/transcodeNormalizer.js';
import type { PubSubService } from './cache.js';
import { geoasnService } from './geoasn.js';
import { geoipService } from './geoip.js';
import {
  accountIdSpelling,
  accountsByUsername,
  createSimpleProgressPublisher,
  createSkippedUserTracker,
  createUserMapping,
  departedAccounts,
  exceedsRuntime,
  fetchMediaEnrichment,
  flushInsertBatch,
  formatDepartedAccounts,
  formatHeldBackAccounts,
  type MediaEnrichment,
  queryExistingByExternalIds,
  storedSessionRowById,
  type ExistingSession,
  syncImportUsers,
} from './import/index.js';
import {
  buildJellystatRemapIndex,
  chooseJellystatItemKey,
  isImportedEpisodeRowRewritten,
  isRemapVetoed,
  resolveJellystatItemKey,
} from './import/jellystatRemapVeto.js';
import { normalizeTitle } from './library/mediaMatchKey.js';
import { createJellyfinEmbyClient, isJellyfinEmby } from './mediaServer/index.js';
import { parseMediaType, parseTranscodeReasons } from './mediaServer/shared/jellyfinEmbyUtils.js';
import { ensureServerIdentifier } from './serverIdentity.js';
import { markImportedServerLocations } from './serverLocations.js';
import { getWatchedThresholds, watchedThresholdFor, type WatchedThresholds } from './settings.js';

const BATCH_SIZE = 500;
const DEDUP_BATCH_SIZE = 5000;
const ENRICHMENT_BATCH_SIZE = 200;
const PROGRESS_THROTTLE_MS = 2000;
const PROGRESS_RECORD_INTERVAL = 500;

// parsePlayMethod moved to utils/transcodeNormalizer.ts as parseJellystatPlayMethod

/**
 * JellyStat MediaStream from backup (video, audio, or subtitle stream)
 */
interface JellystatMediaStream {
  Type?: string; // 'Video' | 'Audio' | 'Subtitle' etc.
  Codec?: string;
  BitRate?: number;
  Width?: number;
  Height?: number;
  BitDepth?: number;
  Channels?: number;
  ChannelLayout?: string;
  SampleRate?: number;
  Language?: string;
  VideoRange?: string; // SDR, HDR10, etc.
  ColorSpace?: string;
  ColorTransfer?: string;
  ColorPrimaries?: string;
  Profile?: string;
  Level?: number;
  AspectRatio?: string;
  RealFrameRate?: number;
  AverageFrameRate?: number;
  IsDefault?: boolean;
  IsForced?: boolean;
}

/**
 * JellyStat TranscodingInfo from backup
 */
interface JellystatTranscodingInfoFull {
  AudioCodec?: string | null;
  VideoCodec?: string | null;
  Container?: string | null;
  IsVideoDirect?: boolean | null;
  IsAudioDirect?: boolean | null;
  Bitrate?: number | null;
  Framerate?: number | null;
  Width?: number | null;
  Height?: number | null;
  AudioChannels?: number | null;
  HardwareAccelerationType?: string | null;
  TranscodeReasons?: string[];
  CompletionPercentage?: number | null;
}

/**
 * Stream details extracted from JellyStat backup
 */
interface JellystatStreamDetails {
  // Scalar fields
  sourceVideoCodec: string | null;
  sourceVideoWidth: number | null;
  sourceVideoHeight: number | null;
  sourceAudioCodec: string | null;
  sourceAudioChannels: number | null;
  streamVideoCodec: string | null;
  streamAudioCodec: string | null;
  // JSONB fields
  sourceVideoDetails: SourceVideoDetails | null;
  sourceAudioDetails: SourceAudioDetails | null;
  streamVideoDetails: StreamVideoDetails | null;
  streamAudioDetails: StreamAudioDetails | null;
  transcodeInfo: TranscodeInfo | null;
  subtitleInfo: SubtitleInfo | null;
}

/**
 * Extract stream details from JellyStat MediaStreams and TranscodingInfo
 *
 * Maps JellyStat's backup format to our session schema fields
 */
export function extractJellystatStreamDetails(
  mediaStreams: JellystatMediaStream[] | null | undefined,
  transcodingInfo: JellystatTranscodingInfoFull | null | undefined
): JellystatStreamDetails {
  const result: JellystatStreamDetails = {
    sourceVideoCodec: null,
    sourceVideoWidth: null,
    sourceVideoHeight: null,
    sourceAudioCodec: null,
    sourceAudioChannels: null,
    streamVideoCodec: null,
    streamAudioCodec: null,
    sourceVideoDetails: null,
    sourceAudioDetails: null,
    streamVideoDetails: null,
    streamAudioDetails: null,
    transcodeInfo: null,
    subtitleInfo: null,
  };

  // Extract source media info from MediaStreams array
  if (mediaStreams && Array.isArray(mediaStreams)) {
    const videoStream = mediaStreams.find((s) => s.Type === 'Video');
    const audioStream = mediaStreams.find((s) => s.Type === 'Audio' && s.IsDefault !== false);
    const subtitleStream = mediaStreams.find(
      (s) => s.Type === 'Subtitle' && (s.IsDefault || s.IsForced)
    );

    // Source video
    if (videoStream) {
      result.sourceVideoCodec = sanitizeCodec(videoStream.Codec);
      result.sourceVideoWidth = videoStream.Width ?? null;
      result.sourceVideoHeight = videoStream.Height ?? null;

      // Build source video details JSONB
      const videoDetails: SourceVideoDetails = {};
      // Jellystat reports bps; sessions store kbps like the live parsers
      if (videoStream.BitRate) videoDetails.bitrate = Math.floor(videoStream.BitRate / 1000);
      if (videoStream.RealFrameRate || videoStream.AverageFrameRate) {
        videoDetails.framerate = String(videoStream.RealFrameRate ?? videoStream.AverageFrameRate);
      }
      if (videoStream.VideoRange) videoDetails.dynamicRange = videoStream.VideoRange;
      if (videoStream.Profile) videoDetails.profile = videoStream.Profile;
      if (videoStream.Level) videoDetails.level = String(videoStream.Level);
      if (videoStream.ColorSpace) videoDetails.colorSpace = videoStream.ColorSpace;
      if (videoStream.BitDepth) videoDetails.colorDepth = videoStream.BitDepth;

      if (Object.keys(videoDetails).length > 0) {
        result.sourceVideoDetails = videoDetails;
      }
    }

    // Source audio
    if (audioStream) {
      result.sourceAudioCodec = sanitizeCodec(audioStream.Codec);
      result.sourceAudioChannels = audioStream.Channels ?? null;

      // Build source audio details JSONB
      const audioDetails: SourceAudioDetails = {};
      if (audioStream.BitRate) audioDetails.bitrate = Math.floor(audioStream.BitRate / 1000);
      if (audioStream.ChannelLayout) audioDetails.channelLayout = audioStream.ChannelLayout;
      if (audioStream.Language) audioDetails.language = audioStream.Language;
      if (audioStream.SampleRate) audioDetails.sampleRate = audioStream.SampleRate;

      if (Object.keys(audioDetails).length > 0) {
        result.sourceAudioDetails = audioDetails;
      }
    }

    // Subtitle info
    if (subtitleStream) {
      const subInfo: SubtitleInfo = {};
      if (subtitleStream.Codec) subInfo.codec = subtitleStream.Codec;
      if (subtitleStream.Language) subInfo.language = subtitleStream.Language;
      if (subtitleStream.IsForced !== undefined) subInfo.forced = subtitleStream.IsForced;

      if (Object.keys(subInfo).length > 0) {
        result.subtitleInfo = subInfo;
      }
    }
  }

  // Extract transcode/stream output info from TranscodingInfo
  if (transcodingInfo) {
    // Stream output codecs (after transcode)
    result.streamVideoCodec = sanitizeCodec(transcodingInfo.VideoCodec);
    result.streamAudioCodec = sanitizeCodec(transcodingInfo.AudioCodec);

    // Build stream video details JSONB
    const streamVideo: StreamVideoDetails = {};
    if (transcodingInfo.Bitrate) streamVideo.bitrate = Math.floor(transcodingInfo.Bitrate / 1000);
    if (transcodingInfo.Width) streamVideo.width = transcodingInfo.Width;
    if (transcodingInfo.Height) streamVideo.height = transcodingInfo.Height;
    if (transcodingInfo.Framerate) streamVideo.framerate = String(transcodingInfo.Framerate);

    if (Object.keys(streamVideo).length > 0) {
      result.streamVideoDetails = streamVideo;
    }

    // Build stream audio details JSONB
    const streamAudio: StreamAudioDetails = {};
    if (transcodingInfo.AudioChannels) streamAudio.channels = transcodingInfo.AudioChannels;

    if (Object.keys(streamAudio).length > 0) {
      result.streamAudioDetails = streamAudio;
    }

    // Build transcode info JSONB
    const transcodeDetails: TranscodeInfo = {};
    if (transcodingInfo.Container) transcodeDetails.streamContainer = transcodingInfo.Container;
    if (transcodingInfo.HardwareAccelerationType) {
      transcodeDetails.hwEncoding = transcodingInfo.HardwareAccelerationType;
    }
    const reasons = parseTranscodeReasons(transcodingInfo.TranscodeReasons);
    if (reasons.length > 0) transcodeDetails.reasons = reasons;

    if (Object.keys(transcodeDetails).length > 0) {
      result.transcodeInfo = transcodeDetails;
    }
  }

  return result;
}

interface ParsedJellystatBackup {
  activities: unknown[];
  libraryItems: JellystatLibraryItem[] | null;
  libraryEpisodes: JellystatLibraryEpisode[] | null;
  pluginRows: JellystatPluginRow[] | null;
}

/**
 * Keep only the rows of a table that parse, as slim records. Returns null when
 * the backup excluded the table.
 */
function projectBackupTable<Schema extends z.ZodType>(
  rows: unknown[] | undefined,
  schema: Schema,
  table: string
): z.output<Schema>[] | null {
  if (!rows) return null;
  const records: z.output<Schema>[] = [];
  let malformed = 0;
  for (const row of rows) {
    const parsed = schema.safeParse(row);
    if (parsed.success) records.push(parsed.data);
    else malformed++;
  }
  if (malformed > 0) {
    console.warn(`[Jellystat] Skipped ${malformed} malformed ${table} rows during parsing`);
  }
  return records;
}

const READ_TABLES: ReadonlySet<string> = new Set(Object.keys(jellystatBackupSchema.element.shape));

/**
 * Tables of a JSONL backup, keyed by table name. The text is walked in place:
 * a split into lines would hold a second copy of an upload that can be 500 MB.
 * Rows are kept as JSON.parse built them, and only for the tables the import
 * reads; every other table keeps its header and an empty list, since a backup's
 * largest tables are ones Tracearr never reads and the whole result stays on the
 * heap for the length of the import.
 */
export function readJsonlTables(text: string): Map<string, unknown[]> {
  const tables = new Map<string, unknown[]>();
  const readRecord = createJsonlRecordReader();
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const end = newline === -1 ? text.length : newline;
    const record = readRecord(text.slice(offset, end));
    offset = end + 1;
    if (!record) continue;
    const rows = tables.getOrInsertComputed(record.table, () => []);
    if (record.row && READ_TABLES.has(record.table)) rows.push(record.row);
  }
  return tables;
}

/**
 * Parse and validate a Jellystat backup, either the legacy JSON array or the
 * JSONL Jellystat 1.1.12 writes, told apart by the first character.
 * Returns raw activity records (validated individually during import) and the
 * library and plugin tables as slim records, each null when the backup left it out
 */
export function parseJellystatBackup(text: string): ParsedJellystatBackup {
  const root: unknown = /^\s*\{/.test(text)
    ? [Object.fromEntries(readJsonlTables(text))]
    : JSON.parse(text);
  const parsed = jellystatBackupSchema.safeParse(root);

  if (!parsed.success) {
    throw new Error(`Invalid Jellystat backup format: ${parsed.error.message}`);
  }

  // Each table sits in its own section, and their order varies between backup files
  const sections = parsed.data;
  const findTable = <K extends keyof (typeof sections)[number]>(key: K) =>
    sections.find((section) => section[key] !== undefined)?.[key];

  return {
    activities: findTable('jf_playback_activity') ?? [],
    libraryItems: projectBackupTable(
      findTable('jf_library_items'),
      jellystatLibraryItemSchema,
      'jf_library_items'
    ),
    libraryEpisodes: projectBackupTable(
      findTable('jf_library_episodes'),
      jellystatLibraryEpisodeSchema,
      'jf_library_episodes'
    ),
    pluginRows: projectBackupTable(
      findTable('jf_playback_reporting_plugin_data'),
      jellystatPluginRowSchema,
      'jf_playback_reporting_plugin_data'
    ),
  };
}

interface UploadedBackup extends ParsedJellystatBackup {
  isVersion2: boolean;
  /** Plugin rows of a version 2 file that are no plays of their own, see JellystatV2Server */
  recordedTwice: number;
  storedTwice: number;
}

/** An uploaded backup of either version. A version 2 file has no library tables. */
async function readBackup(
  path: string,
  sourceServerId: string | undefined
): Promise<UploadedBackup> {
  await startedJellystatUpload(path);
  if (!(await isSqliteFile(path))) {
    const text = await readFile(path, 'utf-8');
    try {
      return {
        ...parseJellystatBackup(text),
        isVersion2: false,
        recordedTwice: 0,
        storedTwice: 0,
      };
    } catch (error) {
      throw new UnrecoverableError(
        error instanceof Error ? error.message : 'Invalid Jellystat backup'
      );
    }
  }

  if (!sourceServerId) {
    throw new UnrecoverableError('No server of the Jellystat 2 backup was chosen');
  }
  const activities: unknown[] = [];
  let scan: Awaited<ReturnType<typeof scanJellystatV2>>;
  try {
    scan = await scanJellystatV2(path);
    for await (const activity of readJellystatV2Activities(path, sourceServerId, scan)) {
      activities.push(activity);
    }
  } catch (error) {
    if (error instanceof JellystatFileError) throw new UnrecoverableError(error.message);
    throw error;
  }
  const source = scan.servers.find(({ id }) => id === sourceServerId);
  return {
    activities,
    libraryItems: null,
    libraryEpisodes: null,
    pluginRows: null,
    isVersion2: true,
    recordedTwice: source?.recordedTwice ?? 0,
    storedTwice: source?.storedTwice ?? 0,
  };
}

/** The runtime from the media server, else the one Jellystat 2 stored with the play */
function playRuntimeMs(
  activity: JellystatPlaybackActivity,
  enrichment: MediaEnrichment | undefined
): number | null {
  return enrichment?.runtimeMs ?? storedRuntimeMs(activity);
}

/** What was sent when it was transcoded, else the source, in kbps */
function playBitrate(streamDetails: JellystatStreamDetails): number | null {
  return (
    streamDetails.streamVideoDetails?.bitrate ?? streamDetails.sourceVideoDetails?.bitrate ?? null
  );
}

/**
 * Transform Jellystat activity to session insert data
 */
export function transformActivityToSession(
  activity: JellystatPlaybackActivity,
  serverId: string,
  serverUserId: string,
  geo: ReturnType<typeof geoipService.lookup>,
  enrichment?: MediaEnrichment,
  identity?: SessionIdentity,
  ratingKey: string | null = activity.NowPlayingItemId,
  thresholds?: WatchedThresholds,
  reusesItemKeys = false
): typeof sessions.$inferInsert {
  const { startedAt, stoppedAt, durationMs } = activitySpan(activity);

  const totalDurationMs = playRuntimeMs(activity, enrichment);

  // Detect media type - prefer enrichment data from media server API when available
  // Uses shared parseMediaType for consistency with live session polling
  let mediaType = enrichment?.itemType ? parseMediaType(enrichment.itemType) : 'unknown';

  // Fallback: use SeriesName or MediaStreams heuristics for non-enriched imports
  if (mediaType === 'unknown') {
    if (activity.SeriesName) {
      mediaType = 'episode';
    } else {
      const activityForStreams = activity as Record<string, unknown>;
      const streams = activityForStreams.MediaStreams as JellystatMediaStream[] | null;
      const hasVideoStream = streams?.some((s) => s.Type === 'Video') ?? true;
      const hasAudioStream = streams?.some((s) => s.Type === 'Audio') ?? false;

      mediaType = !hasVideoStream && hasAudioStream ? 'track' : 'movie';
    }
  }

  const watched =
    thresholds != null &&
    totalDurationMs != null &&
    durationMs >= totalDurationMs * watchedThresholdFor(thresholds, mediaType);

  // Extract TranscodingInfo for DirectStream vs DirectPlay detection
  // Jellystat exports "DirectStream" for what Emby shows as "DirectPlay"
  const activityAnyForTranscode = activity as Record<string, unknown>;
  const transcodingInfoForDecision = activityAnyForTranscode.TranscodingInfo as {
    IsVideoDirect?: boolean | null;
    IsAudioDirect?: boolean | null;
  } | null;

  const { videoDecision, audioDecision, isTranscode } = parseJellystatPlayMethod(
    activity.PlayMethod,
    transcodingInfoForDecision
  );

  // Extract stream details from MediaStreams and TranscodingInfo
  // These fields exist in JellyStat backups but aren't typed in the schema (looseObject allows them)
  const activityAny = activity as Record<string, unknown>;
  const mediaStreams = activityAny.MediaStreams as JellystatMediaStream[] | null | undefined;
  const transcodingInfoFull = activityAny.TranscodingInfo as
    JellystatTranscodingInfoFull | null | undefined;
  const streamDetails = extractJellystatStreamDetails(mediaStreams, transcodingInfoFull);

  // The type is evidence only when the source stated it; the SeriesName and stream
  // heuristics above are guesses that must not refuse a key the library still holds.
  identity = importIdentityByKey(
    identity,
    {
      mediaType: enrichment?.itemType ? mediaType : 'unknown',
      title: activity.NowPlayingItemName,
      year: enrichment?.year ?? null,
    },
    reusesItemKeys
  );

  return {
    serverId,
    serverUserId,
    sessionKey: activity.Id,
    plexSessionId: null,
    ratingKey,
    externalSessionId: activity.Id,
    referenceId: null,
    parentRatingKey: identity?.parentRatingKey ?? null,
    grandparentRatingKey: identity?.grandparentRatingKey ?? null,
    mediaId: identity?.mediaId ?? null,
    showMediaId: identity?.showMediaId ?? null,
    imdbId: identity?.imdbId ?? null,
    tmdbId: identity?.tmdbId ?? null,
    tvdbId: identity?.tvdbId ?? null,
    state: 'stopped',
    mediaType,
    mediaTitle: activity.NowPlayingItemName,
    grandparentTitle: activity.SeriesName ?? null,
    seasonNumber: enrichment?.seasonNumber ?? null,
    episodeNumber: enrichment?.episodeNumber ?? null,
    year: enrichment?.year ?? null,
    thumbPath: enrichment?.thumbPath ?? null,
    // Music track metadata (only applied for track type)
    artistName: mediaType === 'track' ? (enrichment?.artistName ?? null) : null,
    albumName: mediaType === 'track' ? (enrichment?.albumName ?? null) : null,
    trackNumber: mediaType === 'track' ? (enrichment?.trackNumber ?? null) : null,
    discNumber: mediaType === 'track' ? (enrichment?.discNumber ?? null) : null,
    startedAt,
    lastSeenAt: stoppedAt,
    lastPausedAt: null,
    stoppedAt,
    durationMs,
    totalDurationMs,
    progressMs: null,
    pausedDurationMs: 0,
    watched,
    forceStopped: false,
    shortSession: durationMs < 120000,
    ipAddress: extractIpFromEndpoint(activity.RemoteEndPoint),
    geoCity: geo.city,
    geoRegion: geo.region,
    geoCountry: geo.countryCode ?? geo.country,
    geoContinent: geo.continent,
    geoPostal: geo.postal,
    geoLat: geo.lat,
    geoLon: geo.lon,
    geoAsnNumber: geo.asnNumber,
    geoAsnOrganization: geo.asnOrganization,
    isLocal: geoipService.isPrivateIP(extractIpFromEndpoint(activity.RemoteEndPoint)),
    // Normalize client info for consistency with live sessions
    // normalizeClient handles "AndroidTv" → "Android TV", "Emby for Kodi Next Gen" → "Kodi", etc.
    ...(() => {
      const clientName = activity.Client ?? '';
      const deviceName = activity.DeviceName ?? '';
      const normalized = normalizeClient(clientName, deviceName, 'jellyfin');
      return {
        // Truncate string fields to varchar limits - some Jellyfin clients send very long strings
        playerName: (deviceName || clientName || 'Unknown').substring(0, 255),
        device: normalized.device.substring(0, 255),
        deviceId: activity.DeviceId?.substring(0, 255) ?? null,
        product: clientName.substring(0, 255) || null,
        playerVersion:
          typeof activity.ApplicationVersion === 'string'
            ? activity.ApplicationVersion.slice(0, 100) || null
            : null,
        platform: normalized.platform.substring(0, 100), // platform is varchar(100)
      };
    })(),
    quality: null,
    isTranscode,
    videoDecision,
    audioDecision,
    bitrate: playBitrate(streamDetails),
    // Stream details from MediaStreams and TranscodingInfo
    ...streamDetails,
  };
}

interface ActivityLink {
  keyChoice: ReturnType<typeof chooseJellystatItemKey>;
  ratingKey: string;
  identity: SessionIdentity | undefined;
  rewrittenPluginRow: boolean;
  isVetoed: boolean;
  /** The library item the id names has the play's title */
  titleAgrees: boolean;
}

function resolveActivityLink(
  activity: JellystatPlaybackActivity,
  remapIndex: Parameters<typeof chooseJellystatItemKey>[1],
  identityByRatingKey: Map<string, SessionIdentity>
): ActivityLink {
  const keyChoice = chooseJellystatItemKey(activity, remapIndex);
  const { ratingKey, identity } = resolveJellystatItemKey(keyChoice, identityByRatingKey);
  const rewrittenPluginRow = isImportedEpisodeRowRewritten(activity, keyChoice);
  const isVetoed =
    rewrittenPluginRow ||
    (keyChoice.source === 'native' &&
      keyChoice.checked &&
      isRemapVetoed(activity, ratingKey, Boolean(activity.EpisodeId), remapIndex));
  const titleAgrees =
    identity !== undefined &&
    normalizeTitle(identity.itemTitle ?? '') === normalizeTitle(activity.NowPlayingItemName);
  return { keyChoice, ratingKey, identity, rewrittenPluginRow, isVetoed, titleAgrees };
}

/**
 * Imports before 2.4.0 stored an episode play under its series id, so the row
 * links to the show and never counts toward the episode. A later backup that
 * names the episode moves only that row shape, an episode with no show link,
 * and only when the id resolves to a library episode.
 */
function episodeRelink(
  existing: ExistingSession,
  link: ActivityLink
): Partial<typeof sessions.$inferInsert> | null {
  if (existing.mediaType !== 'episode' || existing.showMediaId !== null) return null;
  const { identity } = link;
  // Without the library tables only the title tells that the id still names this episode
  if (!link.keyChoice.checked && !link.titleAgrees) return null;
  if (link.isVetoed || !identity || identity.itemMediaType !== 'episode') return null;
  if (identity.mediaId === null || identity.mediaId === existing.mediaId) return null;
  return {
    ratingKey: link.ratingKey,
    mediaId: identity.mediaId,
    showMediaId: identity.showMediaId,
    parentRatingKey: identity.parentRatingKey,
    grandparentRatingKey: identity.grandparentRatingKey,
    ...(identity.imdbId !== null && { imdbId: identity.imdbId }),
    ...(identity.tmdbId !== null && { tmdbId: identity.tmdbId }),
    ...(identity.tvdbId !== null && { tvdbId: identity.tvdbId }),
  };
}

/** The stream details "Update existing records" adds to a stored play: only ones it lacks. */
function missingStreamDetails(
  existing: ExistingSession,
  activity: JellystatPlaybackActivity
): Partial<typeof sessions.$inferInsert> {
  const mediaStreams = activity.MediaStreams as JellystatMediaStream[] | null | undefined;
  const transcodingInfo = activity.TranscodingInfo as
    JellystatTranscodingInfoFull | null | undefined;
  const streamDetails = extractJellystatStreamDetails(mediaStreams, transcodingInfo);

  if (
    !existing.sourceVideoCodec &&
    (streamDetails.sourceVideoCodec || streamDetails.sourceAudioCodec)
  ) {
    return { ...streamDetails, bitrate: playBitrate(streamDetails) };
  }
  const reasons = streamDetails.transcodeInfo?.reasons;
  if (!reasons || existing.transcodeInfo?.reasons?.length) return {};
  return { transcodeInfo: { ...existing.transcodeInfo, reasons } };
}

/**
 * Import Jellystat backup into Tracearr
 *
 * @param serverId - Target Tracearr server ID
 * @param backupPath - The started upload, see import/jellystatUpload.ts
 * @param enrichMedia - Whether to fetch metadata from Jellyfin API
 * @param pubSubService - Optional pub/sub service for progress updates
 * @param options - Additional import options
 */
export async function importJellystatBackup(
  serverId: string,
  backupPath: string,
  enrichMedia: boolean = true,
  pubSubService?: PubSubService,
  options?: {
    updateStreamDetails?: boolean;
    /** The owner says the backup is this server's from before a move or reinstall */
    movedServer?: boolean;
    /** Which server of a Jellystat 2 backup to import, by the media server's own id */
    sourceServerId?: string;
    onProgress?: (progress: JellystatImportProgress) => Promise<void>;
  }
): Promise<JellystatImportResult> {
  const progress: JellystatImportProgress = {
    serverId,
    status: 'idle',
    totalRecords: 0,
    processedRecords: 0,
    importedRecords: 0,
    skippedRecords: 0,
    filteredRecords: 0,
    errorRecords: 0,
    enrichedRecords: 0,
    message: 'Starting import...',
  };

  let lastProgressTime = Date.now();
  const publishProgress = createSimpleProgressPublisher<JellystatImportProgress>(
    pubSubService,
    'import:jellystat:progress',
    options?.onProgress
  );

  publishProgress(progress);

  progress.message = 'Syncing server users...';
  publishProgress(progress);
  const listedIds = await syncImportUsers(serverId);

  progress.status = 'parsing';
  progress.message = 'Parsing Jellystat backup file...';
  publishProgress(progress);

  const {
    activities: rawActivities,
    libraryItems,
    libraryEpisodes,
    pluginRows,
    isVersion2,
    storedTwice,
    ...uploaded
  } = await readBackup(backupPath, options?.sourceServerId);
  const remapIndex = buildJellystatRemapIndex(libraryItems, libraryEpisodes, pluginRows);
  progress.totalRecords = rawActivities.length;
  progress.message = `Parsed ${rawActivities.length} records from backup`;
  publishProgress(progress);

  if (rawActivities.length === 0) {
    progress.status = 'complete';
    progress.message = 'No playback activity records found in backup';
    publishProgress(progress);
    return {
      success: true,
      imported: 0,
      updated: 0,
      skipped: 0,
      filtered: 0,
      errors: 0,
      enriched: 0,
      unchecked: 0,
      unlinkedEpisodes: 0,
      vetoed: 0,
      pluginUnchecked: 0,
      overlong: 0,
      departedAccounts: 0,
      message: 'No playback activity records found in backup',
    };
  }

  // Validate records individually - skip bad records instead of failing entire backup
  const { jellystatPlaybackActivitySchema } = await import('@tracearr/shared');
  const activities: JellystatPlaybackActivity[] = [];
  let parseErrors = 0;

  for (const raw of rawActivities) {
    const parsed = jellystatPlaybackActivitySchema.safeParse(raw);
    if (parsed.success) {
      activities.push(parsed.data);
    } else {
      const activityId = (raw as Record<string, unknown>)?.Id ?? 'unknown';
      console.warn(`[Jellystat] Skipping malformed record ${activityId}:`, parsed.error.issues[0]);
      parseErrors++;
      progress.errorRecords++;
    }
  }

  if (parseErrors > 0) {
    console.warn(`[Jellystat] Skipped ${parseErrors} malformed records during parsing`);
  }

  const [server] = await db.select().from(servers).where(eq(servers.id, serverId)).limit(1);

  if (!server) {
    throw new UnrecoverableError(`Server not found: ${serverId}`);
  }

  if (server.historicalAt) {
    throw new ServerHistoricalError(serverId);
  }

  if (!isJellyfinEmby(server.type)) {
    throw new UnrecoverableError(
      `Jellystat import only supports Jellyfin/Emby servers, got: ${server.type}`
    );
  }

  const cutoff = server.createdAt;

  const userMap = await createUserMapping(serverId);
  // Rows Jellystat took from the Playback Reporting plugin can write an id another way
  const spelling = accountIdSpelling([...listedIds, ...userMap.keys()]);
  for (const activity of activities) activity.UserId = spelling(activity.UserId);
  const serverIdentifier =
    isVersion2 || activities.some(isPluginOrigin) ? await ensureServerIdentifier(server) : null;
  const hasKnownPeople = activities.some(
    ({ UserId }) => userMap.has(UserId) || listedIds.has(UserId)
  );
  // Choosing a server of a version 2 file with another id says that this one was moved. Where the
  // server's own id cannot be read, its people tell whether it is another. Compared here too,
  // since the id can have been out of reach when the import was started
  const isAnotherServer =
    serverIdentifier === null ? !hasKnownPeople : serverIdentifier !== options?.sourceServerId;
  const movedServer = options?.movedServer || (isVersion2 && isAnotherServer);
  // Every account in another server's backup is unknown here, which is not the same as departed
  const sameServer = isVersion2 || movedServer || hasKnownPeople;
  const departed = departedAccounts(serverId, userMap, {
    listedIds,
    sameServer,
    byUsername: await accountsByUsername(serverId),
    matchUsernames: movedServer,
  });
  const userNames = createNewestNames();
  for (const activity of activities) userNames.add(activity);
  const thresholds = await getWatchedThresholds();
  const enrichmentMap = new Map<string, MediaEnrichment>();

  if (enrichMedia) {
    progress.status = 'enriching';
    progress.message = 'Fetching media metadata from Jellyfin...';
    publishProgress(progress);

    const uniqueMediaIds = [
      ...new Set(activities.flatMap((a) => chooseJellystatItemKey(a, remapIndex).candidates)),
    ];
    console.log(`[Jellystat] Enriching ${uniqueMediaIds.length} unique media items`);

    const clientConfig = {
      url: server.url,
      token: server.token,
      id: server.id,
      name: server.name,
    };
    const client = createJellyfinEmbyClient(server.type, clientConfig);

    for (let i = 0; i < uniqueMediaIds.length; i += ENRICHMENT_BATCH_SIZE) {
      const batch = uniqueMediaIds.slice(i, i + ENRICHMENT_BATCH_SIZE);
      const batchEnrichment = await fetchMediaEnrichment(client, batch);

      for (const [id, data] of batchEnrichment) {
        enrichmentMap.set(id, data);
        progress.enrichedRecords++;
      }

      progress.message = `Enriching media: ${Math.min(i + ENRICHMENT_BATCH_SIZE, uniqueMediaIds.length)}/${uniqueMediaIds.length}`;
      publishProgress(progress);
    }

    console.log(`[Jellystat] Enriched ${enrichmentMap.size} media items`);
  }

  progress.status = 'processing';
  progress.message = 'Processing records...';
  publishProgress(progress);

  const storedPluginPlays = await loadStoredPluginPlays(serverId, activities);
  const storedRowids = rowidsByHash(storedPluginPlays, options?.sourceServerId ?? '');
  const context: ActivityContext = {
    accountOf: ({ UserId }) => departed.knownIdFor(UserId, userNames.get(UserId)),
    // On a server that was moved the id can name another episode
    numbersOf: (itemId) => (movedServer ? undefined : enrichmentMap.get(itemId)),
    storedIdsOf: (activity) => storedIdsOf(activity, serverIdentifier, storedRowids),
  };
  const storedFromPlugin = await findStoredFromPlugin(activities, storedPluginPlays, context);
  // Jellystat 1 took only plugin rows from outside its own history
  const storedAsRecorded = isVersion2 ? await findStoredAsRecorded(activities, context) : null;

  const geoCache = new Map<string, ReturnType<typeof geoipService.lookup>>();
  const insertedInThisImport = new Set<string>();
  const updateStreamDetails = options?.updateStreamDetails ?? false;

  // Track date range of imported data for bounded aggregate refresh
  const importRange: { min: Date | null; max: Date | null } = { min: null, max: null };
  const trackImportDate = (date: Date) => {
    if (!importRange.min || date < importRange.min) importRange.min = date;
    if (!importRange.max || date > importRange.max) importRange.max = date;
  };

  let imported = 0;
  let updated = 0;
  // Plays both Jellystat and the plugin have, of which one is left out
  let recordedTwice = uploaded.recordedTwice;
  let skipped = recordedTwice + storedTwice;
  let filtered = 0;
  let errors = parseErrors;
  let unchecked = 0;
  let unlinkedEpisodes = 0;
  let relinked = 0;
  let vetoed = 0;
  let pluginUnchecked = 0;
  let overlong = 0;
  let unconfirmed = 0;

  progress.totalRecords += skipped;
  progress.processedRecords += skipped;
  progress.skippedRecords += skipped;

  const skippedUserTracker = createSkippedUserTracker();

  for (let chunkStart = 0; chunkStart < activities.length; chunkStart += DEDUP_BATCH_SIZE) {
    const chunk = activities.slice(chunkStart, chunkStart + DEDUP_BATCH_SIZE);

    const chunkIds = chunk.filter((a) => a.Id).flatMap(context.storedIdsOf);

    const existingMap =
      chunkIds.length > 0
        ? await queryExistingByExternalIds(serverId, chunkIds, storedStartBounds(chunk))
        : new Map<string, ExistingSession[]>();

    const chunkRatingKeys = [
      ...new Set(chunk.flatMap((a) => chooseJellystatItemKey(a, remapIndex).candidates)),
    ].filter(Boolean);
    const identityByRatingKey = await batchGetLibraryItemIdentity(serverId, chunkRatingKeys);

    const insertBatch: (typeof sessions.$inferInsert)[] = [];
    const updateBatch: Array<{
      id: string;
      startedAt: Date;
      data: Partial<typeof sessions.$inferInsert>;
    }> = [];

    for (const activity of chunk) {
      progress.processedRecords++;

      try {
        const userName = userNames.get(activity.UserId);
        const existingSession = findStored(activity, context.storedIdsOf(activity), existingMap);
        // Another server's file can hold the same ids for other plays
        const isStored = sameServer && existingSession !== undefined;
        if (
          !isStored &&
          !userMap.has(activity.UserId) &&
          !departed.canAdd(activity.UserId, userName)
        ) {
          skippedUserTracker.track(activity.UserId, activity.UserName ?? null);
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        // Check if this is a duplicate we've already handled in this import
        if (insertedInThisImport.has(activity.Id)) {
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        const { startedAt, stoppedAt, durationMs } = activitySpan(activity);
        if (isAfterCutoff(activity, startedAt, cutoff)) {
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        if (existingSession?.externalSessionId?.startsWith('pr-')) {
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        if (existingSession) {
          const data: Partial<typeof sessions.$inferInsert> = {};
          const relink = episodeRelink(
            existingSession,
            resolveActivityLink(activity, remapIndex, identityByRatingKey)
          );
          if (relink) {
            Object.assign(data, relink);
            relinked++;
            if (existingSession.startedAt) trackImportDate(existingSession.startedAt);
          }
          if (updateStreamDetails) {
            Object.assign(data, missingStreamDetails(existingSession, activity));
          }
          if (Object.keys(data).length > 0) {
            updateBatch.push({
              id: existingSession.id,
              startedAt: existingSession.startedAt,
              data,
            });
            updated++;
            continue;
          }
          // No update needed - skip
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        if (storedFromPlugin.has(activity.Id) || storedAsRecorded?.has(activity.Id)) {
          recordedTwice++;
          skipped++;
          progress.skippedRecords++;
          continue;
        }

        const ipAddress = extractIpFromEndpoint(activity.RemoteEndPoint);
        let geo = geoCache.get(ipAddress);
        if (!geo) {
          const baseGeo = geoipService.lookup(ipAddress);
          const asn = geoasnService.lookup(ipAddress);
          geo = {
            ...baseGeo,
            asnNumber: asn.number,
            asnOrganization: asn.organization,
          };
          geoCache.set(ipAddress, geo);
        }

        const link = resolveActivityLink(activity, remapIndex, identityByRatingKey);
        const { keyChoice, ratingKey, identity, rewrittenPluginRow, isVetoed } = link;
        // A reinstalled server can give the id a play has in the backup to another item
        const isUnconfirmed = movedServer && !isVetoed && !link.titleAgrees;
        const isUnlinked = isVetoed || isUnconfirmed;
        const enrichment = isUnlinked ? undefined : enrichmentMap.get(ratingKey);

        // Skip theme songs, theme videos, trailers, etc.
        if (enrichment?.filtered) {
          filtered++;
          progress.filteredRecords++;
          progress.skippedRecords++;
          skipped++;
          continue;
        }

        if (exceedsRuntime(durationMs, playRuntimeMs(activity, enrichment))) {
          overlong++;
          progress.overlongRecords = overlong;
          progress.skippedRecords++;
          skipped++;
          continue;
        }

        const serverUserId = await departed.idFor(activity.UserId, userName, stoppedAt);
        if (!serverUserId) throw new Error(`No account for user ${activity.UserId}`);

        const sessionData = transformActivityToSession(
          activity,
          serverId,
          serverUserId,
          geo,
          enrichment,
          isUnlinked ? undefined : identity,
          isUnlinked ? null : ratingKey,
          thresholds,
          SERVER_PROFILES[server.type].reusesItemKeys
        );
        insertBatch.push(sessionData);

        if (rewrittenPluginRow && pluginRows === null) {
          pluginUnchecked++;
          progress.pluginUncheckedRecords = pluginUnchecked;
        } else if (isVetoed) {
          vetoed++;
          progress.vetoedRecords = vetoed;
        } else if (keyChoice.episodeIdDropped && !identity) {
          unlinkedEpisodes++;
          progress.unlinkedEpisodeRecords = unlinkedEpisodes;
        } else if (isUnconfirmed) {
          unconfirmed++;
        } else if (!keyChoice.checked) {
          unchecked++;
          progress.uncheckedRecords = unchecked;
        }

        if (sessionData.startedAt) trackImportDate(sessionData.startedAt);

        insertedInThisImport.add(activity.Id);

        imported++;
        progress.importedRecords++;
      } catch (error) {
        console.error('[Jellystat] Error processing record:', activity.Id, error);
        errors++;
        progress.errorRecords++;
      }

      const now = Date.now();
      if (
        progress.processedRecords % PROGRESS_RECORD_INTERVAL === 0 ||
        now - lastProgressTime > PROGRESS_THROTTLE_MS
      ) {
        progress.message = `Processing: ${progress.processedRecords}/${progress.totalRecords}`;
        publishProgress(progress);
        lastProgressTime = now;
      }
    }

    if (insertBatch.length > 0) {
      await flushInsertBatch(insertBatch, { chunkSize: BATCH_SIZE });
    }

    // Batch update existing records with stream details
    if (updateBatch.length > 0) {
      await db.transaction(async (tx) => {
        // Every UPDATE here shares one transaction, so the decompression cap
        // accumulates across the whole batch, and the id plus started_at match no
        // segmentby column - each row decompresses its segment. Imports ran
        // uncapped before the cap came back globally; keep that, scoped to
        // this transaction.
        await uncapDecompressionForTx(tx);
        for (const update of updateBatch) {
          await tx.update(sessions).set(update.data).where(storedSessionRowById(update));
        }
      });
    }

    geoCache.clear();
  }

  progress.message = 'Refreshing aggregates...';
  publishProgress(progress);
  try {
    // Use bounded refresh based on actual import date range (memory-efficient)
    // Add 1 day buffer on each side for timezone edge cases
    if (importRange.min && importRange.max) {
      const startTime = new Date(importRange.min.getTime() - 24 * 60 * 60 * 1000);
      const endTime = new Date(importRange.max.getTime() + 24 * 60 * 60 * 1000);
      console.log(
        `[Jellystat] Refreshing aggregates for date range: ${startTime.toISOString()} to ${endTime.toISOString()}`
      );
      await refreshAggregates({ startTime, endTime });
    } else {
      // Fallback to default 7-day bounded refresh if no dates tracked
      await refreshAggregates();
    }

    // Check if this is a fresh install that needs full aggregate rebuild
    // (aggregates missing >7 days of historical data)
    const rebuildStatus = await checkAggregateNeedsRebuild();
    if (rebuildStatus.needsRebuild) {
      console.log(
        `[Jellystat] Fresh install detected - queueing safe aggregate rebuild: ${rebuildStatus.reason}`
      );
      try {
        await enqueueMaintenanceJob('full_aggregate_rebuild', 'system');
        console.log('[Jellystat] Safe aggregate rebuild job queued');
      } catch {
        // Job might already be running/queued - that's fine
        console.log('[Jellystat] Could not queue aggregate rebuild (may already be running)');
      }
    }
  } catch (err) {
    console.warn('[Jellystat] Failed to refresh aggregates after import:', err);
  }
  await departed.finish();
  try {
    await markImportedServerLocations(serverId);
    await enqueueServerLocationSyncIfBehind();
  } catch (err) {
    console.error('[Jellystat] Could not queue the server location sync:', err);
  }

  let message = `Import complete: ${imported} imported, ${updated} updated, ${skipped} skipped, ${errors} errors`;
  if (filtered > 0) {
    message += `, ${filtered} filtered (theme music/trailers)`;
  }
  if (enrichMedia && enrichmentMap.size > 0) {
    message += `, ${enrichmentMap.size} media items enriched`;
  }
  const plays = (count: number) => (count === 1 ? 'play' : 'plays');
  const departedMessage = formatDepartedAccounts(departed.added);
  if (departedMessage) message += `, ${departedMessage}`;
  if (relinked > 0) {
    message += `, ${relinked} episode ${plays(relinked)} relinked to the episode`;
  }
  if (unlinkedEpisodes > 0) {
    message += `. ${unlinkedEpisodes} episode ${plays(unlinkedEpisodes)} not linked because the backup left out jf_library_episodes; importing ${unlinkedEpisodes === 1 ? 'it' : 'them'} again will not link ${unlinkedEpisodes === 1 ? 'it' : 'them'}`;
  }
  if (unchecked > 0) {
    message += `. ${unchecked} ${plays(unchecked)} could not be checked for moves to a different title because ${isVersion2 ? 'a Jellystat 2 backup holds no library tables' : 'the backup left out library tables'}`;
  }
  if (pluginUnchecked > 0) {
    message += `. ${pluginUnchecked} episode ${plays(pluginUnchecked)} from the Playback Reporting plugin not linked because the backup left out jf_playback_reporting_plugin_data`;
  }
  if (vetoed > 0) {
    message += `. ${vetoed} ${plays(vetoed)} not linked because Jellystat may have moved ${vetoed === 1 ? 'it' : 'them'} to a different title`;
  }
  if (unconfirmed > 0) {
    message += `. ${unconfirmed} ${plays(unconfirmed)} not linked because the server has no title of that name under ${unconfirmed === 1 ? 'its id' : 'their ids'}`;
  }
  if (recordedTwice > 0) {
    message += `. ${recordedTwice} ${plays(recordedTwice)} left out because Jellystat and the Playback Reporting plugin both had ${recordedTwice === 1 ? 'it' : 'them'}`;
  }
  if (storedTwice > 0) {
    message += `. ${storedTwice} ${plays(storedTwice)} left out because the backup holds ${storedTwice === 1 ? 'it' : 'them'} twice`;
  }
  if (overlong > 0) {
    message += `. ${overlong} ${plays(overlong)} skipped because the recorded play time runs past the media runtime`;
  }
  const heldBackMessage = formatHeldBackAccounts(
    departed.heldBack,
    sameServer
      ? 'this server has an account with the same username'
      : 'no play in the backup is by an account on this server'
  );
  if (heldBackMessage) message += `. ${heldBackMessage}`;

  const skippedUsersWarning = skippedUserTracker.formatWarning();
  if (skippedUsersWarning) {
    message += `. Warning: ${skippedUsersWarning}`;
    console.warn(
      `[Jellystat] Import skipped users: ${skippedUserTracker
        .getAll()
        .map((u) => `${u.username}(${u.externalId})`)
        .join(', ')}`
    );
  }

  progress.status = 'complete';
  progress.message = message;
  publishProgress(progress);

  return {
    success: true,
    imported,
    updated,
    skipped,
    filtered,
    errors,
    enriched: enrichmentMap.size,
    unchecked,
    unlinkedEpisodes,
    vetoed,
    pluginUnchecked,
    overlong,
    departedAccounts: departed.added,
    message,
    skippedUsers:
      skippedUserTracker.size > 0
        ? skippedUserTracker.getAll().map((u) => ({
            jellyfinUserId: u.externalId,
            username: u.username,
            recordCount: u.count,
          }))
        : undefined,
  };
}
