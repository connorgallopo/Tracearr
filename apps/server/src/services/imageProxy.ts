/**
 * Image proxy service for Plex/Jellyfin images
 *
 * Fetches images from media servers, resizes them, and caches to disk.
 * This avoids CORS issues and reduces bandwidth to media servers.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, writeFile, rename, stat as fsStat, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { and, eq, isNull } from 'drizzle-orm';
import {
  POSTER_IMAGE_SIZE,
  SERVER_PROFILES,
  SQUARE_POSTER_SIZE,
  TIME_MS,
  assertNever,
  isDirectAvatarUrl,
  isProxiableAvatarUrl,
  type RequestServiceType,
  type ServerType,
} from '@tracearr/shared';
import { db } from '../db/client.js';
import { servers, libraryItems, mediaRequests, requestServices } from '../db/schema.js';
import { HttpClientError, isHttpStatus, isUnavailable } from '../utils/http.js';
import { assertSafeProbeUrl, SsrfBlockedError } from '../utils/ssrf.js';
import { cacheWriteAllowed, noteCacheWrite } from './imageCacheGuard.js';
import { mediaBrowserTokenHeader } from './mediaServer/shared/baseMediaServerClient.js';
import { SiloClient } from './mediaServer/silo/client.js';
import {
  parseSiloAvatarPath,
  parseSiloChannelLogoPath,
  parseSiloPosterPath,
  SILO_PRESET_AVATAR_PATH,
  SILO_REQUEST_POSTER_PATH,
} from './mediaServer/silo/parser.js';

// libvips defaults its thread pool to the core count, so one background
// precache walk can own every core of a small box. Inputs are server-resized
// thumbnails now; one thread is plenty and the poller keeps its CPU.
sharp.concurrency(1);
// Token encryption removed - tokens now stored in plain text (DB is localhost-only)

// Cache directory, sharded by the first two hex chars of the cache key so no
// single directory holds every cached file. The Docker images set
// IMAGE_CACHE_DIR to a mounted volume; without it the cache lives on the
// container's writable layer and is lost on recreate.
export const IMAGE_CACHE_DIR =
  process.env.IMAGE_CACHE_DIR ?? join(process.cwd(), 'data', 'image-cache');
/** Holds the downloaded world map, which is no poster: services/basemapDownload.ts looks after it. */
export const BASEMAP_FOLDER = 'basemap';
const CACHE_TTL_MS = TIME_MS.DAY;

// Ensure cache directory exists
if (!existsSync(IMAGE_CACHE_DIR)) {
  mkdirSync(IMAGE_CACHE_DIR, { recursive: true });
}

// Fallback SVG placeholders
const FALLBACK_POSTER = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
  <rect width="300" height="450" fill="#1a1a2e"/>
  <g transform="translate(110, 180)" fill="#4a4a6a">
    <rect x="0" y="0" width="80" height="100" rx="4"/>
    <circle cx="40" cy="35" r="15"/>
    <path d="M10 75 L35 50 L50 65 L70 45 L90 75 Z" fill="#3a3a5a"/>
  </g>
  <text x="150" y="320" text-anchor="middle" fill="#6a6a8a" font-family="system-ui" font-size="14">No Image</text>
</svg>`;

const FALLBACK_AVATAR = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">
  <rect width="100" height="100" fill="#1a1a2e" rx="50"/>
  <circle cx="50" cy="38" r="18" fill="#4a4a6a"/>
  <ellipse cx="50" cy="85" rx="28" ry="22" fill="#4a4a6a"/>
</svg>`;

const FALLBACK_ART = `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="280" viewBox="0 0 500 280">
  <defs>
    <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" style="stop-color:#1a1a2e"/>
      <stop offset="100%" style="stop-color:#0f0f1a"/>
    </linearGradient>
  </defs>
  <rect width="500" height="280" fill="url(#grad)"/>
</svg>`;

export type FallbackType = 'poster' | 'avatar' | 'art';

interface ProxyOptions {
  serverId: string;
  imagePath: string;
  width?: number;
  height?: number;
  fallback?: FallbackType;
  /** Cache-busting fingerprint from posterVersionFor; presence marks the cache entry immutable. */
  version?: string;
  /** Web grid only: race the miss against the LQIP placeholder after 2 s. Everything else waits for the real image. */
  lqip?: boolean;
  /** Background warms: skip the original-size retry. A struggling transcoder
   *  must not be answered with a larger request; the next pass re-warms
   *  whatever this one missed. */
  resizedOnly?: boolean;
}

interface ProxyResult {
  data: Buffer;
  contentType: string;
  cached: boolean;
  /** Overrides the caller's default Cache-Control (used for the LQIP degraded response). */
  cacheControl?: string;
  /** The upstream fetch failed and this is a placeholder. Background warms
   *  turn it into an error; live requests render it. */
  degraded?: boolean;
  /** Why a degraded result failed. itemFault: the server gave an answer about this image (or the
   *  path was refused before asking), so the image is the problem rather than the server. */
  failure?: { reason: string; itemFault: boolean };
}

/**
 * Neutral placeholder color used when no dominant color is known yet.
 */
const NEUTRAL_PLACEHOLDER_COLOR = '#27272a';

// A waiter stuck behind the fetch semaphore this long gets served the LQIP
// placeholder instead; the real pipeline keeps running in the background.
const SEMAPHORE_WAIT_TIMEOUT_MS = 2000;

