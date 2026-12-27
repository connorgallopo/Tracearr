/**
 * Full map download tests: a real HTTP server and a real folder, with redis, settings and the
 * free space reading stubbed.
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  rm,
  statfs,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  cacheDir: '',
  builtIn: '',
  pin: {
    release: '',
    standard: { file: 'small.pmtiles', bytes: 12, sha256: '' },
    full: { file: 'big.pmtiles', bytes: 0, sha256: '' },
  },
}));

vi.mock('../basemapPin.json', () => ({ default: env.pin }));
vi.mock('../imageProxy.js', () => ({
  BASEMAP_FOLDER: 'basemap',
  get IMAGE_CACHE_DIR() {
    return env.cacheDir;
  },
}));
vi.mock('../imageCacheGuard.js', () => ({ isOnMountedVolume: vi.fn(async () => true) }));
vi.mock('../settings.js', () => ({ getSetting: vi.fn(), setSettingIfMissing: vi.fn() }));
vi.mock('../userService.js', () => ({ getOwnerUser: vi.fn() }));
vi.mock('../../lib/redisShared.js', () => ({ getRedis: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    statfs: vi.fn(actual.statfs),
    stat: (path: string) =>
      actual.stat(path.endsWith('/data/basemap.pmtiles') ? env.builtIn : path),
    realpath: (path: string) =>
      actual.realpath(path.endsWith('/data/basemap.pmtiles') ? env.builtIn : path),
  };
});

import { REDIS_KEYS } from '@tracearr/shared';
import { getRedis } from '../../lib/redisShared.js';
import { isOnMountedVolume } from '../imageCacheGuard.js';
import { getSetting, setSettingIfMissing } from '../settings.js';
import { getOwnerUser } from '../userService.js';
import {
  applyMapDetail,
  findBasemap,
  fullBasemapPath,
  getMapDetailStatus,
  retryMapDownload,
  startBasemapDownload,
  stopBasemapDownload,
} from '../basemapDownload.js';

const MAP = Buffer.concat([Buffer.from('PMTiles'), Buffer.alloc(400_000, 'map data ')]);
const HOUR = 60 * 60 * 1000;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Serves ranges the way GitHub's file host does. */
const serveMap: Handler = (req, res) => {
  const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  if (req.headers.range) {
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${MAP.length - 1}/${MAP.length}`);
  }
  res.setHeader('Content-Length', MAP.length - start);
  res.end(MAP.subarray(start));
};

let server: Server;
let handler: Handler;
let requests: IncomingMessage[];
let store: Map<string, string>;
let setting: string;

const filesDir = () => dirname(fullBasemapPath());
const partFiles = () =>
  existsSync(filesDir()) ? readdirSync(filesDir()).filter((name) => name.endsWith('.part')) : [];
const part = () => join(filesDir(), partFiles()[0] ?? 'none');

/** An unfinished download of this install, as a restart finds it. */
async function leavePart(content: Buffer): Promise<void> {
  const state = { file: 'big.pmtiles', part: 'mine', failures: 0, completed: false };
  store.set(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE, JSON.stringify(state));
  await mkdir(filesDir(), { recursive: true });
  await writeFile(`${fullBasemapPath()}.mine.part`, content);
}
const ranges = () => requests.map((r) => r.headers.range);
const restart = async () => {
  await stopBasemapDownload();
  await applyMapDetail();
};

beforeEach(async () => {
  env.cacheDir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'basemap-cache-'));
  env.builtIn = join(env.cacheDir, 'built-in.pmtiles');
  await writeFile(env.builtIn, Buffer.alloc(env.pin.standard.bytes));
  requests = [];
  handler = serveMap;
  server = createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  env.pin.release = `http://127.0.0.1:${(server.address() as AddressInfo).port}/release`;
  env.pin.full.bytes = MAP.length;
  env.pin.full.sha256 = createHash('sha256').update(MAP).digest('hex');

  store = new Map();
  vi.mocked(getRedis).mockReturnValue({
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string, ...options: unknown[]) => {
      if (options.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    },
    del: async (k: string) => (store.delete(k) ? 1 : 0),
    exists: async (k: string) => (store.has(k) ? 1 : 0),
    eval: async (script: string, _keys: number, k: string, token: string) => {
      if (store.get(k) !== token) return 0;
      if (script.includes("'del'")) store.delete(k);
      return 1;
    },
  } as never);
  setting = 'full';
  vi.mocked(getSetting).mockImplementation(async () => setting as never);
  vi.mocked(isOnMountedVolume).mockResolvedValue(true);
  vi.mocked(statfs).mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await stopBasemapDownload();
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  delete process.env.MAP_BASEMAP_PATH;
  await rm(env.cacheDir, { recursive: true, force: true });
});

