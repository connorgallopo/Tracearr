/**
 * Silo Media Server Client
 *
 * Talks to a Silo server through its /api/v2 REST API, called with an API key as a bearer token.
 */

import { randomUUID } from 'node:crypto';
import {
  fetchJson,
  HttpClientError,
  isHttpStatus,
  jsonHeaders,
  type HttpRequestOptions,
} from '../../../utils/http.js';
import { createLogger } from '../../../utils/logger.js';
import { restAfterAnswer } from '../../../utils/pacing.js';
import { probeRefusal } from '../../../utils/ssrf.js';
import {
  NOT_NEEDED,
  cursorDate,
  type DownloadSourceDescription,
  type DownloadSourceRequest,
  type IMediaServerClient,
  type MediaLibrary,
  type MediaLibraryItem,
  type MediaProfile,
  type MediaServerConfig,
  type MediaSession,
  type MediaUser,
  type NotNeeded,
  type ServerRequests,
  type SyncCursor,
} from '../types.js';
import { LastLiveViewers } from '../shared/liveViewers.js';
import {
  parseSiloDeviceNames,
  parseSiloDownloadSource,
  parseSiloLibraries,
  parseSiloLibraryListing,
  parseSiloLiveViewer,
  parseSiloProfiles,
  parseSiloSession,
  parseSiloUsers,
  siloWatchingViewers,
  type SiloLibraryListing,
} from './parser.js';
import { isUnknownSiloState, mapSiloRequest } from './requests.js';
import type {
  SiloCatalogItem,
  SiloDevice,
  SiloDownloadEntry,
  SiloHistoryRow,
  SiloLibrary,
  SiloLibraryInsights,
  SiloLiveViewer,
  SiloPage,
  SiloProfile,
  SiloRequest,
  SiloRequestCounts,
  SiloServerIdentity,
  SiloSession,
  SiloSocketTicket,
  SiloSystemInfo,
  SiloSystemResources,
  SiloUser,
} from './types.js';

const log = createLogger('silo-client');

export const API_PATH = '/api/v2';
const TIMEOUT_MS = 10_000;
const LIVE_VIEWERS_TIMEOUT_MS = 5_000;
/** A channel without a logo in a list this new has none, so the list is not read again for it */
const LIVE_VIEWERS_FRESH_MS = 10_000;
const PAGE_LIMIT = 200;
const REQUEST_PAGE_LIMIT = 50;
const CONTENT_IDS_PER_READ = 200;
/** Least time between two requests of one listing or lookup */
const REQUEST_REST_MS = 50;
const STOP_REASON_MAX = 1024;
const MESSAGE_MAX = 2048;
const MESSAGE_TITLE_MAX = 256;
const NAMES_KEPT_MS = 10 * 60 * 1000;
const NAMES_RETRY_MS = 60 * 1000;
const PROBE_SESSION_ID = '00000000-0000-4000-8000-000000000000';
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WAIT_DEFAULT_MS = 1000;
const RATE_LIMIT_WAIT_MAX_MS = 10_000;
const RATE_LIMIT_WAIT_BUDGET_MS = 10_000;
/** A poster lookup holds one of the image proxy's fetch slots while it waits */
const POSTER_WAIT_BUDGET_MS = 2_000;
const NO_POSTER_KEPT_MS = 5 * 60 * 1000;
/** Longest wait for the request ahead: past this, a slow Silo would cost more time than sharing saves */
const POSTER_JOIN_WAIT_MS = 20;
/** What a build that lacks a request or its parameters, or a key without the scope, answers */
const REFUSED = [400, 403, 404, 422];
const REFUSAL_KEPT_MS = 60 * 60 * 1000;

export const SILO_STOP_REFUSED = 'this Silo API key cannot stop streams';
export const SILO_MESSAGE_UNDELIVERED =
  'the Silo player has no live connection that can show a message';
export const SILO_MESSAGE_STALE =
  'Silo refused the message as older than the last command the player applied';
const SESSION_GONE = 'Session not found (may have already ended)';

const MISSING_SCOPES_MESSAGE =
  'This Silo API key lacks a scope Tracearr needs. Create a key with admin:monitor:read, admin:sessions:control and libraries:read. An unscoped admin key does not work; Tracearr needs a key with exactly those three scopes.';

/** The build and contract each server's system info last gave, by server URL */
const contracts = new Map<string, { version: string; digest: string }>();

function recordContract(url: string, info: SiloSystemInfo): void {
  const seen = contracts.get(url);
  if (!seen) {
    log.info(`Silo at ${url}: build ${info.server_version}, contract ${info.contract_digest}`);
  } else if (seen.version !== info.server_version || seen.digest !== info.contract_digest) {
    log.warn(
      `Silo at ${url} changed: build ${seen.version} to ${info.server_version}, ` +
        `contract ${seen.digest} to ${info.contract_digest}`
    );
  }
  contracts.set(url, { version: info.server_version, digest: info.contract_digest });
}

/**
 * What a server refused a key, by server URL. Asked again after an hour, or once the build or the
 * key is another.
 */
type Refusals = Map<string, { version: string | undefined; token: string }>;
const countsRefused: Refusals = new Map();
/** Posters of several titles in one request */
const joinedPostersRefused: Refusals = new Map();
/** The bytes sent to each session, which builds before 2026-11-26 do not count */
const egressRefused: Refusals = new Map();
/** The live TV viewers, which builds before 0.24.2 refuse the key */
const liveViewersRefused: Refusals = new Map();

