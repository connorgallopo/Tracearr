import { SERVER_STATS_CONFIG } from './constants.js';
import { assertNever, type ServerType } from './serverTypes.js';

/** The servers whose own watch history Tracearr imports; each importer is named after its server type */
export const SERVER_HISTORY_IMPORTERS = ['tofa', 'silo'] as const satisfies readonly ServerType[];
export type ServerHistoryImporter = (typeof SERVER_HISTORY_IMPORTERS)[number];

export interface ServerProfile {
  /** The product's name, written the way the product writes it. */
  displayName: string;
  /** composite: keyed by user, device and item, because the server's session id changes when a client restarts playback. */
  sessionIdentity: 'sessionKey' | 'composite';
  /** The id the server needs to stop a playback. */
  terminatesBy: 'plexSessionId' | 'sessionKey';
  /** ssePlugin: needs the Tracearr SSE plugin installed on the server; without it the poller covers the server. siloSocket: Silo's events socket. */
  liveEvents: 'plexWebsocket' | 'ssePlugin' | 'tofaSocket' | 'siloSocket';
  /** Where host CPU and memory come from: Plex's statistics endpoint, the SSE plugin's stats events, tofa's metrics endpoint, or Silo's resources endpoint. */
  hostStats: 'plexStatistics' | 'ssePlugin' | 'tofaMetrics' | 'siloResources';
  /** Seconds between host samples while nothing is reading them; null when the server samples at one rate. */
  hostStatsIdleSeconds: number | null;
  /** username: the server reports no email, so an account's email is its username when that is an address. */
  emailSource: 'server' | 'username';
  /** User ids are minted per install, so one shared id proves two addresses reach the same install. */
  userIdsIdentifyInstall: boolean;
  /** The player name is the device name the server reports, not a title the user chose, so it can classify the device. */
  playerNameCountsTowardDevice: boolean;
  /** History imported for this server is linked to library items after a library sync. */
  linksImportedHistory: boolean;
  /** An item's key can name a different item after the server's database is rebuilt, so a key recorded at play time is evidence only when the play and the item agree. */
  reusesItemKeys: boolean;
  /** How the owner adds the server: picked from a linked Plex account, by URL and API key, picked from the owner's tofa account, which makes the key, or by a code an admin approves on the server, which makes the key. */
  addServerAuth: 'plexOAuth' | 'apiKey' | 'tofaCloud' | 'siloPairing';
  /** How members sign in: through plex.tv, with their username and password on the server, through their tofa account, by a code they approve on the server, or not at all when the server offers no sign-in Tracearr can call. */
  memberSignIn: 'plexTv' | 'serverPassword' | 'tofaCloud' | 'siloPairing' | 'unavailable';
  /** The server measures its own bandwidth, so the dashboard can chart it. */
  reportsBandwidth: boolean;
  /** A transcode reports separate video and audio bitrates; without them only the total stream bitrate is known. */
  reportsTranscodeTrackBitrates: boolean;
  /**
   * What proves that a video transcode lowered the bitrate, held against the source video's:
   * videoTrack: the output video's own bitrate, which also proves that it was kept.
   * totalSent: everything sent, sound included, so it proves a lower bitrate and never a kept one.
   * none: tofa reports no output bitrate, and Silo a limit on the video beside the bitrate of the whole source file.
   */
  lowerBitrateProof: 'videoTrack' | 'totalSent' | 'none';
  /** Tautulli tracks this server, so its play history can be imported from Tautulli. */
  importsTautulliHistory: boolean;
  /** The importer for the watch history the server keeps itself; null when it keeps none. */
  serverHistoryImport: ServerHistoryImporter | null;
  /** Which rule counts a play as watched: Tracearr's own setting, or the completion percent the server reports. */
  watchedThreshold: 'tracearrSetting' | 'serverRule';
  /** The server keeps requests of its own, mirrored through a request service created and removed with the server. */
  builtInRequests: boolean;
  /** Hosts outside the server that its program guide links live TV art from, or its profile avatars. */
  guideImageHosts: readonly string[];
  /** Where a link to one item opens: the vendor's hosted web app, or the server's own address, which members must be able to reach. */
  itemLinks: 'hostedApp' | 'serverAddress';
  /** One account plays under several profiles, and each play names the profile that played. */
  hasProfiles: boolean;
  /** release: a dotted release number, compared with the newest release. build: a build id, shown as reported and never compared. */
  versionKind: 'release' | 'build';
}

