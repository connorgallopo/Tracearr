/**
 * Which world map file is in use, and the download of the full one. The image carries the standard
 * map; the full one comes from the GitHub release in basemapPin.json and lives in the image cache,
 * the one folder every install type already keeps on a volume.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  utimes,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REDIS_KEYS,
  TIME_MS,
  type MapDetail,
  type MapDetailStatus,
  type MapDownloadError,
} from '@tracearr/shared';
import { RELEASE_LEASE, RENEW_LEASE } from '../lib/redisLease.js';
import { getRedis } from '../lib/redisShared.js';
import { isMaintenance } from '../serverState.js';
import pin from './basemapPin.json' with { type: 'json' };
import { isOnMountedVolume } from './imageCacheGuard.js';
import { BASEMAP_FOLDER, IMAGE_CACHE_DIR } from './imageProxy.js';
import { getSetting, setSettingIfMissing } from './settings.js';
import { getOwnerUser } from './userService.js';

// Same project-root resolution as the GeoLite2 databases in index.ts: works from src/ under tsx
// and from dist/ in the Docker image.
const BUILT_IN_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../data/basemap.pmtiles'
);

const SPARE_BYTES = 1e9;
const START_DELAY_MS = 30_000;
const STALL_MS = TIME_MS.MINUTE;
const LOCK_TTL_MS = TIME_MS.MINUTE;
const LOCK_RENEW_MS = 15_000;
const CHECK_AGAIN_MS = TIME_MS.MINUTE;
const STOP_WAIT_MS = 2000;
// After these, once a day
const RETRY_WAITS_MS = [
  5 * TIME_MS.MINUTE,
  30 * TIME_MS.MINUTE,
  2 * TIME_MS.HOUR,
  6 * TIME_MS.HOUR,
];
// In any 24 hours, whatever goes wrong. A try can receive the whole file.
const DAILY_LIMIT_FILES = 3;
const USAGE_STEP_BYTES = 32e6;
const FILE_TIME = new Date('2026-01-01T00:00:00Z');
const TMPFS_MAGIC = 0x01021994;
const PMTILES_MAGIC = Buffer.from('PMTiles');

interface DownloadState {
  /** The pinned file the rest is about; a newer pin starts with a clean slate. */
  file: string;
  /** In the name of this install's unfinished file: another install may use the same folder. */
  part: string;
  failures: number;
  error: MapDownloadError | null;
  nextAttemptAt: string | null;
  /** `nextAttemptAt` comes from the daily limit. */
  limited: boolean;
  completed: boolean;
}

class DownloadFailure extends Error {
  constructor(
    readonly reason: MapDownloadError,
    /** This try added to the unfinished file and the next one goes on from there. */
    readonly advanced = false
  ) {
    super(reason.code);
  }
}

export interface Basemap {
  source: MapDetail | 'custom';
  path: string;
  size: number;
  mtimeMs: number;
}

/** One folder deeper than older versions' poster sweep looks: it deletes files it does not know. */
export function fullBasemapPath(): string {
  return join(IMAGE_CACHE_DIR, BASEMAP_FOLDER, 'files', pin.full.file);
}

async function readFileInfo(source: Basemap['source'], path: string): Promise<Basemap | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? { source, path, size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** MAP_BASEMAP_PATH, unless nothing is there or it leads to the built-in file. */
async function findOwnPath(): Promise<string | null> {
  if (!process.env.MAP_BASEMAP_PATH) return null;
  const [own, builtIn] = await Promise.all(
    [process.env.MAP_BASEMAP_PATH, BUILT_IN_PATH].map((path) => realpath(path).catch(() => null))
  );
  return own && own !== builtIn ? own : null;
}

/** The file to serve. Anything the owner put in place wins, also over the built-in path. */
export async function findBasemap(): Promise<Basemap | null> {
  const ownPath = await findOwnPath();
  const own = ownPath && (await readFileInfo('custom', ownPath));
  if (own) return own;
  const builtIn = await readFileInfo('standard', BUILT_IN_PATH);
  if (builtIn && builtIn.size !== pin.standard.bytes) return { ...builtIn, source: 'custom' };

  const full = await readFileInfo('full', fullBasemapPath());
  if (full?.size !== pin.full.bytes) return builtIn;
  // Without a database the file itself says what was chosen
  const detail = await getSetting('mapDetail').catch(() => 'full');
  return detail === 'full' ? full : builtIn;
}

/** A volume mounted over the data folder hides the built-in map, and more than that. */
export async function isBuiltInBasemapMissing(): Promise<boolean> {
  const current = await findBasemap();
  return current?.source !== 'custom' && (await readFileInfo('standard', BUILT_IN_PATH)) === null;
}

let onChange: () => void = () => undefined;

/** Called when the file in use may have changed, so its reader can let go of the old one. */
export function onBasemapChange(listener: () => void): void {
  onChange = listener;
}

async function readState(): Promise<DownloadState> {
  const clean = {
    file: pin.full.file,
    part: randomBytes(4).toString('hex'),
    failures: 0,
    error: null,
    nextAttemptAt: null,
    limited: false,
    completed: false,
  };
  const raw = await getRedis().get(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE);
  if (!raw) return clean;
  const state = JSON.parse(raw) as DownloadState;
  return state.file === pin.full.file ? state : clean;
}

async function writeState(state: DownloadState): Promise<void> {
  await getRedis().set(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE, JSON.stringify(state));
}

async function keepsFiles(): Promise<boolean> {
  if (!(await isOnMountedVolume(IMAGE_CACHE_DIR))) return false;
  return (await statfs(IMAGE_CACHE_DIR)).type !== TMPFS_MAGIC;
}

const partPath = (state: DownloadState) => `${fullBasemapPath()}.${state.part}.part`;

async function partSize(state: DownloadState): Promise<number> {
  return (await readFileInfo('full', partPath(state)))?.size ?? 0;
}

/** Files of other pins, and unfinished ones that nobody has written to for a day. */
async function removeLeftovers(keep?: string): Promise<void> {
  const dir = dirname(fullBasemapPath());
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if (path === fullBasemapPath() || path === keep) continue;
    const info = name.endsWith('.part') ? await readFileInfo('full', path) : null;
    if (info && Date.now() - info.mtimeMs < TIME_MS.DAY) continue;
    await rm(path, { recursive: true, force: true });
  }
}