function rememberRefusal(refusals: Refusals, url: string, token: string): void {
  refusals.set(url, { version: contracts.get(url)?.version, token });
  setTimeout(() => refusals.delete(url), REFUSAL_KEPT_MS).unref();
}

function isRefused(refusals: Refusals, url: string, token: string): boolean {
  const refusal = refusals.get(url);
  return refusal?.token === token && refusal.version === contracts.get(url)?.version;
}

/** 501 is a Silo running without its live TV part */
const NO_LIVE_TV = 501;
const lastLiveViewers = new LastLiveViewers<SiloLiveViewer>();

/** A row that cannot be read is left out, so it takes no other viewer or session with it */
function readableViewers(rows: SiloLiveViewer[]): SiloLiveViewer[] {
  return rows.filter((row) => {
    try {
      parseSiloLiveViewer(row, undefined);
      return true;
    } catch (error) {
      log.warn('Silo live TV viewer could not be read, leaving it out', { err: error });
      return false;
    }
  });
}

/**
 * Names by id from a list of each server, by server URL, with the ids asked for that a read did
 * not list. After a failed read the names held stay in use, and the list is not read again before
 * retryAt.
 */
type HeldNames = Map<
  string,
  { names: Map<string, string>; unlisted: Set<string>; readAt: number; retryAt: number }
>;
const deviceNames: HeldNames = new Map();
const accountNames: HeldNames = new Map();

const usernamesOf = (users: SiloUser[]) => new Map(users.map((user) => [user.id, user.username]));

/** Downloads a listing returned, by server URL, device and episode or movie, for describeDownloadSource */
const listedDownloads = new Map<string, { entry: SiloDownloadEntry; expiresAt: number }>();
const LISTED_DOWNLOADS_KEPT_MS = 5 * 60 * 1000;

const listedDownloadKey = (url: string, deviceId: string | null, itemKey: string | null) =>
  `${url} ${deviceId} ${itemKey}`;

const POSTER_URL_MARGIN_MS = 10 * 60 * 1000;

// ponytail: one entry per movie, series, live session and TV channel per Silo server, each kept
// about a day, swept only on a listing walk or on read; add a size cap or a periodic sweep if
// memory matters
/**
 * Signed poster URLs by server URL and content id, each until shortly before it expires, or null
 * for a while after the catalog listed no poster, since the image route is unauthenticated and
 * every lookup spends the key's rate budget
 */
const posterUrls = new Map<string, { url: string | null; expiresAt: number }>();

/** Files a channel's logo with the posters, under what is no content id */
const channelLogoId = (channelId: string) => `tv-channels/${channelId}`;

const posterKey = (serverUrl: string, contentId: string) =>
  `${serverUrl.replace(/\/$/, '')} ${contentId}`;

/** Remembers a signed poster URL for an item until ten minutes before its exp; anything but a root-relative /api/v2/ URL with exp is ignored */
export function rememberPosterUrl(
  serverUrl: string,
  contentId: string,
  posterUrl: string | null | undefined
): void {
  if (!posterUrl?.startsWith('/api/v2/')) return;
  const exp = Number(new URL(posterUrl, 'http://silo').searchParams.get('exp'));
  const expiresAt = exp * 1000 - POSTER_URL_MARGIN_MS;
  if (!(expiresAt > Date.now())) return;
  posterUrls.set(posterKey(serverUrl, contentId), { url: posterUrl, expiresAt });
}

/** Keeps every request for the picture from asking Silo again */
function rememberNoPoster(serverUrl: string, contentId: string): void {
  posterUrls.set(posterKey(serverUrl, contentId), {
    url: null,
    expiresAt: Date.now() + NO_POSTER_KEPT_MS,
  });
}

function heldPosterUrl(serverUrl: string, contentId: string): string | null | undefined {
  const key = posterKey(serverUrl, contentId);
  const held = posterUrls.get(key);
  if (!held) return undefined;
  if (held.expiresAt > Date.now()) return held.url;
  posterUrls.delete(key);
  return undefined;
}

/** Null when the posters have to be asked for one at a time */
type PosterAnswer = Map<string, string | null> | null;

interface PosterBatch {
  ids: Set<string>;
  openedAt: number;
  answer: PromiseWithResolvers<PosterAnswer>;
  waited: NodeJS.Timeout;
}

/**
 * Poster lookups under way, by server URL and key. Silo allows a key 20 requests a second, so what
 * is wanted while one runs waits for it a moment and goes out together. Each request has a poster
 * waiting for it, so there are never more than the image proxy has slots. An entry lasts as long
 * as its requests.
 */
const posterLookups = new Map<
  string,
  { running: number; limitedUntil: number; waiting: PosterBatch[] }
>();

function sweepPosterUrls(): void {
  const now = Date.now();
  for (const [key, { expiresAt }] of posterUrls) {
    if (expiresAt <= now) posterUrls.delete(key);
  }
}

function rateLimitWaitMs(retryAfter: string | undefined): number {
  const seconds = retryAfter ? Number(retryAfter) : NaN;
  const waitMs =
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : RATE_LIMIT_WAIT_DEFAULT_MS;
  return Math.min(waitMs, RATE_LIMIT_WAIT_MAX_MS);
}