export const SERVER_PROFILES: Record<ServerType, ServerProfile> = {
  plex: {
    displayName: 'Plex',
    sessionIdentity: 'sessionKey',
    terminatesBy: 'plexSessionId',
    liveEvents: 'plexWebsocket',
    hostStats: 'plexStatistics',
    hostStatsIdleSeconds: null,
    emailSource: 'server',
    userIdsIdentifyInstall: false,
    playerNameCountsTowardDevice: false,
    linksImportedHistory: true,
    reusesItemKeys: true,
    addServerAuth: 'plexOAuth',
    memberSignIn: 'plexTv',
    reportsBandwidth: true,
    reportsTranscodeTrackBitrates: true,
    lowerBitrateProof: 'videoTrack',
    importsTautulliHistory: true,
    serverHistoryImport: null,
    watchedThreshold: 'tracearrSetting',
    builtInRequests: false,
    guideImageHosts: ['plex.tmsimg.com'],
    itemLinks: 'hostedApp',
    hasProfiles: false,
    versionKind: 'release',
  },
  jellyfin: {
    displayName: 'Jellyfin',
    sessionIdentity: 'composite',
    terminatesBy: 'sessionKey',
    liveEvents: 'ssePlugin',
    hostStats: 'ssePlugin',
    hostStatsIdleSeconds: null,
    emailSource: 'username',
    userIdsIdentifyInstall: true,
    playerNameCountsTowardDevice: true,
    linksImportedHistory: false,
    reusesItemKeys: false,
    addServerAuth: 'apiKey',
    memberSignIn: 'serverPassword',
    reportsBandwidth: false,
    reportsTranscodeTrackBitrates: false,
    lowerBitrateProof: 'totalSent',
    importsTautulliHistory: false,
    serverHistoryImport: null,
    watchedThreshold: 'tracearrSetting',
    builtInRequests: false,
    guideImageHosts: [],
    itemLinks: 'serverAddress',
    hasProfiles: false,
    versionKind: 'release',
  },
  emby: {
    displayName: 'Emby',
    sessionIdentity: 'composite',
    terminatesBy: 'sessionKey',
    liveEvents: 'ssePlugin',
    hostStats: 'ssePlugin',
    hostStatsIdleSeconds: null,
    emailSource: 'username',
    userIdsIdentifyInstall: true,
    playerNameCountsTowardDevice: true,
    linksImportedHistory: false,
    reusesItemKeys: false,
    addServerAuth: 'apiKey',
    memberSignIn: 'serverPassword',
    reportsBandwidth: false,
    reportsTranscodeTrackBitrates: false,
    lowerBitrateProof: 'totalSent',
    importsTautulliHistory: false,
    serverHistoryImport: null,
    watchedThreshold: 'tracearrSetting',
    builtInRequests: false,
    guideImageHosts: [],
    itemLinks: 'serverAddress',
    hasProfiles: false,
    versionKind: 'release',
  },
  tofa: {
    displayName: 'tofa',
    sessionIdentity: 'sessionKey',
    terminatesBy: 'sessionKey',
    liveEvents: 'tofaSocket',
    hostStats: 'tofaMetrics',
    hostStatsIdleSeconds: 30,
    emailSource: 'server',
    userIdsIdentifyInstall: false,
    playerNameCountsTowardDevice: true,
    linksImportedHistory: false,
    reusesItemKeys: false,
    addServerAuth: 'tofaCloud',
    memberSignIn: 'tofaCloud',
    reportsBandwidth: false,
    reportsTranscodeTrackBitrates: false,
    lowerBitrateProof: 'none',
    importsTautulliHistory: false,
    serverHistoryImport: 'tofa',
    watchedThreshold: 'serverRule',
    builtInRequests: true,
    guideImageHosts: ['api.tofa.tv'],
    itemLinks: 'hostedApp',
    hasProfiles: true,
    versionKind: 'release',
  },
  silo: {
    displayName: 'Silo',
    sessionIdentity: 'sessionKey',
    terminatesBy: 'sessionKey',
    liveEvents: 'siloSocket',
    hostStats: 'siloResources',
    hostStatsIdleSeconds: null,
    emailSource: 'server',
    userIdsIdentifyInstall: false,
    playerNameCountsTowardDevice: true,
    linksImportedHistory: false,
    reusesItemKeys: false,
    addServerAuth: 'siloPairing',
    memberSignIn: 'siloPairing',
    reportsBandwidth: true,
    reportsTranscodeTrackBitrates: false,
    lowerBitrateProof: 'none',
    importsTautulliHistory: false,
    serverHistoryImport: 'silo',
    watchedThreshold: 'tracearrSetting',
    builtInRequests: true,
    guideImageHosts: ['api.dicebear.com'],
    itemLinks: 'serverAddress',
    hasProfiles: true,
    versionKind: 'build',
  },
};

/** Whether any of the servers plays one account under several profiles, so profile reads have rows to find */
export function someServerHasProfiles(types: readonly ServerType[]): boolean {
  return types.some((type) => SERVER_PROFILES[type].hasProfiles);
}

/**
 * How long a server's live stats line may go without a sample before it breaks. A server that
 * slows down while nothing reads it is bridged across that slower interval, with room for a late
 * sample.
 */
export function liveStatsGapSeconds(serverType: ServerType): number {
  const idle = SERVER_PROFILES[serverType].hostStatsIdleSeconds;
  return Math.max(SERVER_STATS_CONFIG.GAP_BREAK_SECONDS, idle === null ? 0 : idle + 5);
}

/**
 * How the owner proves an account on the server is theirs before it joins them: Plex links the
 * plex.tv account itself, Jellyfin and Emby take the account's username typed back, tofa needs a
 * tofa sign-in as that account, since it also becomes the owner's tofa login, and Silo needs a
 * pairing code approved while signed in to Silo as that account.
 */
export type OwnerLinkProof = 'plexAccount' | 'typedUsername' | 'tofaSignIn' | 'siloPairing';

export function ownerLinkProof(type: ServerType): OwnerLinkProof {
  switch (type) {
    case 'plex':
      return 'plexAccount';
    case 'jellyfin':
    case 'emby':
      return 'typedUsername';
    case 'tofa':
      return 'tofaSignIn';
    case 'silo':
      return 'siloPairing';
    default:
      return assertNever(type);
  }
}
