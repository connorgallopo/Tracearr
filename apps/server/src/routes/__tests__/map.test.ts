/**
 * Map basemap route tests
 *
 * GET /map/basemap/:version/:part serves parts of data/basemap.pmtiles, and GET /map/basemap the
 * same with HTTP range support.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { mkdtemp, open, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const getSession = vi.fn();
vi.mock('../../lib/auth.js', () => ({
  getAuth: () => ({ api: { getSession } }),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const basemap = vi.hoisted(() => ({
  path: '',
  source: 'standard' as 'standard' | 'full' | 'custom',
  builtInMissing: false,
  changed: () => undefined as void,
}));
vi.mock('../../services/basemapDownload.js', () => ({
  findBasemap: vi.fn(async () => {
    const info = await stat(basemap.path).catch(() => null);
    return (
      info && {
        source: basemap.source,
        path: basemap.path,
        size: info.size,
        mtimeMs: info.mtimeMs,
      }
    );
  }),
  isBuiltInBasemapMissing: async () => basemap.builtInMissing,
  onBasemapChange: (listener: () => void) => {
    basemap.changed = listener;
  },
}));

import { findBasemap } from '../../services/basemapDownload.js';
import { mapRoutes } from '../map.js';

const CONTENT = Buffer.from('0123456789abcdef');

// The archive outlives a test, so every test starts past the interval in which it is trusted.
let clock = Date.now();
const passRecheckInterval = () => vi.setSystemTime((clock += 60_000));

async function buildTestApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  await app.register(mapRoutes, { prefix: '/map' });
  return app;
}

describe('GET /map/basemap', () => {
  let app: FastifyInstance;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'basemap-'));
    await writeFile(join(dir, 'basemap.pmtiles'), CONTENT);
    app = await buildTestApp();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    passRecheckInterval();
    getSession.mockResolvedValue({ user: { id: 'u1' }, session: { id: 's1' } });
  });

  afterEach(() => {
    basemap.builtInMissing = false;
    basemap.source = 'standard';
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('rejects requests without a session', async () => {
    getSession.mockResolvedValue(null);
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({ method: 'GET', url: '/map/basemap' });
    expect(res.statusCode).toBe(401);
  });

  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('returns 404 when the archive is missing', async () => {
    basemap.path = join(dir, 'nope.pmtiles');
    const res = await app.inject({ method: 'GET', url: '/map/basemap' });
    expect(res.statusCode).toBe(404);
  });

  it('reports the archive as installed, without saying where it lives on disk', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({ method: 'GET', url: '/map/basemap/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ installed: true, version: expect.any(String) });
  });

  it('reports the archive as missing when a mount has hidden it', async () => {
    basemap.path = join(dir, 'nope.pmtiles');
    const res = await app.inject({ method: 'GET', url: '/map/basemap/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ installed: false, version: null });
  });

  it('still reports a hidden built-in archive when the downloaded map covers for it', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    basemap.source = 'full';
    basemap.builtInMissing = true;
    const res = await app.inject({ method: 'GET', url: '/map/basemap/status' });
    expect(res.json()).toMatchObject({ installed: false });
  });

  it('requires a session for status', async () => {
    getSession.mockResolvedValue(null);
    const res = await app.inject({ method: 'GET', url: '/map/basemap/status' });
    expect(res.statusCode).toBe(401);
  });

  it('serves the whole file without a range header', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({ method: 'GET', url: '/map/basemap' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-length']).toBe(String(CONTENT.length));
    expect(res.rawPayload.equals(CONTENT)).toBe(true);
  });

  it('serves the requested byte range as 206', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { range: 'bytes=4-7' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 4-7/${CONTENT.length}`);
    expect(res.rawPayload.toString()).toBe('4567');
  });

  it('sends the whole current file to a range request for another version of it', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const ask = (ifRange: string) =>
      app.inject({
        method: 'GET',
        url: '/map/basemap',
        headers: { range: 'bytes=4-7', 'if-range': ifRange },
      });
    const other = await ask('"another"');
    expect(other.statusCode).toBe(200);
    expect(other.rawPayload.equals(CONTENT)).toBe(true);
    const same = await ask(other.headers.etag as string);
    expect(same.statusCode).toBe(206);
  });

  describe('a part with an address of its own', () => {
    const ask = async (part: string, version?: string) => {
      basemap.path = join(dir, 'basemap.pmtiles');
      const status = await app.inject({ method: 'GET', url: '/map/basemap/status' });
      version ??= status.json<{ version: string }>().version;
      return app.inject({ method: 'GET', url: `/map/basemap/${version}/${part}` });
    };

    it('is a whole answer that a browser can keep', async () => {
      const res = await ask('4-7');
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.toString()).toBe('4567');
      expect(res.headers['content-length']).toBe('4');
      expect(res.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    });

    it('ends where the file ends', async () => {
      expect((await ask('12-16383')).rawPayload.toString()).toBe('cdef');
    });

    it.each(['16-20', '7-4', '4-', 'all'])('is refused for %s', async (part) => {
      expect((await ask(part)).statusCode).toBe(400);
    });

    it('is refused when it is too long to hold in memory', async () => {
      const path = join(dir, 'large.pmtiles');
      await writeFile(path, Buffer.alloc(5 * 1024 * 1024));
      basemap.path = path;
      const status = await app.inject({ method: 'GET', url: '/map/basemap/status' });
      const { version } = status.json<{ version: string }>();
      const res = await app.inject({
        method: 'GET',
        url: `/map/basemap/${version}/0-${4 * 1024 * 1024}`,
      });
      expect(res.statusCode).toBe(400);
    });

    it('is gone with its version, and no browser keeps that', async () => {
      const res = await ask('4-7', 'another');
      expect(res.statusCode).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('needs a session', async () => {
      getSession.mockResolvedValue(null);
      const res = await app.inject({ method: 'GET', url: '/map/basemap/any/0-3' });
      expect(res.statusCode).toBe(401);
    });
  });

  it('clamps an open-ended range to the file end', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { range: 'bytes=12-' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.toString()).toBe('cdef');
  });

  it('never holds a long range in memory', async () => {
    basemap.path = join(dir, 'long.pmtiles');
    const long = Buffer.alloc(5 * 1024 * 1024, 'tracearr');
    await writeFile(basemap.path, long);
    const allocate = vi.spyOn(Buffer, 'allocUnsafe');
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { range: 'bytes=8-' },
    });
    const largest = Math.max(0, ...allocate.mock.calls.map(([size]) => size));
    allocate.mockRestore();
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 8-${long.length - 1}/${long.length}`);
    expect(res.headers['content-length']).toBe(String(long.length - 8));
    expect(res.rawPayload.equals(long.subarray(8))).toBe(true);
    expect(largest).toBeLessThan(1024 * 1024);
  });

  it('rejects a range past the end with 416', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { range: `bytes=${CONTENT.length}-` },
    });
    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe(`bytes */${CONTENT.length}`);
  });

  it('lets the browser keep range responses for a day', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { range: 'bytes=0-3' },
    });
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.headers.etag).toBeDefined();
  });

  it('answers a matching if-none-match with 304', async () => {
    basemap.path = join(dir, 'basemap.pmtiles');
    const first = await app.inject({ method: 'GET', url: '/map/basemap' });
    const res = await app.inject({
      method: 'GET',
      url: '/map/basemap',
      headers: { 'if-none-match': first.headers.etag as string },
    });
    expect(res.statusCode).toBe(304);
  });
});

describe('basemap file handle', () => {
  const ALL = 'bytes=0-';
  let app: FastifyInstance;
  let dir: string;
  let file: string;

  const read = (range = ALL) =>
    app.inject({ method: 'GET', url: '/map/basemap', headers: { range } });
  const readMany = () => Promise.all(Array.from({ length: 5 }, () => read()));

  async function swapFile(content: string | Buffer): Promise<void> {
    await writeFile(`${file}.new`, content);
    await rename(`${file}.new`, file);
  }

  async function sizeAndTime() {
    const { size, mtimeMs } = await stat(file);
    return { size, mtimeMs };
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    passRecheckInterval();
    getSession.mockResolvedValue({ user: { id: 'u1' }, session: { id: 's1' } });
    dir = await mkdtemp(join(tmpdir(), 'basemap-'));
    file = join(dir, 'basemap.pmtiles');
    await writeFile(file, 'old');
    basemap.path = file;
    app = await buildTestApp();
    vi.mocked(open).mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('opens the file once for simultaneous first reads', async () => {
    const answers = await readMany();
    expect(answers.map((res) => res.payload)).toEqual(Array(5).fill('old'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens a swapped file once for simultaneous reads', async () => {
    await read();
    await swapFile('newer');
    passRecheckInterval();
    vi.mocked(open).mockClear();

    const answers = await readMany();
    expect(answers.map((res) => res.payload)).toEqual(Array(5).fill('newer'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('finishes a read on the old file before closing it', async () => {
    // The longest range that is read through the shared handle
    const oldContent = Buffer.alloc(4 * 1024 * 1024, 'o');
    await writeFile(file, oldContent);
    await read();
    const oldHandle: FileHandle = await vi.mocked(open).mock.results[0]?.value;
    const reads = vi.spyOn(oldHandle, 'read');
    const closes = vi.spyOn(oldHandle, 'close');
    const events: string[] = [];

    const running = read(`bytes=0-${oldContent.length - 1}`);
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    const readDone = reads.mock.results[0]?.value.then(() => events.push('read'));
    await swapFile('newer');
    passRecheckInterval();
    expect((await read()).payload).toBe('newer');
    expect(closes).toHaveBeenCalledTimes(1);
    const closeDone = closes.mock.results[0]?.value.then(() => events.push('closed'));

    expect((await running).rawPayload.equals(oldContent)).toBe(true);
    await Promise.all([readDone, closeDone]);
    expect(events).toEqual(['read', 'closed']);
  });

  it('takes size and ETag from the file it opened, not from the check before', async () => {
    const checked = { source: 'standard' as const, path: file, ...(await sizeAndTime()) };
    await swapFile('newer');
    passRecheckInterval();
    vi.mocked(findBasemap).mockResolvedValueOnce(checked);
    const res = await read();
    const { size, mtimeMs } = await sizeAndTime();
    expect(res.payload).toBe('newer');
    expect(res.headers['content-range']).toBe('bytes 0-4/5');
    expect(res.headers.etag).toBe(`"${size.toString(16)}-${mtimeMs.toString(16)}"`);
  });

  it('sends a whole file under its own size and ETag right after a swap', async () => {
    const before = (await read()).headers.etag;
    await swapFile('newer');
    const res = await app.inject({ method: 'GET', url: '/map/basemap' });
    expect(res.payload).toBe('newer');
    expect(res.headers['content-length']).toBe('5');
    expect(res.headers.etag).not.toBe(before);
  });

  it('looks again when the file is deleted between the check and opening it', async () => {
    vi.mocked(findBasemap).mockResolvedValueOnce({
      source: 'full',
      path: join(dir, 'deleted.pmtiles'),
      size: 1,
      mtimeMs: 1,
    });
    passRecheckInterval();
    expect((await read()).payload).toBe('old');
  });

  it('lets go of a deleted file without waiting for a request', async () => {
    await read();
    const oldHandle: FileHandle = await vi.mocked(open).mock.results[0]?.value;
    const closes = vi.spyOn(oldHandle, 'close');
    await swapFile('newer');
    basemap.changed();
    await vi.waitFor(() => expect(closes).toHaveBeenCalledTimes(1));
  });

  it('answers 404 once the file disappears and serves a later one', async () => {
    await read();
    await rm(file);
    passRecheckInterval();
    const missing = await readMany();
    expect(missing.map((res) => res.statusCode)).toEqual(Array(5).fill(404));

    await writeFile(file, 'later');
    expect((await read()).payload).toBe('later');
  });

  it('keeps serving after an open fails', async () => {
    await read();
    const other = join(dir, 'other.pmtiles');
    await writeFile(other, 'other');
    basemap.path = other;
    passRecheckInterval();
    vi.mocked(open).mockRejectedValueOnce(new Error('EMFILE: too many open files'));
    expect((await read()).statusCode).toBe(500);

    basemap.path = file;
    expect((await read()).payload).toBe('old');
    basemap.path = other;
    passRecheckInterval();
    expect((await read()).payload).toBe('other');
  });
});