/** Silo answers 429 once a key sends about 30 requests in a second, which a listing walk does */
async function fetchSilo<T>(
  url: string,
  options: HttpRequestOptions,
  waitBudgetMs = RATE_LIMIT_WAIT_BUDGET_MS,
  onRateLimit?: (waitMs: number) => void
): Promise<T> {
  let waitedMs = 0;
  for (let retries = 0; ; retries++) {
    try {
      return await fetchJson<T>(url, { ...options, service: 'silo' });
    } catch (error) {
      if (!isHttpStatus(error, 429) || retries === RATE_LIMIT_RETRIES) throw error;
      const waitMs = rateLimitWaitMs(error.retryAfter);
      if (waitedMs + waitMs > waitBudgetMs) throw error;
      waitedMs += waitMs;
      onRateLimit?.(waitMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

/** Silo's length limits count characters, so an emoji is never cut in half */
const cutTo = (text: string, max: number) => Array.from(text).slice(0, max).join('');

const failureOf = (error: unknown) =>
  error instanceof HttpClientError ? error.statusCode : errorMessage(error, 'unknown error');

type LibraryPage = { items: MediaLibraryItem[]; totalCount: number; rawCount: number };

function pageOf(
  items: MediaLibraryItem[],
  options: { offset?: number; limit?: number } | undefined
): LibraryPage {
  const offset = options?.offset ?? 0;
  const page = items.slice(offset, offset + (options?.limit ?? PAGE_LIMIT));
  return { items: page, totalCount: items.length, rawCount: page.length };
}

/** The titles of each library by library id, or null when the answer is not one to count by */
function titlesByLibrary(body: SiloLibraryInsights | null): Map<string, number> | null {
  if (!Array.isArray(body?.libraries)) return null;
  const titles = new Map<string, number>();
  for (const { library_id: id, titles: count } of body.libraries) {
    // Silo leaves an empty library out instead of answering zero
    if (typeof id !== 'string' || !Number.isSafeInteger(count) || count <= 0) return null;
    titles.set(id, count);
  }
  return titles;
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

export class SiloClient implements IMediaServerClient {
  public readonly serverType = 'silo' as const;
  readonly url: string;
  private readonly token: string;
  /**
   * Each library's parsed listing, by library id, or library id and date for what was added
   * since. A sync builds its own client, so a listing lives one sync, and every parsed item of
   * one library is held at once.
   */
  private readonly listings = new Map<string, Promise<SiloLibraryListing>>();
  /** The counts could not be read, so the rest of the sync lists the titles without asking again */
  private countsFailed = false;
  /** Profile lists getUsers read, each handed once to getAccountProfiles so a sync reads them once */
  private readonly readProfiles = new Map<string, SiloProfile[]>();

  constructor(config: MediaServerConfig) {
    this.url = config.url.replace(/\/$/, '');
    this.token = config.token;
  }

  private request<T>(
    path: string,
    init: HttpRequestOptions = {},
    waitBudgetMs?: number,
    onRateLimit?: (waitMs: number) => void
  ): Promise<T> {
    return fetchSilo<T>(
      `${this.url}${API_PATH}${path}`,
      { ...init, headers: jsonHeaders(this.token) },
      waitBudgetMs,
      onRateLimit
    );
  }

  /** Silo answers these without a key */
  private publicRequest<T>(path: string): Promise<T> {
    return fetchSilo<T>(`${this.url}${API_PATH}${path}`, {
      headers: jsonHeaders(),
      timeout: TIMEOUT_MS,
    });
  }

  /** Every page of a listing, or the pages up to one readOn turns down */
  private async listAll<T>(
    path: string,
    timeout?: number,
    readOn: (page: T[]) => boolean = () => true,
    limit = PAGE_LIMIT
  ): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes('?') ? '&' : '?';
    let cursor: string | undefined;
    do {
      const requestedAt = Date.now();
      const page: SiloPage<T> = await this.request<SiloPage<T>>(
        `${path}${separator}limit=${limit}` +
          (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
        { timeout }
      );
      const answeredAt = Date.now();
      items.push(...page.items);
      cursor = page.page?.has_more && readOn(page.items) ? page.page.next_cursor : undefined;
      if (cursor) await restAfterAnswer(requestedAt, answeredAt, REQUEST_REST_MS);
    } while (cursor);
    return items;
  }

  async systemInfo(): Promise<SiloSystemInfo> {
    const info = await this.publicRequest<SiloSystemInfo>('/system/info');
    recordContract(this.url, info);
    return info;
  }

  async getSessions(sessionKey?: string): Promise<MediaSession[]> {
    const [listed, { viewers, refused }] = await Promise.all([
      this.listAll<SiloSession>('/admin/sessions', TIMEOUT_MS),
      this.getLiveViewers(),
    ]);
    // A proxy in front of a Silo that restarts can refuse too, but then the sessions fail with it
    if (refused) rememberRefusal(liveViewersRefused, this.url, this.token);
    const rows = listed.filter((row) => sessionKey === undefined || row.session_id === sessionKey);
    for (const row of rows) {
      if (row.media_item_id) rememberPosterUrl(this.url, row.media_item_id, row.poster_url);
    }
    const [names, usernames] = await Promise.all([
      this.getDeviceNames(rows.flatMap((row) => (row.device_id ? [row.device_id] : []))),
      this.getAccountNames(viewers.map((viewer) => viewer.user_id)),
    ]);
    return [
      ...rows.map((row) =>
        parseSiloSession(row, row.device_id ? names.get(row.device_id) : undefined)
      ),
      ...siloWatchingViewers(viewers, listed)
        .map((viewer) => parseSiloLiveViewer(viewer, usernames.get(viewer.user_id)))
        .filter((session) => sessionKey === undefined || session.sessionKey === sessionKey),
    ];
  }

  /**
   * Who watches tuner and playlist channels, which /admin/sessions leaves out. Never rejects: a
   * list that cannot be read, or is refused, leaves the viewers it last gave.
   */
  private async getLiveViewers(): Promise<{ viewers: SiloLiveViewer[]; refused: boolean }> {
    let refused = false;
    if (!isRefused(liveViewersRefused, this.url, this.token)) {
      try {
        const answer = await this.request<{ viewers: SiloLiveViewer[] }>(
          '/admin/tv/streams',
          { timeout: LIVE_VIEWERS_TIMEOUT_MS },
          0
        );
        const viewers = readableViewers(answer.viewers);
        for (const viewer of viewers) {
          rememberPosterUrl(this.url, channelLogoId(viewer.channel_id), viewer.channel_logo_url);
        }
        lastLiveViewers.remember(this.url, viewers);
        return { viewers, refused };
      } catch (error) {
        refused = isHttpStatus(error, ...REFUSED);
        if (!refused && !isHttpStatus(error, NO_LIVE_TV)) {
          log.warn('Silo live TV viewers could not be read, listing those last read', {
            err: error,
          });
        }
      }
    }
    return { viewers: lastLiveViewers.recall(this.url), refused };
  }

  /** A signed link to a channel's logo, or null: Silo gives one only while the channel is watched */
  async getChannelLogoUrl(channelId: string): Promise<string | null> {
    const id = channelLogoId(channelId);
    if (
      heldPosterUrl(this.url, id) === undefined &&
      !lastLiveViewers.isFresh(this.url, LIVE_VIEWERS_FRESH_MS)
    ) {
      await this.getLiveViewers();
    }
    const held = heldPosterUrl(this.url, id);
    if (held === undefined) rememberNoPoster(this.url, id);
    return held ?? null;
  }

  /** Device names by device id from /admin/devices */
  getDeviceNames(deviceIds: string[]): Promise<Map<string, string>> {
    return this.namesOf(deviceIds, {
      held: deviceNames,
      read: async () => parseSiloDeviceNames(await this.listAll<SiloDevice>('/admin/devices')),
      failure: 'Silo devices could not be read, naming players by the names last read',
    });
  }

  /** Usernames by account id, for rows that name only the account */
  private getAccountNames(accountIds: string[]): Promise<Map<string, string>> {
    return this.namesOf(accountIds, {
      held: accountNames,
      read: async () => usernamesOf(await this.listAll<SiloUser>('/admin/users', TIMEOUT_MS)),
      failure: 'Silo accounts could not be read, naming live TV viewers by the names last read',
    });
  }

  /**
   * Read again after ten minutes, or sooner for an id no read was asked about, but not within a
   * minute of a failed read
   */
  private async namesOf(
    ids: string[],
    list: { held: HeldNames; read: () => Promise<Map<string, string>>; failure: string }
  ): Promise<Map<string, string>> {
    const held = list.held.get(this.url);
    const now = Date.now();
    if (
      ids.length === 0 ||
      (held &&
        (now < held.retryAt ||
          (now - held.readAt < NAMES_KEPT_MS &&
            ids.every((id) => held.names.has(id) || held.unlisted.has(id)))))
    ) {
      return held?.names ?? new Map();
    }
    try {
      const names = await list.read();
      const unlisted = new Set([...(held?.unlisted ?? []), ...ids].filter((id) => !names.has(id)));
      list.held.set(this.url, { names, unlisted, readAt: now, retryAt: 0 });
      return names;
    } catch (error) {
      log.warn(list.failure, { err: error });
      const names = held?.names ?? new Map<string, string>();
      list.held.set(this.url, {
        names,
        unlisted: held?.unlisted ?? new Set(),
        readAt: held?.readAt ?? 0,
        retryAt: now + NAMES_RETRY_MS,
      });
      return names;
    }
  }

  /** One page of finished plays, newest ended first; every page of one walk repeats endedAfter, since Silo binds the cursor to it */
  getPlaybackHistoryPage(
    endedAfter: Date | null,
    cursor: string | null
  ): Promise<SiloPage<SiloHistoryRow>> {
    return this.request<SiloPage<SiloHistoryRow>>(
      `/admin/playback-history?limit=${PAGE_LIMIT}` +
        (endedAfter ? `&ended_after=${encodeURIComponent(endedAfter.toISOString())}` : '') +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
      { timeout: TIMEOUT_MS }
    );
  }

  /** Each account's profiles are read too, for its primary profile's picture */
  async getUsers(): Promise<MediaUser[]> {
    const users = await this.listAll<SiloUser>('/admin/users');
    // A renamed account would otherwise get its old name back from the next live TV viewer
    accountNames.set(this.url, {
      names: usernamesOf(users),
      unlisted: new Set(),
      readAt: Date.now(),
      retryAt: 0,
    });
    const profiles = new Map<string, SiloProfile[]>();
    try {
      for (const user of users) profiles.set(user.id, await this.listProfiles(user.id));
    } catch (error) {
      log.warn('Silo profiles could not be read, leaving user pictures as they are', {
        err: error,
      });
      return parseSiloUsers(users, null);
    }
    for (const [accountId, list] of profiles) this.readProfiles.set(accountId, list);
    return parseSiloUsers(users, profiles);
  }

  async getAccountProfiles(accountExternalId: string): Promise<MediaProfile[]> {
    const held = this.readProfiles.get(accountExternalId);
    this.readProfiles.delete(accountExternalId);
    return parseSiloProfiles(
      held ?? (await this.listProfiles(accountExternalId)),
      accountExternalId
    );
  }

  private async listProfiles(accountId: string, waitBudgetMs?: number): Promise<SiloProfile[]> {
    // Silo refuses query parameters the endpoint does not declare, and this one declares no paging
    const { items } = await this.request<SiloPage<SiloProfile>>(
      `/admin/users/${encodeURIComponent(accountId)}/profiles`,
      {},
      waitBudgetMs
    );
    return items;
  }

  /** An uploaded avatar's signed link, read when the picture is fetched; null for any other avatar */
  async getAvatarUrl(accountId: string, profileId: string): Promise<string | null> {
    const profiles = await this.listProfiles(accountId, POSTER_WAIT_BUDGET_MS);
    const profile = profiles.find((p) => p.id === profileId);
    return profile?.avatar_source === 'upload' && profile.avatar_url?.startsWith('/api/v2/')
      ? profile.avatar_url
      : null;
  }

  /** Whether the account is the server's owner, the account Silo's first-run setup made */
  async isServerOwner(accountId: string): Promise<boolean> {
    const users = await this.listAll<SiloUser>('/admin/users');
    return users.some((user) => user.id === accountId && user.is_owner);
  }

  /** include_hidden, so a library the key's own profile hid is still synced */
  async getLibraries(): Promise<MediaLibrary[]> {
    const { items } = await this.request<SiloPage<SiloLibrary>>(
      '/user/libraries?include_hidden=true'
    );
    return parseSiloLibraries(items);
  }

  async testConnection(): Promise<boolean> {
    try {
      await this.systemInfo();
      await this.request<SiloPage<SiloSession>>('/admin/sessions?limit=1', {
        timeout: TIMEOUT_MS,
      });
      return true;
    } catch {
      return false;
    }
  }

  async getServerIdentity(): Promise<string | null> {
    return (await this.publicRequest<SiloServerIdentity>('/system/identity')).server_id;
  }

  async getSoftwareVersion(): Promise<string | null> {
    return (await this.systemInfo()).server_version;
  }

  /** Reads nothing: a download is described from the listing that found it, while it is held */
  async describeDownloadSource(request: DownloadSourceRequest): Promise<DownloadSourceDescription> {
    const listed = listedDownloads.get(
      listedDownloadKey(this.url, request.deviceId, request.itemKey)
    );
    return parseSiloDownloadSource(
      request,
      listed && listed.expiresAt > Date.now() ? listed.entry : undefined
    );
  }

  /** Downloads created after a time, newest first; the pages stop at the first that reaches back past it */
  async getDownloadsAfter(after: Date): Promise<SiloDownloadEntry[]> {
    const now = Date.now();
    for (const [key, { expiresAt }] of listedDownloads) {
      if (expiresAt <= now) listedDownloads.delete(key);
    }
    const isNewer = (entry: SiloDownloadEntry) => Date.parse(entry.created_at) > after.getTime();
    const entries = (
      await this.listAll<SiloDownloadEntry>('/admin/downloads/entries', TIMEOUT_MS, (page) =>
        page.every(isNewer)
      )
    ).filter(isNewer);
    const held = new Set<string>();
    for (const entry of entries) {
      const key = listedDownloadKey(
        this.url,
        entry.device_id,
        entry.episode_id ?? entry.content_id
      );
      if (held.has(key)) continue;
      held.add(key);
      listedDownloads.set(key, { entry, expiresAt: now + LISTED_DOWNLOADS_KEPT_MS });
    }
    return entries;
  }

  getSocketTicket(): Promise<SiloSocketTicket> {
    return this.request<SiloSocketTicket>('/events/ws-ticket', {
      method: 'POST',
      timeout: TIMEOUT_MS,
    });
  }

  /** The live sessions with the bytes sent to each, or null from a build that does not count them */
  async getSessionTraffic(): Promise<SiloSession[] | null> {
    if (isRefused(egressRefused, this.url, this.token)) return null;
    try {
      return await this.listAll<SiloSession>('/admin/sessions?include_egress=true', TIMEOUT_MS);
    } catch (error) {
      if (!isHttpStatus(error, ...REFUSED)) throw error;
      rememberRefusal(egressRefused, this.url, this.token);
      return null;
    }
  }

  getSystemResources(): Promise<SiloSystemResources> {
    return this.request<SiloSystemResources>('/admin/system/resources', { timeout: TIMEOUT_MS });
  }

  /**
   * Silo refuses a command whose sequence is below the session's latest, so the time is used, as
   * Silo Web does. A 409 is not retried.
   */
  async sendMessage(sessionId: string, message: string, title?: string): Promise<void> {
    try {
      await this.request<unknown>(`/admin/sessions/${encodeURIComponent(sessionId)}/message`, {
        method: 'POST',
        body: JSON.stringify({
          command_id: randomUUID(),
          sequence: Date.now(),
          message: cutTo(message, MESSAGE_MAX),
          ...(title ? { title: cutTo(title, MESSAGE_TITLE_MAX) } : {}),
        }),
        timeout: TIMEOUT_MS,
      });
    } catch (error) {
      if (isHttpStatus(error, 404)) throw new Error(SESSION_GONE);
      if (isHttpStatus(error, 409)) {
        throw new Error(
          error.latestSequence === undefined ? SILO_MESSAGE_UNDELIVERED : SILO_MESSAGE_STALE
        );
      }
      throw new Error(`Failed to send the message: ${failureOf(error)}`);
    }
  }

  async terminateSession(sessionId: string, reason?: string): Promise<boolean> {
    try {
      await this.request<unknown>(`/admin/sessions/${encodeURIComponent(sessionId)}/terminate`, {
        method: 'POST',
        body: JSON.stringify(reason ? { reason: cutTo(reason, STOP_REASON_MAX) } : {}),
        timeout: TIMEOUT_MS,
      });
      return true;
    } catch (error) {
      if (isHttpStatus(error, 403)) throw new Error(SILO_STOP_REFUSED);
      if (isHttpStatus(error, 404)) throw new Error(SESSION_GONE);
      throw new Error(`Failed to stop the session: ${failureOf(error)}`);
    }
  }

  private listing(libraryId: string, addedAfter?: Date): Promise<SiloLibraryListing> {
    const since = addedAfter?.toISOString();
    return this.listings.getOrInsertComputed(
      since ? `${libraryId}:${since}` : libraryId,
      async () => {
        const catalog = await this.listAll<SiloCatalogItem>(
          `/admin/catalog/items?library_id=${encodeURIComponent(libraryId)}` +
            (since ? `&added_after=${encodeURIComponent(since)}` : '')
        );
        this.rememberPosters(catalog);
        return parseSiloLibraryListing(catalog, libraryId);
      }
    );
  }

  private rememberPosters(catalog: SiloCatalogItem[]): void {
    sweepPosterUrls();
    for (const item of catalog) {
      const contentId = item.type === 'episode' ? item.series_id : item.content_id;
      if (contentId) rememberPosterUrl(this.url, contentId, item.poster_url);
    }
  }

  /**
   * How many movies and series a library holds, without its episodes. Never zero for a number
   * that could not be read: a library Silo gave no number for is empty only once its listing is.
   */
  private async countTitles(libraryId: string): Promise<number> {
    const titles = await this.readTitleCounts();
    const counted = titles?.get(libraryId);
    if (counted !== undefined) return counted;
    const library = `/admin/catalog/items?library_id=${encodeURIComponent(libraryId)}`;
    if (titles) {
      const { items } = await this.request<SiloPage<SiloCatalogItem>>(`${library}&limit=1`);
      if (items.length === 0) return 0;
    }
    const series = await this.listAll<SiloCatalogItem>(`${library}&type=series`);
    const movies = await this.listAll<SiloCatalogItem>(`${library}&type=movie`);
    this.rememberPosters([...series, ...movies]);
    return series.length + movies.length;
  }

  /**
   * Null when Silo gave no counts to go by. A library that was just disabled may still be counted.
   * An answer counts every library but serves one: what is added while that one is synced would
   * hide a title gone from the next.
   */
  private async readTitleCounts(): Promise<Map<string, number> | null> {
    if (this.countsFailed) return null;
    if (isRefused(countsRefused, this.url, this.token)) return null;

    const today = new Date();
    // Silo counts the titles it first saw before the end of the window by its own clock, so the
    // end lies far enough ahead for a clock that differs from this one
    const inAYear = new Date(today);
    inAYear.setUTCFullYear(today.getUTCFullYear() + 1);
    let titles: Map<string, number> | null = null;
    try {
      const answer = await this.request<SiloLibraryInsights | null>(
        `/admin/insights/library?range=custom&from_date=${isoDay(today)}&to_date=${isoDay(inAYear)}`
      );
      titles = titlesByLibrary(answer);
      if (!titles) log.warn('Silo gave title counts that cannot be read, listing the titles');
    } catch (error) {
      if (isHttpStatus(error, ...REFUSED)) {
        rememberRefusal(countsRefused, this.url, this.token);
        log.info(`Silo at ${this.url} gives no title counts, listing the titles`, { err: error });
      } else {
        log.warn('Silo title counts could not be read, listing the titles', { err: error });
      }
    }
    this.countsFailed = titles === null;
    return titles;
  }

  /** A signed poster URL for an item, or null when Silo lists no poster for it on its own API */
  async getPosterUrl(contentId: string): Promise<string | null> {
    const held = heldPosterUrl(this.url, contentId);
    if (held !== undefined) return held;
    const answer = (await this.lookUpPoster(contentId)) ?? (await this.readPosterUrls([contentId]));
    return answer?.get(contentId) ?? null;
  }

  private lookUpPoster(contentId: string): Promise<PosterAnswer> {
    if (isRefused(joinedPostersRefused, this.url, this.token)) return Promise.resolve(null);
    const key = `${this.url} ${this.token}`;
    const lookups = posterLookups.getOrInsertComputed(key, () => ({
      running: 0,
      limitedUntil: 0,
      waiting: [],
    }));

    const next = () => {
      lookups.running--;
      const [batch] = lookups.waiting;
      if (batch) send(batch);
      else if (lookups.running === 0) posterLookups.delete(key);
    };
    const run = (ids: string[], timeoutMs: number) => {
      lookups.running++;
      const answer = this.readPosterUrls(ids, timeoutMs, (waitMs) => {
        lookups.limitedUntil = Date.now() + waitMs;
      });
      answer.then(next, next);
      return answer;
    };
    const send = (batch: PosterBatch) => {
      clearTimeout(batch.waited);
      lookups.waiting.splice(lookups.waiting.indexOf(batch), 1);
      batch.answer.resolve(run([...batch.ids], TIMEOUT_MS - (Date.now() - batch.openedAt)));
    };

    // Asked now, Silo would refuse these too
    const leave = (batch: PosterBatch) => {
      const limitedMs = lookups.limitedUntil - Date.now();
      if (limitedMs > 0) batch.waited = setTimeout(() => leave(batch), limitedMs);
      else send(batch);
    };

    if (lookups.running === 0) return run([contentId], TIMEOUT_MS);
    let batch = lookups.waiting.at(-1);
    if (!batch || batch.ids.size === CONTENT_IDS_PER_READ) {
      const opened: PosterBatch = {
        ids: new Set(),
        openedAt: Date.now(),
        answer: Promise.withResolvers(),
        waited: setTimeout(() => leave(opened), POSTER_JOIN_WAIT_MS),
      };
      lookups.waiting.push(opened);
      batch = opened;
    }
    batch.ids.add(contentId);
    return batch.answer.promise;
  }

  /**
   * The poster of each id, null for one Silo lists none for. Null altogether for several ids that
   * failed together or got other titles, as each may still be answered alone. Not after a timeout
   * or a rate limit, which asking for each would only add to.
   */
  private async readPosterUrls(
    contentIds: string[],
    timeout = TIMEOUT_MS,
    onRateLimit?: (waitMs: number) => void
  ): Promise<PosterAnswer> {
    const joined = contentIds.length > 1;
    const query = contentIds.map((id) => `content_ids=${encodeURIComponent(id)}`).join('&');
    let items: SiloCatalogItem[];
    try {
      ({ items } = await this.request<SiloPage<SiloCatalogItem>>(
        `/admin/catalog/items?${query}` + (joined ? `&limit=${contentIds.length}` : ''),
        { timeout },
        POSTER_WAIT_BUDGET_MS,
        onRateLimit
      ));
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      if (!joined || timedOut || isHttpStatus(error, 429)) throw error;
      if (isHttpStatus(error, ...REFUSED)) {
        rememberRefusal(joinedPostersRefused, this.url, this.token);
      }
      return null;
    }
    const listed = new Map(items.map((item) => [item.content_id, item.poster_url]));
    if (joined && [...listed.keys()].some((id) => !contentIds.includes(id))) {
      rememberRefusal(joinedPostersRefused, this.url, this.token);
      return null;
    }
    return new Map(
      contentIds.map((contentId) => {
        const posterUrl = listed.get(contentId);
        if (posterUrl?.startsWith('/api/v2/')) {
          rememberPosterUrl(this.url, contentId, posterUrl);
          return [contentId, posterUrl];
        }
        rememberNoPoster(this.url, contentId);
        return [contentId, null];
      })
    );
  }

  async getLibraryItems(
    libraryId: string,
    options?: { offset?: number; limit?: number; countOnly?: boolean }
  ): Promise<LibraryPage> {
    if (options?.countOnly) {
      return { items: [], totalCount: await this.countTitles(libraryId), rawCount: 0 };
    }
    return pageOf((await this.listing(libraryId)).items, options);
  }

  async getLibraryLeaves(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<LibraryPage> {
    return pageOf((await this.listing(libraryId)).episodes, options);
  }

  async getLibrarySeasons(
    libraryId: string,
    options?: { offset?: number; limit?: number }
  ): Promise<LibraryPage> {
    return pageOf((await this.listing(libraryId)).seasons, options);
  }

  async getLibraryItemsSince(
    libraryId: string,
    since: SyncCursor
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number; feed: NotNeeded }> {
    const { items } = await this.listing(libraryId, cursorDate(since));
    return { items, totalCount: items.length, feed: NOT_NEEDED };
  }

  async getLibraryLeavesSince(
    libraryId: string,
    since: SyncCursor
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const { episodes } = await this.listing(libraryId, cursorDate(since));
    return { items: episodes, totalCount: episodes.length };
  }

  /**
   * The seasons of the episodes added since, each dated by the earliest of those: only the sync
   * knows whether a season has older ones
   */
  async getLibrarySeasonsSince(
    libraryId: string,
    since: SyncCursor
  ): Promise<{ items: MediaLibraryItem[]; totalCount: number }> {
    const { seasons } = await this.listing(libraryId, cursorDate(since));
    return { items: seasons, totalCount: seasons.length };
  }

  // The sync finds removals with a full scan when the count drops
  async countLibrary(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  async listRatingKeys(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  async getItemsByRatingKey(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  // Silo lists changes by date
  async getLibraryRevision(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  // Silo has no music
  async getLibraryAlbums(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  // Silo has no music
  async getLibraryAlbumsSince(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  // The catalog lists only files that are present
  async checkFilesExist(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  /**
   * Movies, series and episodes are looked up by id. A season is no catalog item, so it is never
   * found, which is right for one a complete listing of the library left out.
   */
  async findExistingRatingKeys(
    ratingKeys: string[],
    library: { id: string; type: string }
  ): Promise<Set<string>> {
    const ids = ratingKeys.filter((key) => !key.includes('/season/'));
    const found = new Set<string>();
    for (let start = 0; start < ids.length; start += CONTENT_IDS_PER_READ) {
      const requestedAt = Date.now();
      const query = ids
        .slice(start, start + CONTENT_IDS_PER_READ)
        .map((id) => `content_ids=${encodeURIComponent(id)}`)
        .join('&');
      const listed = await this.listAll<SiloCatalogItem>(`/admin/catalog/items?${query}`);
      const answeredAt = Date.now();
      for (const item of listed) {
        rememberPosterUrl(this.url, item.content_id, item.poster_url);
        if (item.library_ids.includes(library.id)) found.add(item.content_id);
      }
      if (start + CONTENT_IDS_PER_READ < ids.length) {
        await restAfterAnswer(requestedAt, answeredAt, REQUEST_REST_MS);
      }
    }
    return found;
  }

  /** The counts say whether requests are on; the list answers either way */
  async getRequests(): Promise<ServerRequests> {
    const [counts, version] = await Promise.all([
      this.request<SiloRequestCounts>('/admin/requests/counts', { timeout: TIMEOUT_MS }),
      this.getSoftwareVersion(),
    ]);
    if (counts.requests_enabled === false) return { requestsOn: false, version };
    const [rows, users] = await Promise.all([
      this.listAll<SiloRequest>('/admin/requests', TIMEOUT_MS, undefined, REQUEST_PAGE_LIMIT),
      this.listAll<SiloUser>('/admin/users'),
    ]);
    const usernames = usernamesOf(users);
    return {
      requestsOn: true,
      version,
      requests: rows.flatMap((row) => mapSiloRequest(row, usernames) ?? []),
      unmappedIds: rows.filter((row) => isUnknownSiloState(row.state)).map((row) => row.id),
    };
  }

  async getRequestPosterPath(): Promise<NotNeeded> {
    return NOT_NEEDED;
  }

  static readonly AdminVerifyError = {
    CONNECTION_FAILED: 'CONNECTION_FAILED',
    INVALID_KEY: 'INVALID_KEY',
    MISSING_SCOPES: 'MISSING_SCOPES',
  } as const;

  /** Key-less /system/info: null for a Silo /api/v2 server, else the refusal message */
  static async checkSiloServer(serverUrl: string): Promise<string | null> {
    const url = serverUrl.replace(/\/$/, '');
    const refusal = probeRefusal(url);
    if (refusal) return refusal;

    let info: SiloSystemInfo;
    try {
      info = await fetchSilo<SiloSystemInfo>(`${url}${API_PATH}/system/info`, {
        headers: jsonHeaders(),
        timeout: TIMEOUT_MS,
      });
    } catch (error) {
      return `Cannot reach Silo server at ${url}. ${errorMessage(error, 'Unable to connect to server')}`;
    }
    if (info.api_major !== 2) return `${url} does not answer as a Silo server with API version 2.`;
    recordContract(url, info);
    return null;
  }

  /**
   * The system info needs no key, so an unreachable server is told apart from a rejected key.
   * A key without admin:sessions:control or libraries:read still reads sessions and gets a socket
   * ticket, so the library list and a stop of a session that does not exist check those two: the
   * stop answers 404 with the scope and 403 without it.
   */
  static async verifyServerAdmin(
    token: string,
    serverUrl: string
  ): Promise<{ success: true } | { success: false; code: string; message: string }> {
    const url = serverUrl.replace(/\/$/, '');
    const fail = (code: string, message: string) => ({ success: false as const, code, message });

    const refusal = await SiloClient.checkSiloServer(url);
    if (refusal) return fail(SiloClient.AdminVerifyError.CONNECTION_FAILED, refusal);

    const client = new SiloClient({ url, token });
    const timeout = TIMEOUT_MS;
    try {
      await client.request<SiloPage<SiloSession>>('/admin/sessions?limit=1', { timeout });
      await client.getSocketTicket();
      await client.request<SiloPage<SiloLibrary>>('/user/libraries', { timeout });
      await client
        .request<unknown>(`/admin/sessions/${PROBE_SESSION_ID}/terminate`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Tracearr key check' }),
          timeout,
        })
        .catch((error: unknown) => {
          if (!isHttpStatus(error, 404)) throw error;
        });
      return { success: true };
    } catch (error) {
      if (isHttpStatus(error, 401)) {
        return fail(
          SiloClient.AdminVerifyError.INVALID_KEY,
          'Silo rejected this API key (it may be invalid, revoked or expired).'
        );
      }
      if (isHttpStatus(error, 403)) {
        return fail(SiloClient.AdminVerifyError.MISSING_SCOPES, MISSING_SCOPES_MESSAGE);
      }
      return fail(
        SiloClient.AdminVerifyError.CONNECTION_FAILED,
        `Could not verify the API key on Silo server at ${url}. ${errorMessage(error, 'Unable to verify the API key')}`
      );
    }
  }
}