interface Usage {
  at: number;
  bytes: number;
}

/** What was received in the last 24 hours, one entry per try. */
async function readUsage(): Promise<Usage[]> {
  const raw = await getRedis().get(REDIS_KEYS.BASEMAP_DOWNLOAD_USAGE);
  const now = Date.now();
  return (raw ? (JSON.parse(raw) as Usage[]) : [])
    .filter(({ at }) => at > now - TIME_MS.DAY)
    .map(({ at, bytes }) => ({ at: Math.min(at, now), bytes }));
}

async function writeUsage(usage: Usage[]): Promise<void> {
  const entries = JSON.stringify(usage.filter(({ bytes }) => bytes > 0));
  await getRedis().set(REDIS_KEYS.BASEMAP_DOWNLOAD_USAGE, entries, 'PX', TIME_MS.DAY);
}

/** Time until the daily limit has room for another whole file. */
async function dailyLimitWait(): Promise<number> {
  const usage = await readUsage();
  // Keeps entries a wrong clock put in the future at the time they were first seen
  await writeUsage(usage);
  let used = usage.reduce((sum, { bytes }) => sum + bytes, 0);
  let freeAt = 0;
  for (const { at, bytes } of usage.sort((a, b) => a.at - b.at)) {
    if (used <= (DAILY_LIMIT_FILES - 1) * pin.full.bytes) break;
    used -= bytes;
    freeAt = at + TIME_MS.DAY;
  }
  return Math.max(0, freeAt - Date.now());
}

async function writeAll(fh: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await fh.write(
      chunk,
      written,
      chunk.length - written,
      position + written
    );
    written += bytesWritten;
  }
}

async function request(from: number, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`${pin.release}/${pin.full.file}`, {
    signal,
    // Node's own client name goes out; a compressed answer would not match the pinned size
    headers: { 'Accept-Encoding': 'identity', ...(from > 0 && { Range: `bytes=${from}-` }) },
  });
  if (response.status === 206) {
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (Number(range?.[1]) === from && Number(range?.[2]) === pin.full.bytes) return response;
  } else if (response.status === 200) {
    const length = response.headers.get('content-length');
    if (length === null || Number(length) === pin.full.bytes) return response;
  } else {
    await response.body?.cancel();
    throw new DownloadFailure({ code: 'refused', httpStatus: response.status });
  }
  await response.body?.cancel();
  throw new DownloadFailure({ code: 'wrong_file' });
}