// Cache-Control for degraded responses (LQIP placeholder, error fallback SVG):
// short-lived and never immutable, so a transient upstream failure or a slow
// pipeline can't get pinned into a versioned request's normally-year-long cache.
const DEGRADED_CACHE_CONTROL = 'public, max-age=15';

interface CacheKeyInfo {
  fileName: string;
  shard: string;
  versioned: boolean;
}

/**
 * Build the sharded cache key/path info for a request. Versioned entries
 * (a `v=` fingerprint was supplied) get a `:v<hash>` suffix on the filename
 * so cleanup can tell them apart from unversioned entries at a glance.
 */
function buildCacheKeyInfo(
  serverId: string,
  imagePath: string,
  width: number,
  height: number,
  version?: string
): CacheKeyInfo {
  const baseHash = createHash('sha256')
    .update(`${serverId}:${imagePath}:${width}:${height}`)
    .digest('hex')
    .slice(0, 16);
  const shard = baseHash.slice(0, 2);
  const versioned = Boolean(version);
  const fileName = versioned ? `${baseHash}:v${version}.webp` : `${baseHash}.webp`;
  return { fileName, shard, versioned };
}

export function isVersionedFileName(fileName: string): boolean {
  // Orphaned tmp files from a failed write inherit the `:v<hash>` substring
  // when the source entry was versioned, so `.tmp.` must win over that check
  // or they'd be treated as immutable and never swept.
  if (fileName.includes('.tmp.')) return false;
  return fileName.includes(':v');
}

/**
 * Get fallback SVG buffer
 */
function getFallbackImage(type: FallbackType, _width: number, _height: number): Buffer {
  let svg: string;
  switch (type) {
    case 'avatar':
      svg = FALLBACK_AVATAR;
      break;
    case 'art':
      svg = FALLBACK_ART;
      break;
    case 'poster':
    default:
      svg = FALLBACK_POSTER;
      break;
  }

  // Return the SVG resized to requested dimensions
  return Buffer.from(svg);
}

async function readFromCache(cachePath: string, versioned: boolean): Promise<ProxyResult | null> {
  let stats;
  try {
    stats = await fsStat(cachePath);
  } catch {
    return null;
  }

  const isFresh = versioned || Date.now() - stats.mtimeMs < CACHE_TTL_MS;
  if (!isFresh) return null;

  try {
    const data = await readFile(cachePath);
    return { data, contentType: 'image/webp', cached: true };
  } catch {
    return null;
  }
}

// A pass over an unwritable directory fails once per poster, so each error code logs once.
const warnedWriteErrors = new Set<string>();

async function writeCacheAtomic(shardDir: string, cachePath: string, data: Buffer): Promise<void> {
  if (!(await cacheWriteAllowed(data.length, IMAGE_CACHE_DIR))) return;
  const tmpPath = `${cachePath}.tmp.${process.pid}`;
  try {
    await mkdir(shardDir, { recursive: true });
    await writeFile(tmpPath, data);
    await rename(tmpPath, cachePath);
    noteCacheWrite(data.length);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code ?? String(err);
    if (!warnedWriteErrors.has(code)) {
      warnedWriteErrors.add(code);
      console.warn(
        `[ImageProxy] Cannot write to the poster cache at ${IMAGE_CACHE_DIR} (${code}, running as uid ${process.getuid?.()}). Posters are fetched from the media server on every request until this is fixed.`
      );
    }
  }
}