describe('full map download', () => {
  it('downloads the pinned file and puts it in use', async () => {
    await applyMapDetail();
    expect(await readFile(fullBasemapPath())).toEqual(MAP);
    expect(await findBasemap()).toMatchObject({ source: 'full', path: fullBasemapPath() });
    expect(await getMapDetailStatus()).toMatchObject({
      inUse: 'full',
      downloading: false,
      error: null,
    });
    await applyMapDetail();
    expect(requests).toHaveLength(1);
  });

  it('gives the file the same time on every server, since the ETag holds it', async () => {
    await applyMapDetail();
    const first = await findBasemap();
    setting = 'standard';
    await applyMapDetail();
    setting = 'full';
    await applyMapDetail();
    expect(await findBasemap()).toEqual(first);
  });

  it('says nothing about the install in the request', async () => {
    await applyMapDetail();
    const { host, ...headers } = requests[0]!.headers;
    expect(host).toContain('127.0.0.1');
    expect(JSON.stringify(headers)).not.toMatch(/tracearr|\d+\.\d+\.\d+/i);
    expect(requests[0]!.url).toBe('/release/big.pmtiles');
  });

  it('follows a redirect to another host and still resumes there', async () => {
    const elsewhere = createServer((req, res) => {
      requests.push(req);
      serveMap(req, res);
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    const { port } = elsewhere.address() as AddressInfo;
    handler = (_req, res) =>
      res.writeHead(302, { Location: `http://localhost:${port}/asset` }).end();
    await leavePart(MAP.subarray(0, 1000));
    try {
      await applyMapDetail();
    } finally {
      elsewhere.close();
    }
    expect(await readFile(fullBasemapPath())).toEqual(MAP);
    expect(requests.at(-1)!.headers.range).toBe('bytes=1000-');
  });

  it('refuses a file with the wrong checksum and waits a day', async () => {
    handler = (_req, res) => res.end(Buffer.concat([MAP.subarray(0, -1), Buffer.from('!')]));
    await applyMapDetail();
    expect(existsSync(fullBasemapPath())).toBe(false);
    expect(existsSync(part())).toBe(false);
    const status = await getMapDetailStatus();
    expect(status.error).toEqual({ code: 'checksum' });
    expect(Date.parse(status.nextAttemptAt!) - Date.now()).toBeGreaterThan(23 * HOUR);
  });

  it('continues a download that was cut off', async () => {
    handler = (_req, res) => {
      res.setHeader('Content-Length', MAP.length);
      res.write(MAP.subarray(0, 150_000), () => setTimeout(() => res.destroy(), 50));
    };
    await applyMapDetail();
    const cut = await getMapDetailStatus();
    expect(cut.error).toEqual({ code: 'interrupted' });
    expect(cut.receivedBytes).toBe(150_000);

    handler = serveMap;
    await retryMapDownload();
    expect(ranges()).toEqual([undefined, 'bytes=150000-']);
    expect(await readFile(fullBasemapPath())).toEqual(MAP);
  });

  it('waits longer when a cut off download makes no headway', async () => {
    handler = (_req, res) => {
      res.setHeader('Content-Length', MAP.length);
      res.write(MAP.subarray(0, 150_000), () => setTimeout(() => res.destroy(), 50));
    };
    const waits: number[] = [];
    for (let i = 0; i < 2; i++) {
      await retryMapDownload();
      waits.push(Date.parse((await getMapDetailStatus()).nextAttemptAt!) - Date.now());
    }
    expect(waits[1]).toBeGreaterThan(waits[0]!);
  });

  /** Runs every automatic try of one day and returns how many files' worth of bytes was sent. */
  async function filesSentInADay(cutAfter: number[], ranges: boolean): Promise<number> {
    let sent = 0;
    let n = 0;
    handler = (req, res) => {
      const from = ranges ? Number(/\d+/.exec(req.headers.range ?? '')?.[0] ?? 0) : 0;
      const to = Math.min(MAP.length, from + cutAfter[n++ % cutAfter.length]!);
      if (from > 0) {
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${from}-${MAP.length - 1}/${MAP.length}`);
      }
      res.setHeader('Content-Length', MAP.length - from);
      sent += to - from;
      if (to === MAP.length) res.end(MAP.subarray(from));
      else res.write(MAP.subarray(from, to), () => setTimeout(() => res.destroy(), 10));
    };
    const end = Date.now() + 24 * HOUR;
    while (Date.now() < end) {
      await restart();
      const { nextAttemptAt } = await getMapDetailStatus();
      vi.setSystemTime(Math.max(Date.parse(nextAttemptAt!), Date.now() + 1));
    }
    return sent / MAP.length;
  }

  it(
    'gives up on wrong content for a day, also when it came in pieces',
    { timeout: 60_000 },
    async () => {
      env.pin.full.sha256 = '0'.repeat(64);
      expect(await filesSentInADay([250_000], true)).toBeLessThanOrEqual(1);
    }
  );

  it(
    'loads at most three files a day from a server that cuts and ignores ranges',
    { timeout: 60_000 },
    async () => {
      const files = await filesSentInADay([200_000, 300_000, 100_000, 390_000, 250_000], false);
      expect(files).toBeLessThanOrEqual(3);
    }
  );

  it('loads three files a day whatever fails, until the owner asks', async () => {
    const day = Date.now();
    env.pin.full.sha256 = '0'.repeat(64);
    for (let i = 0; i < 6; i++) {
      store.delete(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE);
      await restart();
    }
    expect(requests).toHaveLength(3);
    const status = await getMapDetailStatus();
    expect(status.nextAttemptAt).not.toBeNull();
    expect(status.dailyLimitReached).toBe(true);

    await retryMapDownload();
    expect(requests).toHaveLength(4);

    vi.setSystemTime(day + 25 * HOUR);
    await restart();
    expect(requests).toHaveLength(5);
  });

  it('has counted what it loads before a kill can lose it', async () => {
    handler = (_req, res) => void res.write(MAP.subarray(0, 300_000));
    const running = applyMapDetail();
    await vi.waitFor(async () => expect((await getMapDetailStatus()).receivedBytes).toBe(300_000));
    const usage = JSON.parse(store.get(REDIS_KEYS.BASEMAP_DOWNLOAD_USAGE)!) as { bytes: number }[];
    expect(usage.reduce((sum, u) => sum + u.bytes, 0)).toBeGreaterThanOrEqual(300_000);
    await stopBasemapDownload();
    await running;
    const after = JSON.parse(store.get(REDIS_KEYS.BASEMAP_DOWNLOAD_USAGE)!) as { bytes: number }[];
    expect(after.map((u) => u.bytes)).toEqual([300_000]);
  });

  it('does not trust a stored time more than a day ahead', async () => {
    handler = (_req, res) => res.writeHead(404).end();
    vi.setSystemTime(Date.now() + 400 * 24 * HOUR);
    await applyMapDetail();
    vi.setSystemTime(Date.now() - 400 * 24 * HOUR);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await restart();
    expect(requests).toHaveLength(2);
    expect(Math.max(...timers.mock.calls.map(([, ms]) => ms ?? 0))).toBeLessThanOrEqual(24 * HOUR);
  });

  it('checks the file on the disk, not what it received', async () => {
    let finish = () => undefined as void;
    handler = (_req, res) => {
      res.setHeader('Content-Length', MAP.length);
      res.write(MAP.subarray(0, 200_000));
      finish = () => void res.end(MAP.subarray(200_000));
    };
    const running = applyMapDetail();
    await vi.waitFor(async () => expect((await getMapDetailStatus()).receivedBytes).toBe(200_000));
    const fh = await open(part(), 'r+');
    await fh.write('damaged', 1000);
    await fh.close();
    finish();
    await running;
    expect((await getMapDetailStatus()).error).toEqual({ code: 'checksum' });
    expect(existsSync(fullBasemapPath())).toBe(false);
  });

  it('leaves the unfinished file of another install alone until it is a day old', async () => {
    await mkdir(filesDir(), { recursive: true });
    const theirs = `${fullBasemapPath()}.theirs.part`;
    const forgotten = `${fullBasemapPath()}.forgotten.part`;
    await writeFile(theirs, 'still being written');
    await writeFile(forgotten, 'nobody comes back for this');
    const twoDaysAgo = new Date(Date.now() - 48 * HOUR);
    await utimes(forgotten, twoDaysAgo, twoDaysAgo);
    await applyMapDetail();
    expect(ranges()).toEqual([undefined]);
    expect(await readFile(theirs, 'utf8')).toBe('still being written');
    expect(existsSync(forgotten)).toBe(false);
    expect((await getMapDetailStatus()).inUse).toBe('full');
  });

  it('starts over when the server ignores the range', async () => {
    await leavePart(MAP.subarray(0, 150_000));
    handler = (_req, res) => res.setHeader('Content-Length', MAP.length).end(MAP);
    await applyMapDetail();
    expect(await readFile(fullBasemapPath())).toEqual(MAP);
  });

  it('refuses a web page with status 200 and keeps what it already has', async () => {
    await leavePart(MAP.subarray(0, 150_000));
    handler = (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.write('<html>');
      res.end('sign in to the proxy</html>');
    };
    await applyMapDetail();
    const status = await getMapDetailStatus();
    expect(status.error).toEqual({ code: 'wrong_file' });
    expect(status.receivedBytes).toBe(150_000);
  });

  it('waits longer after each refusal, up to a day, also across restarts', async () => {
    handler = (_req, res) => res.writeHead(404).end();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      await restart();
      const status = await getMapDetailStatus();
      expect(status.error).toEqual({ code: 'refused', httpStatus: 404 });
      expect(status.dailyLimitReached).toBe(false);
      const next = Date.parse(status.nextAttemptAt!);
      waits.push(next - Date.now());
      vi.setSystemTime(next - 1000);
      await restart();
      expect(requests).toHaveLength(i + 1);
      vi.setSystemTime(next);
    }
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(new Set(waits).size).toBeGreaterThan(3);
    expect(waits.at(-1)).toBe(24 * HOUR);
    expect(console.warn).toHaveBeenCalledTimes(7);
  });

  it('does not start without 1 GB to spare beyond the file', async () => {
    vi.mocked(statfs).mockResolvedValue({ bavail: 1e9, bsize: 1, type: 0 } as never);
    await applyMapDetail();
    expect(requests).toHaveLength(0);
    expect((await getMapDetailStatus()).error).toEqual({
      code: 'no_space',
      neededBytes: 1e9 + MAP.length,
    });
  });

  it('gives the space back when the disk fills up on the way', async () => {
    const { open: realOpen } =
      await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const fh = await realOpen(...args);
      vi.spyOn(fh, 'write').mockRejectedValue(Object.assign(new Error(), { code: 'ENOSPC' }));
      return fh;
    });
    await applyMapDetail();
    expect((await getMapDetailStatus()).error).toMatchObject({ code: 'no_space' });
    expect(existsSync(part())).toBe(false);
  });

  it('reports a folder it cannot write to', async () => {
    await chmod(env.cacheDir, 0o500);
    await applyMapDetail();
    expect((await getMapDetailStatus()).error).toEqual({ code: 'not_writable' });
    await chmod(env.cacheDir, 0o700);
  });

  it('leaves the download to another process that is already at it', async () => {
    store.set(REDIS_KEYS.BASEMAP_DOWNLOAD_LOCK, 'someone else');
    await applyMapDetail();
    expect(requests).toHaveLength(0);
    expect(await getMapDetailStatus()).toMatchObject({ downloading: true, error: null });
    expect(store.get(REDIS_KEYS.BASEMAP_DOWNLOAD_LOCK)).toBe('someone else');
  });

  it('fetches a lost file again on a volume, and otherwise only when asked', async () => {
    await applyMapDetail();
    await rm(join(env.cacheDir, 'basemap'), { recursive: true });
    await restart();
    expect(requests).toHaveLength(2);

    vi.mocked(isOnMountedVolume).mockResolvedValue(false);
    await rm(join(env.cacheDir, 'basemap'), { recursive: true });
    await restart();
    expect(requests).toHaveLength(2);
    expect((await getMapDetailStatus()).error).toEqual({ code: 'not_kept' });

    await retryMapDownload();
    expect(requests).toHaveLength(3);
    expect((await getMapDetailStatus()).inUse).toBe('full');
  });

  it('deletes the file when standard is chosen', async () => {
    await applyMapDetail();
    setting = 'standard';
    await applyMapDetail();
    expect(existsSync(join(env.cacheDir, 'basemap'))).toBe(false);
  });

  it('goes on after a restart in the middle of a retry, without the wait from before', async () => {
    handler = (_req, res) => res.writeHead(404).end();
    await applyMapDetail();
    handler = (_req, res) => void res.write(MAP.subarray(0, 1000));
    const running = retryMapDownload();
    await vi.waitFor(async () => expect((await getMapDetailStatus()).receivedBytes).toBe(1000));
    await stopBasemapDownload();
    await running;

    handler = serveMap;
    await applyMapDetail();
    expect(ranges().at(-1)).toBe('bytes=1000-');
    expect((await getMapDetailStatus()).inUse).toBe('full');
  });

  it('stops within a moment while the server sends nothing', async () => {
    handler = (_req, res) => void res.write(MAP.subarray(0, 1000));
    const running = applyMapDetail();
    await vi.waitFor(() => expect(existsSync(part())).toBe(true));
    const started = performance.now();
    await stopBasemapDownload();
    await running;
    expect(performance.now() - started).toBeLessThan(500);
    expect(store.has(REDIS_KEYS.BASEMAP_DOWNLOAD_LOCK)).toBe(false);
  });
});

describe('which map is used', () => {
  it('prefers a file of the owner and downloads nothing for it', async () => {
    const own = join(env.cacheDir, 'own.pmtiles');
    await writeFile(own, 'own');
    process.env.MAP_BASEMAP_PATH = own;
    await applyMapDetail();
    expect(requests).toHaveLength(0);
    expect(await findBasemap()).toMatchObject({ source: 'custom', path: realpathSync(own) });
  });

  it('treats a replaced built-in file as one of the owner', async () => {
    await writeFile(env.builtIn, 'a deeper extract');
    await applyMapDetail();
    expect(requests).toHaveLength(0);
    expect((await findBasemap())?.source).toBe('custom');
  });

  it('does not take MAP_BASEMAP_PATH for a file of the owner when it is the built-in one', async () => {
    const link = join(env.cacheDir, 'link.pmtiles');
    await symlink(env.builtIn, link);
    await applyMapDetail();
    for (const path of [env.builtIn, relative(process.cwd(), env.builtIn), link]) {
      process.env.MAP_BASEMAP_PATH = path;
      expect((await findBasemap())?.source).toBe('full');
    }
  });

  it('falls back to the built-in map when MAP_BASEMAP_PATH is missing', async () => {
    process.env.MAP_BASEMAP_PATH = join(env.cacheDir, 'nope.pmtiles');
    expect((await findBasemap())?.source).toBe('standard');
  });

  it('ignores a downloaded file while the setting says standard', async () => {
    await applyMapDetail();
    setting = 'standard';
    expect((await findBasemap())?.source).toBe('standard');
  });
});

describe('startBasemapDownload', () => {
  it('chooses full for an install that has an owner', async () => {
    vi.mocked(getOwnerUser).mockResolvedValue({ id: 'owner' } as never);
    await startBasemapDownload();
    expect(setSettingIfMissing).toHaveBeenCalledWith('mapDetail', 'full');
    expect(requests).toHaveLength(0);
  });

  it('chooses standard for a new install', async () => {
    vi.mocked(getOwnerUser).mockResolvedValue(null);
    await startBasemapDownload();
    expect(setSettingIfMissing).toHaveBeenCalledWith('mapDetail', 'standard');
  });

  it('survives a choice that cannot be stored, and then leaves the folder alone', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    vi.mocked(getOwnerUser).mockRejectedValue(new Error('connection lost'));
    await expect(startBasemapDownload()).resolves.toBeUndefined();
    expect(timers).not.toHaveBeenCalled();
  });
});