/** Streams into the unfinished file and returns once it has every pinned byte. */
async function receive(state: DownloadState, stop: AbortSignal): Promise<void> {
  const path = partPath(state);
  const stall = new AbortController();
  const signal = AbortSignal.any([stop, stall.signal]);
  const stallTimer = setTimeout(() => stall.abort(), STALL_MS);
  const usage = await readUsage();
  // Counted ahead, so that a kill cannot lose what it received
  let counted = 0;
  const count = async (bytes: number) => {
    counted = bytes;
    await writeUsage([...usage, { at: Date.now(), bytes }]);
  };
  let offset = await partSize(state);
  if (offset > pin.full.bytes) offset = 0;
  let received = 0;
  let continues = false;
  let fh: FileHandle | null = null;
  try {
    if (offset === pin.full.bytes) return;
    await count(USAGE_STEP_BYTES);
    const response = await request(offset, signal);
    continues = offset > 0 && response.status === 206;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      received += chunk.length;
      if (received > counted) await count(received + USAGE_STEP_BYTES);
      if (!fh) {
        if (!continues) {
          if (!PMTILES_MAGIC.equals(chunk.subarray(0, PMTILES_MAGIC.length))) {
            throw new DownloadFailure({ code: 'wrong_file' });
          }
          offset = 0;
        }
        fh = await open(path, continues ? 'r+' : 'w');
      }
      if (offset + chunk.length > pin.full.bytes) {
        throw new DownloadFailure({ code: 'wrong_file' });
      }
      await writeAll(fh, chunk, offset);
      offset += chunk.length;
      stallTimer.refresh();
    }
    await fh?.sync();
  } catch (err) {
    stop.throwIfAborted();
    // fetch reports every network fault as a TypeError; the abort is ours, after a stall
    if (err instanceof TypeError || stall.signal.aborted) {
      throw received > 0
        ? new DownloadFailure({ code: 'interrupted' }, continues)
        : new DownloadFailure({ code: 'unreachable' });
    }
    throw err;
  } finally {
    clearTimeout(stallTimer);
    await fh?.close();
    if (counted > 0) await count(received).catch(() => undefined);
  }
  if (offset < pin.full.bytes) {
    throw new DownloadFailure({ code: 'interrupted' }, continues && received > 0);
  }
}

/** Read back from the disk: what arrived is not always what is there. */
async function isPinnedFile(path: string, signal: AbortSignal): Promise<boolean> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { signal }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return size === pin.full.bytes && hash.digest('hex') === pin.full.sha256;
}

async function download(state: DownloadState, stop: AbortSignal): Promise<void> {
  const path = fullBasemapPath();
  const dir = dirname(path);
  const part = partPath(state);
  try {
    await mkdir(dir, { recursive: true });
    await removeLeftovers(part);
    const { bavail, bsize } = await statfs(dir);
    const neededBytes = pin.full.bytes - (await partSize(state)) + SPARE_BYTES;
    if (bavail * bsize < neededBytes) {
      throw new DownloadFailure({ code: 'no_space', neededBytes });
    }
    await receive(state, stop);
    if (!(await isPinnedFile(part, stop))) {
      await rm(part);
      throw new DownloadFailure({ code: 'checksum' });
    }
    stop.throwIfAborted();
    // Part of the ETag, which has to be the same on several servers that each hold a copy
    await utimes(part, FILE_TIME, FILE_TIME);
    await rename(part, path);
  } catch (err) {
    stop.throwIfAborted();
    if (err instanceof DownloadFailure) throw err;
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOSPC' || code === 'EDQUOT') {
      await rm(part, { force: true });
      throw new DownloadFailure({ code: 'no_space', neededBytes: pin.full.bytes + SPARE_BYTES });
    }
    if (code) throw new DownloadFailure({ code: 'not_writable' });
    throw err;
  }
}

let timer: NodeJS.Timeout | null = null;
let controller = new AbortController();
let work: Promise<void> = Promise.resolve();

function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  // A longer wait would overflow the timer, which then fires at once
  timer = setTimeout(() => void run(false), Math.min(ms, TIME_MS.DAY));
}

/** One pass at a time in this process: a new one stops the one before and waits for it. */
function run(asked: boolean): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  controller.abort();
  controller = new AbortController();
  const { signal } = controller;
  work = work
    .then(() => settle(asked, signal))
    .catch((err: unknown) => {
      if (signal.aborted) return;
      console.warn('[Basemap] full map check failed:', err);
      schedule(TIME_MS.HOUR);
    });
  return work;
}