async function computeDominantColorHex(imageBuffer: Buffer): Promise<string> {
  const { data, info } = await sharp(imageBuffer)
    .resize(1, 1)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const r = data[0] ?? 0;
  const g = info.channels > 1 ? (data[1] ?? r) : r;
  const b = info.channels > 1 ? (data[2] ?? g) : g;
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Persist the computed dominant color, but only when the row doesn't have
 * one yet. This pipeline is the sole writer of dominant_color (library sync
 * never touches it) - write-once by design, and a failed UPDATE here must
 * never fail the image response itself.
 *
 * The miss coalescing map is keyed per size, so one poster requested at
 * 160/240/360 reaches here concurrently, and several rows can share a
 * thumb_path - identical multi-row updates then deadlock on row order.
 * Same-image persists share one in-flight attempt; a deadlock loser retries
 * once, which the NULL guard turns into a no-op if another writer committed.
 */
const inFlightColorPersists = new Map<string, Promise<void>>();

function isDeadlockError(err: unknown): boolean {
  const code =
    (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;
  return code === '40P01';
}

export async function persistDominantColorIfNeeded(
  serverId: string,
  imagePath: string,
  imageBuffer: Buffer
): Promise<void> {
  const key = `${serverId}:${imagePath}`;
  const inFlight = inFlightColorPersists.get(key);
  if (inFlight) return inFlight;

  const missingColor = and(
    eq(libraryItems.serverId, serverId),
    eq(libraryItems.thumbPath, imagePath),
    isNull(libraryItems.dominantColor)
  );
  const attempt = (async () => {
    try {
      const uncolored = await db
        .select({ id: libraryItems.id })
        .from(libraryItems)
        .where(missingColor)
        .limit(1)
        .catch(() => [{}]);
      if (uncolored.length === 0) return;
      const hex = await computeDominantColorHex(imageBuffer);
      const write = () => db.update(libraryItems).set({ dominantColor: hex }).where(missingColor);
      try {
        await write();
      } catch (err) {
        if (!isDeadlockError(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
        await write();
      }
    } catch (err) {
      console.error('[ImageProxy] Failed to persist dominant color', err);
    } finally {
      inFlightColorPersists.delete(key);
    }
  })();

  inFlightColorPersists.set(key, attempt);
  return attempt;
}

async function getKnownDominantColor(serverId: string, imagePath: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ dominantColor: libraryItems.dominantColor })
      .from(libraryItems)
      .where(and(eq(libraryItems.serverId, serverId), eq(libraryItems.thumbPath, imagePath)))
      .limit(1);
    return row?.dominantColor ?? null;
  } catch {
    return null;
  }
}

/**
 * Build a 1x1 WebP placeholder from a hex color (dominant color when known,
 * else a neutral gray). Used when a request is stuck behind the fetch
 * semaphore for too long.
 */
export async function buildLqipPlaceholder(dominantColorHex?: string | null): Promise<Buffer> {
  const hex = (dominantColorHex ?? NEUTRAL_PLACEHOLDER_COLOR).replace('#', '');
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  return sharp(Buffer.from([r, g, b]), { raw: { width: 1, height: 1, channels: 3 } })
    .webp({ quality: 20 })
    .toBuffer();
}

/** A third less CPU than the default effort of 4, for files 3% larger */
const POSTER_WEBP = { quality: 80, effort: 2 };

// Global semaphore bounding concurrent upstream fetch+decode+write work
// across ALL requests, distinct keys included - inlined rather than adding
// a dependency (the repo has no p-limit).
const MAX_CONCURRENT_FETCHES = 6;
let activeFetchSlots = 0;
const fetchSlotQueue: Array<() => void> = [];

function acquireFetchSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = () => {
      activeFetchSlots++;
      resolve(() => {
        activeFetchSlots--;
        const next = fetchSlotQueue.shift();
        if (next) next();
      });
    };
    if (activeFetchSlots < MAX_CONCURRENT_FETCHES) {
      grant();
    } else {
      fetchSlotQueue.push(grant);
    }
  });
}

/**
 * imagePath reaches here from the unauthenticated /images routes and is
 * concatenated onto the server URL, so a suffix like ".attacker.example/x"
 * moves the request to another host and takes the media-server token with it,
 * and "..\" segments (URL parsing reads a backslash as a slash) walk out of the
 * allowlisted route. Resolve it and require it to come out exactly as written:
 * same origin, and a path the parser did not rewrite.
 */
function assertCanonicalImagePath(baseUrl: string, imagePath: string): void {
  // Media server image paths are never percent-encoded; any % could decode into a traversal after
  // the allowlist ran, double encodings included once Plex's transcoder reads its url param.
  if (imagePath.includes('\\') || imagePath.includes('\0') || imagePath.includes('%')) {
    throw new SsrfBlockedError(`Image path is not in canonical form: ${imagePath}`);
  }
  let resolved: URL;
  try {
    resolved = new URL(`${baseUrl}${imagePath}`);
  } catch {
    throw new SsrfBlockedError(`Image path produced an unparseable URL: ${imagePath}`);
  }
  const base = new URL(baseUrl);
  if (resolved.origin !== base.origin) {
    throw new SsrfBlockedError(`Image path escapes the server origin: ${resolved.origin}`);
  }
  if (resolved.username || resolved.password) {
    throw new SsrfBlockedError('Image path injected URL credentials');
  }
  if (
    `${resolved.pathname}${resolved.search}` !== `${base.pathname.replace(/\/$/, '')}${imagePath}`
  ) {
    throw new SsrfBlockedError(`Image path is not in canonical form: ${imagePath}`);
  }
}

type ServerRow = typeof servers.$inferSelect;

/**
 * Where an image is fetched from: a media server, or a Seerr service's own image cache. A request
 * service's origin carries its id, since it serves only the posters its requests hold.
 */
type ImageOrigin =
  | { kind: 'server'; server: ServerRow; requestServiceId: string | null }
  | { kind: 'seerr'; url: string; requestServiceId: string };

const UPSTREAM_TIMEOUT_MS = 10_000;

const IMAGE_PATH_ALLOWLIST: Record<ServerType, RegExp> = {
  plex: /^\/library\/metadata\/[^/?#]+\/thumb\/[^/?#]+$/,
  jellyfin: /^\/(Items|Users)\/[^/?#]+\/Images\/Primary(\?tag=[^&#]+)?$/,
  emby: /^\/(Items|Users)\/[^/?#]+\/Images\/Primary(\?tag=[^&#]+)?$/,
  // An artwork path, or the image cache path it redirects to with the size it was asked for,
  // or one of the avatars bundled with the server
  tofa: /^\/(api\/v1\/artwork\/[0-9a-f-]+\/poster|api\/v1\/profiles\/avatars\/[\w-]+\.png|cache\/images\/[a-z]+\/[^/?#]+(\?[wh]=\d+)?)$/,
  // A signed artwork URL or uploaded avatar, a signed item poster link that redirects to one, a
  // signed logo of a live TV channel, a request's poster, or one of the avatars bundled with
  // Silo's web app
  silo: new RegExp(
    `${/^\/api\/v2\/(artwork\/(?:[\w-]+\/)+[\w-]+\.[0-9a-f]+\.[a-z0-9]+|artwork\/profile-avatars\/[\w-]+\/[\w-]+\/w256\.webp|item-posters\/[\w.-]+|tv\/channel-logos\/[\w-]+\/[0-9a-f]+)\?[\w=&-]+$/.source}|${SILO_REQUEST_POSTER_PATH.source}|${SILO_PRESET_AVATAR_PATH.source}`
  ),
};

/** A guide image on a host the server's guide links art from, as an https address; null for anything else */
function guideImageUrl(server: ServerRow, imagePath: string): string | null {
  if (!URL.canParse(imagePath)) return null;
  const url = new URL(imagePath);
  const allowed =
    SERVER_PROFILES[server.type].guideImageHosts.includes(url.hostname) &&
    /^https?:$/.test(url.protocol) &&
    !url.port &&
    !url.username &&
    !url.password;
  return allowed ? `https://${url.hostname}${url.pathname}${url.search}` : null;
}

interface UpstreamRequest {
  imageUrl: string;
  headers: Record<string, string>;
}

export function buildUpstreamRequest(
  server: ServerRow,
  imagePath: string,
  resize?: { width: number; height: number }
): UpstreamRequest {
  const headers: Record<string, string> = { Accept: 'image/*' };
  // Fetched from the guide's own host, without the server's token
  const guideImage = guideImageUrl(server, imagePath);
  if (guideImage) return { imageUrl: guideImage, headers };

  const baseUrl = server.url.replace(/\/$/, '');

  // Origin pinning makes the configured server the only reachable host, so one
  // check on the base URL covers every request shape built below.
  assertCanonicalImagePath(baseUrl, imagePath);
  assertSafeProbeUrl(baseUrl);
  if (!IMAGE_PATH_ALLOWLIST[server.type].test(imagePath)) {
    throw new SsrfBlockedError(`Not a media server image path: ${imagePath}`);
  }

  switch (server.type) {
    case 'plex': {
      // Plex image URLs are relative paths like /library/metadata/123/thumb/456
      if (resize) {
        // Plex's photo transcoder resizes and caches server-side - a 240px
        // poster arrives as ~20KB instead of the multi-MB original. upscale=0
        // keeps small sources untouched; minSize=1 fills the requested box.
        const params = new URLSearchParams({
          width: String(resize.width),
          height: String(resize.height),
          minSize: '1',
          upscale: '0',
          url: imagePath,
          'X-Plex-Token': server.token,
        });
        return { imageUrl: `${baseUrl}/photo/:/transcode?${params.toString()}`, headers };
      }
      const separator = imagePath.includes('?') ? '&' : '?';
      return {
        imageUrl: `${baseUrl}${imagePath}${separator}X-Plex-Token=${server.token}`,
        headers,
      };
    }
    case 'jellyfin':
    case 'emby': {
      // imagePath includes the full endpoint
      Object.assign(headers, mediaBrowserTokenHeader(server.type, server.token));
      if (resize) {
        // Both accept max-dimension params on image endpoints and cache the
        // result. Constrain only the target's long axis so the cover crop below
        // always has enough pixels where it matters; sharp still normalizes to
        // the exact box, but it decodes a thumbnail instead of the original.
        const separator = imagePath.includes('?') ? '&' : '?';
        const dimension =
          resize.height >= resize.width ? `maxHeight=${resize.height}` : `maxWidth=${resize.width}`;
        return {
          imageUrl: `${baseUrl}${imagePath}${separator}${dimension}&quality=90`,
          headers,
        };
      }
      return { imageUrl: `${baseUrl}${imagePath}`, headers };
    }
    case 'tofa': {
      headers.Authorization = `Bearer ${server.token}`;
      if (resize) {
        const dimension =
          resize.height >= resize.width ? `h=${resize.height}` : `w=${resize.width}`;
        return { imageUrl: `${baseUrl}${imagePath}?${dimension}`, headers };
      }
      return { imageUrl: `${baseUrl}${imagePath}`, headers };
    }
    // A signed URL names its own size, and Silo refuses one whose path or query was changed. The
    // signature is the only credential: a key sent along would spend the key's rate budget. A
    // request's poster is not signed and needs the key, and Silo refuses any query on it.
    case 'silo':
      if (SILO_REQUEST_POSTER_PATH.test(imagePath)) {
        headers.Authorization = `Bearer ${server.token}`;
      }
      return { imageUrl: `${baseUrl}${imagePath}`, headers };
    default:
      return assertNever(server.type);
  }
}

// The size Seerr's own request cards ask its image cache for, so the file is often cached there already
const SEERR_POSTER_PREFIX = '/imageproxy/tmdb/t/p/w600_and_h900_bestv2';
const SEERR_IMAGE_PATH = /^\/imageproxy\/tmdb\/t\/p\/w600_and_h900_bestv2\/[\w-]+\.[a-z]+$/;

/** A TMDB poster file as Seerr's image cache serves it; null for anything but a bare file name */
export function seerrPosterPath(tmdbPosterPath: string | null | undefined): string | null {
  if (!tmdbPosterPath) return null;
  const path = `${SEERR_POSTER_PREFIX}${tmdbPosterPath}`;
  return SEERR_IMAGE_PATH.test(path) ? path : null;
}

/** Seerr's image cache answers without the API key, so none is sent */
function buildSeerrImageRequest(url: string, imagePath: string): UpstreamRequest {
  const baseUrl = url.replace(/\/+$/, '');
  assertCanonicalImagePath(baseUrl, imagePath);
  assertSafeProbeUrl(baseUrl);
  if (!SEERR_IMAGE_PATH.test(imagePath)) {
    throw new SsrfBlockedError(`Not a Seerr image path: ${imagePath}`);
  }
  return { imageUrl: `${baseUrl}${imagePath}`, headers: { Accept: 'image/*' } };
}

/**
 * tofa answers an artwork path with a redirect into its own image cache, which needs the key too,
 * and Silo an item poster link with a redirect to its signed artwork.
 */
function followsImageRedirect(type: ServerType): boolean {
  switch (type) {
    case 'plex':
    case 'jellyfin':
    case 'emby':
      return false;
    case 'tofa':
    case 'silo':
      return true;
    default:
      return assertNever(type);
  }
}

/**
 * A redirect is followed only where the server's images live behind one and the target passes
 * the same path checks as the first request. Any other redirect is returned as the failure it
 * is, since following it could carry a key past those checks.
 */
async function fetchUpstreamImage(
  server: ServerRow,
  imageUrl: string,
  headers: Record<string, string>
): Promise<Response> {
  const init = { redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) } as const;
  const response = await fetch(imageUrl, { ...init, headers });
  const location = response.headers.get('location');
  const redirected = response.status >= 300 && response.status < 400;
  const onServer = new URL(imageUrl).origin === new URL(server.url).origin;
  if (!redirected || !location || !onServer || !followsImageRedirect(server.type)) return response;

  const target = new URL(location, imageUrl);
  if (target.origin !== new URL(imageUrl).origin) return response;
  await response.body?.cancel().catch(() => undefined);
  const next = buildUpstreamRequest(server, `${target.pathname}${target.search}`);
  return fetch(next.imageUrl, { ...init, headers: next.headers });
}

/** The server has no image at the stored path, which is the item's fault, not the server's */
class NoServerImageError extends Error {}

/**
 * Where a stored image path is fetched on its server: the path itself, or for a Silo item, channel
 * or uploaded avatar the signed URL Silo gives it now
 */
async function resolveImagePath(
  { server, requestServiceId }: Extract<ImageOrigin, { kind: 'server' }>,
  imagePath: string
): Promise<string | null> {
  switch (server.type) {
    case 'plex':
    case 'jellyfin':
    case 'emby':
    case 'tofa':
      return imagePath;
    case 'silo': {
      // A request poster is fetched with the key, so only a request service that holds it may ask
      if (SILO_REQUEST_POSTER_PATH.test(imagePath)) {
        if (requestServiceId === null) {
          throw new SsrfBlockedError(
            `A Silo request poster needs its request service: ${imagePath}`
          );
        }
        return imagePath;
      }
      if (SILO_PRESET_AVATAR_PATH.test(imagePath) || guideImageUrl(server, imagePath)) {
        return imagePath;
      }
      assertSafeProbeUrl(server.url);
      const client = new SiloClient({ url: server.url, token: server.token, id: server.id });
      const avatar = parseSiloAvatarPath(imagePath);
      if (avatar) return client.getAvatarUrl(avatar.accountId, avatar.profileId);
      const channelId = parseSiloChannelLogoPath(imagePath);
      if (channelId !== null) return client.getChannelLogoUrl(channelId);
      const contentId = parseSiloPosterPath(imagePath);
      if (contentId === null) throw new SsrfBlockedError(`Not a Silo poster path: ${imagePath}`);
      return client.getPosterUrl(contentId);
    }
    default:
      return assertNever(server.type);
  }
}

/**
 * A media server is asked for a resized image first, then the original, unless both are the same
 * request; Seerr's cache has one size.
 */
async function upstreamRequests(
  origin: ImageOrigin,
  imagePath: string,
  size: { width: number; height: number },
  resizedOnly: boolean
): Promise<UpstreamRequest[]> {
  switch (origin.kind) {
    case 'server': {
      const path = await resolveImagePath(origin, imagePath);
      if (path === null) {
        throw new NoServerImageError(`${origin.server.name} lists no poster for ${imagePath}`);
      }
      const resized = buildUpstreamRequest(origin.server, path, size);
      if (resizedOnly) return [resized];
      const original = buildUpstreamRequest(origin.server, path);
      return original.imageUrl === resized.imageUrl ? [resized] : [resized, original];
    }
    case 'seerr':
      return [buildSeerrImageRequest(origin.url, imagePath)];
    default:
      return assertNever(origin);
  }
}

function fetchFromOrigin(origin: ImageOrigin, request: UpstreamRequest): Promise<Response> {
  switch (origin.kind) {
    case 'server':
      return fetchUpstreamImage(origin.server, request.imageUrl, request.headers);
    case 'seerr':
      return fetch(request.imageUrl, {
        headers: request.headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    default:
      return assertNever(origin);
  }
}

interface MissPipelineArgs {
  serverId: string;
  imagePath: string;
  width: number;
  height: number;
  fallback: FallbackType;
  cachePath: string;
  shardDir: string;
  resizedOnly: boolean;
}

// Origins change rarely (URL or token edits), and every cache miss needs one -
// during a warm pass that's hundreds of identical point lookups. The short TTL
// means a token rotation takes at most 30s to reach this path.
const ORIGIN_TTL_MS = 30_000;
const originCache = new Map<string, { origin: ImageOrigin | null; at: number }>();

export function _resetImageOriginCacheForTests(): void {
  originCache.clear();
}

async function selectServer(serverId: string): Promise<ServerRow | undefined> {
  const [row] = await db.select().from(servers).where(eq(servers.id, serverId)).limit(1);
  return row;
}

function serverOrigin(
  server: ServerRow | undefined,
  requestServiceId: string | null
): ImageOrigin | null {
  return server && !server.historicalAt ? { kind: 'server', server, requestServiceId } : null;
}

/** A server's own requests take their art from that server with its key */
async function requestServiceOrigin(service: {
  id: string;
  type: RequestServiceType;
  url: string;
  serverId: string;
}): Promise<ImageOrigin | null> {
  switch (service.type) {
    case 'server':
      return serverOrigin(await selectServer(service.serverId), service.id);
    case 'seerr':
      return { kind: 'seerr', url: service.url, requestServiceId: service.id };
    default:
      return assertNever(service.type);
  }
}

/** The id is a media server's, or a request service's for a request whose title is in no library */
async function readImageOrigin(id: string): Promise<ImageOrigin | null> {
  const server = await selectServer(id);
  if (server) return serverOrigin(server, null);
  const [service] = await db
    .select({
      id: requestServices.id,
      type: requestServices.type,
      url: requestServices.url,
      serverId: requestServices.serverId,
      enabled: requestServices.enabled,
    })
    .from(requestServices)
    .where(eq(requestServices.id, id))
    .limit(1);
  return service?.enabled ? requestServiceOrigin(service) : null;
}

/**
 * The route is unauthenticated, so a request service is asked only for a poster one of its
 * requests holds, never any image it would serve.
 */
async function originServes(origin: ImageOrigin, imagePath: string): Promise<boolean> {
  if (origin.requestServiceId === null) return true;
  const [held] = await db
    .select({ id: mediaRequests.id })
    .from(mediaRequests)
    .where(
      and(
        eq(mediaRequests.serviceId, origin.requestServiceId),
        eq(mediaRequests.posterPath, imagePath)
      )
    )
    .limit(1);
  return held !== undefined;
}

async function getImageOrigin(id: string): Promise<ImageOrigin | null> {
  const cached = originCache.get(id);
  if (cached && Date.now() - cached.at < ORIGIN_TTL_MS) return cached.origin;
  const origin = await readImageOrigin(id);
  originCache.set(id, { origin, at: Date.now() });
  return origin;
}

/**
 * The whole cache-miss pipeline: origin lookup, upstream fetch (behind the
 * global semaphore), resize/encode, atomic cache write, and the write-once
 * dominant color persist. Wrapped by the coalescing map in proxyImage so
 * concurrent misses for the same key run this exactly once.
 */
async function runMissPipeline(args: MissPipelineArgs): Promise<ProxyResult> {
  const { serverId, imagePath, width, height, fallback, cachePath, shardDir, resizedOnly } = args;

  const origin = await getImageOrigin(serverId);
  if (!origin || !(await originServes(origin, imagePath))) {
    return {
      data: getFallbackImage(fallback, width, height),
      contentType: 'image/svg+xml',
      cached: false,
      cacheControl: DEGRADED_CACHE_CONTROL,
    };
  }

  // Ask the media server for a pre-resized image first (Plex, Jellyfin, Emby
  // and tofa resize and cache server-side; a 240px poster is ~20-40KB against a
  // multi-MB original). Fall back to the original path so a transcoder
  // hiccup degrades to the old behavior instead of a broken image.
  const release = await acquireFetchSlot();
  let serverAnswered = false;
  let serverFault = false;
  try {
    // Inside the try so a blocked path degrades to the fallback image like any
    // other upstream failure, instead of escaping as a 500.
    const candidates = await upstreamRequests(origin, imagePath, { width, height }, resizedOnly);
    let imageBuffer: Buffer | null = null;
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        const response = await fetchFromOrigin(origin, candidate);
        serverAnswered = true;

        // Reject only clearly-non-image payloads (the Plex transcoder can
        // return an XML error page with a 200). Anything else - image/*,
        // octet-stream, or a missing header - proceeds; sharp is the final
        // arbiter and its failure lands in the same fallback path.
        const contentType = response.headers?.get('content-type') ?? '';
        const clearlyNotImage = /^(text\/|application\/(json|xml|xhtml))/i.test(contentType);
        if (!response.ok || clearlyNotImage) {
          // Drain the body so undici releases the connection instead of
          // holding it open until the socket times out.
          await response.body?.cancel().catch(() => undefined);
          throw new HttpClientError({
            service: origin.kind,
            statusCode: response.status,
            statusText: response.statusText,
            url: imagePath,
            message: `HTTP ${response.status} (${contentType || 'no content-type'})`,
          });
        }

        imageBuffer = Buffer.from(await response.arrayBuffer());
        break;
      } catch (err) {
        lastError = err;
        serverFault ||= isUnavailable(err) || isHttpStatus(err, 401, 403);
      }
    }
    if (!imageBuffer) {
      throw lastError instanceof Error
        ? lastError
        : new Error(String(lastError ?? 'upstream fetch failed'));
    }

    // Phone photos store their rotation as an EXIF tag, and the webp output
    // drops EXIF, so the tag has to be applied to the pixels first
    const resized = await sharp(imageBuffer, { autoOrient: true })
      .resize(width, height, {
        fit: 'cover',
        position: 'center',
      })
      .webp(POSTER_WEBP)
      .toBuffer();

    await writeCacheAtomic(shardDir, cachePath, resized);
    // Fire-and-forget: the write-once color persist already self-catches
    // errors, so the response and semaphore release don't wait on a DB round-trip.
    void persistDominantColorIfNeeded(serverId, imagePath, resized);

    return { data: resized, contentType: 'image/webp', cached: false };
  } catch (err) {
    // Return fallback on any error, capped at a short cache lifetime so an
    // upstream blip (e.g. a Plex restart) can't pin "No Image" for a year.
    // Flagged degraded so a background warm can tell a dead transcoder from a
    // real image; the pipeline itself must not reject, because live requests
    // coalesce onto this same promise and would get a 500 instead.
    return {
      degraded: true,
      failure: {
        reason: err instanceof Error ? err.message : String(err),
        itemFault:
          !serverFault &&
          (serverAnswered || err instanceof SsrfBlockedError || err instanceof NoServerImageError),
      },
      data: getFallbackImage(fallback, width, height),
      contentType: 'image/svg+xml',
      cached: false,
      cacheControl: DEGRADED_CACHE_CONTROL,
    };
  } finally {
    release();
  }
}

// Coalesces concurrent misses for the same cache key into one pipeline run.
const inFlightMisses = new Map<string, Promise<ProxyResult>>();

/**
 * If the shared pipeline promise hasn't settled within the semaphore wait
 * timeout, resolve THIS caller with an LQIP placeholder instead of making it
 * wait longer. The pipeline keeps running in the background (other callers,
 * or a future request, still get the real image once it lands).
 */
function raceWithLqipFallback(
  pipelinePromise: Promise<ProxyResult>,
  serverId: string,
  imagePath: string
): Promise<ProxyResult> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void (async () => {
        const known = await getKnownDominantColor(serverId, imagePath);
        const data = await buildLqipPlaceholder(known);
        resolve({
          data,
          contentType: 'image/webp',
          cached: false,
          cacheControl: DEGRADED_CACHE_CONTROL,
        });
      })().catch(reject);
    }, SEMAPHORE_WAIT_TIMEOUT_MS);

    pipelinePromise.then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

/**
 * Fetch and proxy an image from a media server
 */
export async function proxyImage(options: ProxyOptions): Promise<ProxyResult> {
  const {
    serverId,
    imagePath,
    width = 300,
    height = 450,
    fallback = 'poster',
    version,
    lqip = false,
    resizedOnly = false,
  } = options;

  // A 360x540 or 360x360 poster is always the versioned entry for its size, whether or
  // not the URL said so: the fingerprint is the path's own, so every surface shares the file.
  const isPoster =
    fallback === 'poster' &&
    [POSTER_IMAGE_SIZE, SQUARE_POSTER_SIZE].some(
      (size) => width === size.width && height === size.height
    );
  const effectiveVersion = isPoster ? posterVersionFor(imagePath) : version;

  const { fileName, shard, versioned } = buildCacheKeyInfo(
    serverId,
    imagePath,
    width,
    height,
    effectiveVersion
  );
  const shardDir = join(IMAGE_CACHE_DIR, shard);
  const cachePath = join(shardDir, fileName);

  const cached = await readFromCache(cachePath, versioned);
  if (cached) {
    return cached;
  }

  let pipelinePromise = inFlightMisses.get(fileName);
  if (!pipelinePromise) {
    pipelinePromise = runMissPipeline({
      serverId,
      imagePath,
      width,
      height,
      fallback,
      cachePath,
      shardDir,
      resizedOnly,
    }).finally(() => {
      inFlightMisses.delete(fileName);
    });
    inFlightMisses.set(fileName, pipelinePromise);
  }

  if (!lqip || !versioned) return pipelinePromise;
  return raceWithLqipFallback(pipelinePromise, serverId, imagePath);
}

/**
 * A person's own picture at an address no media server holds, such as their OIDC provider's,
 * fetched here so their browser never asks that host. Null when it cannot be fetched.
 */
export async function proxyAccountPicture(url: string, size: number): Promise<ProxyResult | null> {
  const { fileName, shard } = buildCacheKeyInfo('account', url, size, size);
  const shardDir = join(IMAGE_CACHE_DIR, shard);
  const cachePath = join(shardDir, fileName);
  const cached = await readFromCache(cachePath, false);
  if (cached) return cached;

  const release = await acquireFetchSlot();
  try {
    assertSafeProbeUrl(url);
    const response = await fetch(url, {
      headers: { Accept: 'image/*' },
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const resized = await sharp(Buffer.from(await response.arrayBuffer()), { autoOrient: true })
      .resize(size, size, { fit: 'cover', position: 'center' })
      .webp(POSTER_WEBP)
      .toBuffer();
    await writeCacheAtomic(shardDir, cachePath, resized);
    return { data: resized, contentType: 'image/webp', cached: false };
  } catch {
    return null;
  } finally {
    release();
  }
}

// ============================================================================
// External URL Construction
// ============================================================================

/**
 * Size presets for non-poster images (avatars, logo, cast/art thumbnails).
 * Posters use POSTER_IMAGE_SIZE, or SQUARE_POSTER_SIZE for artists and albums.
 */
export const IMAGE_SIZES = {
  pushAvatar: { width: 80, height: 80 },
  pushLogo: { width: 128, height: 128 },
  apiAvatar: { width: 100, height: 100 },
  apiArt: { width: 500, height: 280 },
} as const;

export interface ProxyUrlOptions {
  serverId: string;
  path: string;
  width?: number;
  height?: number;
  fallback?: FallbackType;
  version?: string;
}

/**
 * Build a relative proxy URL for use in API responses.
 * Callers can prepend their known base URL.
 */
export function buildProxyUrl(options: ProxyUrlOptions): string {
  const { serverId, path, width = 300, height = 450, fallback = 'poster', version } = options;
  const params = new URLSearchParams({
    server: serverId,
    url: path,
    width: String(width),
    height: String(height),
    fallback,
  });
  if (version) params.set('v', version);
  return `/api/v1/images/proxy?${params}`;
}

/**
 * Build an absolute proxy URL for push notifications.
 * Returns null if baseUrl is not configured or path is missing.
 */
export function buildAbsoluteProxyUrl(
  baseUrl: string | null | undefined,
  options: ProxyUrlOptions
): string | null {
  if (!baseUrl || !options.path) return null;
  return `${baseUrl.replace(/\/$/, '')}${buildProxyUrl(options)}`;
}

/**
 * Short cache-busting fingerprint for a poster path (first 8 hex chars of its sha1).
 */
export function posterVersionFor(thumbPath: string): string {
  return createHash('sha1').update(thumbPath).digest('hex').slice(0, 8);
}

/** File name and shard of a poster's cache entry at one size and the path's own fingerprint. */
export function posterCacheFileName(
  serverId: string,
  thumbPath: string,
  size: { width: number; height: number } = POSTER_IMAGE_SIZE
): { fileName: string; shard: string } {
  const { fileName, shard } = buildCacheKeyInfo(
    serverId,
    thumbPath,
    size.width,
    size.height,
    posterVersionFor(thumbPath)
  );
  return { fileName, shard };
}

export async function posterCacheEntryExists(
  serverId: string,
  thumbPath: string,
  size: { width: number; height: number } = POSTER_IMAGE_SIZE
): Promise<boolean> {
  const { fileName, shard } = posterCacheFileName(serverId, thumbPath, size);
  try {
    await fsStat(join(IMAGE_CACHE_DIR, shard, fileName));
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a poster URL for API responses (relative).
 */
export function buildPosterUrl(
  serverId: string | null | undefined,
  thumbPath: string | null | undefined
): string | null {
  if (!serverId || !thumbPath) return null;
  return buildProxyUrl({
    serverId,
    path: thumbPath,
    ...POSTER_IMAGE_SIZE,
    fallback: 'poster',
    version: posterVersionFor(thumbPath),
  });
}

/**
 * Build an avatar URL for API responses (relative).
 * An absolute plex.tv URL is returned as-is, one on a host the proxy may fetch goes through it,
 * and any other absolute URL gives null.
 */
export function buildAvatarUrl(
  serverId: string | null | undefined,
  thumbUrl: string | null | undefined,
  size: number = IMAGE_SIZES.apiAvatar.width
): string | null {
  if (!thumbUrl) return null;
  if (thumbUrl.startsWith('http') && !isProxiableAvatarUrl(thumbUrl)) {
    return isDirectAvatarUrl(thumbUrl) ? thumbUrl : null;
  }
  if (!serverId) return null;
  return buildProxyUrl({
    serverId,
    path: thumbUrl,
    width: size,
    height: size,
    fallback: 'avatar',
  });
}

/**
 * Build a poster URL for push notifications (absolute).
 */
export function buildPushPosterUrl(
  baseUrl: string | null | undefined,
  serverId: string | null | undefined,
  thumbPath: string | null | undefined
): string | null {
  if (!serverId || !thumbPath) return null;
  return buildAbsoluteProxyUrl(baseUrl, {
    serverId,
    path: thumbPath,
    ...POSTER_IMAGE_SIZE,
    fallback: 'poster',
    version: posterVersionFor(thumbPath),
  });
}

/**
 * Build an avatar URL for push notifications (absolute).
 * Absolute URLs are handled as in buildAvatarUrl.
 */
export function buildPushAvatarUrl(
  baseUrl: string | null | undefined,
  serverId: string | null | undefined,
  thumbUrl: string | null | undefined
): string | null {
  if (!thumbUrl) return null;
  if (thumbUrl.startsWith('http') && !isProxiableAvatarUrl(thumbUrl)) {
    return isDirectAvatarUrl(thumbUrl) ? thumbUrl : null;
  }
  if (!serverId) return null;
  return buildAbsoluteProxyUrl(baseUrl, {
    serverId,
    path: thumbUrl,
    ...IMAGE_SIZES.pushAvatar,
    fallback: 'avatar',
  });
}

/**
 * Build the static logo URL for push notifications.
 */
export function buildLogoUrl(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  return `${baseUrl.replace(/\/$/, '')}/api/v1/images/logo`;
}