/** Brings the folder in line with the setting: deletes the full map, or fetches it. */
async function settle(asked: boolean, signal: AbortSignal): Promise<void> {
  const later = (ms: number) => {
    if (!signal.aborted) schedule(ms);
  };
  signal.throwIfAborted();
  if (isMaintenance()) return later(CHECK_AGAIN_MS);
  const redis = getRedis();
  if ((await getSetting('mapDetail')) === 'standard') {
    await rm(join(IMAGE_CACHE_DIR, BASEMAP_FOLDER), { recursive: true, force: true });
    await redis.del(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE);
    onChange();
    return;
  }
  const current = await findBasemap();
  if (current?.source === 'custom') return;
  if (current?.source === 'full') return removeLeftovers().catch(() => undefined);

  const state = await readState();
  if (!asked) {
    const wait = state.nextAttemptAt ? Date.parse(state.nextAttemptAt) - Date.now() : 0;
    // Further ahead than any wait, so the clock was wrong when it was stored
    if (wait > 0 && wait <= TIME_MS.DAY) return later(wait);
    if (state.completed && !(await keepsFiles())) {
      return writeState({ ...state, error: { code: 'not_kept' }, nextAttemptAt: null });
    }
  }

  signal.throwIfAborted();
  const token = randomUUID();
  const lock = REDIS_KEYS.BASEMAP_DOWNLOAD_LOCK;
  if ((await redis.set(lock, token, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') {
    return later(CHECK_AGAIN_MS);
  }
  const lost = new AbortController();
  const renew = setInterval(() => {
    void (async () => {
      const held = await redis.eval(RENEW_LEASE, 1, lock, token, LOCK_TTL_MS);
      // Another process may have been the one that was told; a restore has no say until it is done
      const unwanted = !isMaintenance() && (await getSetting('mapDetail')) === 'standard';
      if (!held || unwanted) lost.abort();
    })().catch(() => undefined);
  }, LOCK_RENEW_MS);
  try {
    const limitWait = asked ? 0 : await dailyLimitWait();
    if (limitWait > 0) {
      await writeState({
        ...state,
        error: state.error ?? { code: 'interrupted' },
        nextAttemptAt: new Date(Date.now() + limitWait).toISOString(),
        limited: true,
      });
      return later(limitWait);
    }
    // A restart in the middle goes on at once instead of waiting out the failure before this try
    await writeState({ ...state, error: null, nextAttemptAt: null, limited: false });
    await download(state, AbortSignal.any([signal, lost.signal]));
    await writeState({ ...state, failures: 0, error: null, nextAttemptAt: null, completed: true });
    console.log(`[Basemap] full map downloaded (${pin.full.bytes} bytes)`);
    onChange();
  } catch (err) {
    if (signal.aborted) return;
    if (lost.signal.aborted) return later(CHECK_AGAIN_MS);
    if (!(err instanceof DownloadFailure)) throw err;
    // A slow line that is cut off again and again still gets there, as long as each try adds to it
    const failures = err.advanced ? 0 : state.failures;
    const usualWait =
      (err.reason.code === 'checksum' ? undefined : RETRY_WAITS_MS[failures]) ?? TIME_MS.DAY;
    const limitWait = await dailyLimitWait();
    const wait = Math.max(usualWait, limitWait);
    await writeState({
      ...state,
      failures: failures + 1,
      error: err.reason,
      nextAttemptAt: new Date(Date.now() + wait).toISOString(),
      limited: limitWait > usualWait,
    });
    later(wait);
    console.warn(
      `[Basemap] full map download failed (${JSON.stringify(err.reason)}); the standard map stays in use, next try in ${Math.round(wait / TIME_MS.MINUTE)} min`
    );
  } finally {
    clearInterval(renew);
    await redis.eval(RELEASE_LEASE, 1, lock, token).catch(() => undefined);
  }
}

/** Fetches or deletes the full map as the setting says, unless there is a reason to wait. */
export function applyMapDetail(): Promise<void> {
  return run(false);
}

/** The same for an owner who asks for it now, so no wait and no daily limit applies. */
export function retryMapDownload(): Promise<void> {
  return run(true);
}

/**
 * Installs from before the full map left the image keep it; new ones start on the standard map.
 * Whether there is an owner says which it is, so this has to run before anyone can sign up. The
 * stored answer stays, and a restored backup brings the one of the install it came from.
 */
export async function startBasemapDownload(): Promise<void> {
  try {
    await setSettingIfMissing('mapDetail', (await getOwnerUser()) ? 'full' : 'standard');
  } catch (err) {
    console.warn('[Basemap] could not store the map detail; the next start tries again:', err);
    // Without a stored choice the default would read as standard and delete a downloaded map
    return;
  }
  schedule(START_DELAY_MS);
}

export async function stopBasemapDownload(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  controller.abort();
  await Promise.race([
    work,
    new Promise((done) => {
      setTimeout(done, STOP_WAIT_MS).unref();
    }),
  ]);
}

export async function getMapDetailStatus(): Promise<MapDetailStatus> {
  const state = await readState();
  const [current, locked, receivedBytes] = await Promise.all([
    findBasemap(),
    getRedis().exists(REDIS_KEYS.BASEMAP_DOWNLOAD_LOCK),
    partSize(state),
  ]);
  return {
    inUse: current?.source ?? null,
    sizes: { standard: pin.standard.bytes, full: pin.full.bytes },
    downloading: locked === 1,
    receivedBytes,
    error: current?.source === 'standard' || current === null ? state.error : null,
    nextAttemptAt: state.nextAttemptAt,
    dailyLimitReached: state.limited && state.nextAttemptAt !== null,
  };
}
