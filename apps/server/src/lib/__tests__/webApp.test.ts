import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerGzip } from '../gzip.js';
import { registerOriginPolicy } from '../origins.js';
import { registerWebApp } from '../webApp.js';

const SCRIPT = Buffer.from(`export const words = "${randomBytes(3000).toString('hex')}";`);
const STYLE = Buffer.from(`.a{color:red}/*${'x'.repeat(2000)}*/`);
/** Random, so that it is as long compressed */
const LONG = randomBytes(200_000).toString('hex');
const INDEX = `<!doctype html><html><head><title>t</title></head><body>${'x'.repeat(2000)}</body></html>`;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const BROWSER = 'gzip, deflate, br, zstd';

let root: string;
let app: FastifyInstance | undefined;

function put(name: string, body: string | Buffer) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), body);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'web-app-'));
  put('index.html', INDEX);
  put('assets/index-abc123.js', SCRIPT);
  put('assets/index-abc123.js.br', brotliCompressSync(SCRIPT));
  put('assets/index-abc123.js.gz', gzipSync(SCRIPT));
  put('assets/plain-abc123.css', STYLE);
  put('basemaps/fonts/0-255.pbf', randomBytes(64));
  put('site.webmanifest', '{"name":"Tracearr"}');
  put('favicon.ico', randomBytes(64));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function build({ basePath = '', gzip = false } = {}) {
  const built = Fastify({
    rewriteUrl(req) {
      const url = req.url ?? '/';
      const isUnder = basePath && (url === basePath || url.startsWith(`${basePath}/`));
      return isUnder ? url.slice(basePath.length) || '/' : url;
    },
  });
  await registerOriginPolicy(built);
  if (gzip) registerGzip(built);
  await registerWebApp(built, { root, basePath });
  built.get('/api/v1/list', async () => ({ rows: 'x'.repeat(2000) }));
  built.get('/api/v1/long-list', async () => ({ rows: LONG }));
  built.get('/api/v1/broken', (_request, reply) => {
    const file = new Readable({ read: () => file.destroy(new Error('disk gone')) });
    return reply.type('text/plain').send(file);
  });
  app = built;
  return built;
}

const decode: Record<string, (body: Buffer) => Buffer> = {
  br: brotliDecompressSync,
  gzip: gunzipSync,
  identity: (body) => body,
};

describe.each([{ gzip: false }, { gzip: true }])(
  'web app files, GZIP_ENABLED $gzip',
  ({ gzip }) => {
    it.each([
      [BROWSER, 'br'],
      ['gzip', 'gzip'],
      ['br;q=0, gzip', 'gzip'],
      ['identity', 'identity'],
      ['br;q=0, gzip;q=0', 'identity'],
      [undefined, 'identity'],
    ])('answers Accept-Encoding %s with %s and the same bytes', async (accept, encoding) => {
      const server = await build({ gzip });
      const res = await server.inject({
        url: '/assets/index-abc123.js',
        headers: accept ? { 'accept-encoding': accept } : {},
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding'] ?? 'identity').toBe(encoding);
      expect(decode[encoding]!(res.rawPayload).equals(SCRIPT)).toBe(true);
      expect(res.headers['content-length']).toBe(String(res.rawPayload.length));
      expect(res.headers['content-type']).toMatch(/javascript/);
      expect(res.headers['cache-control']).toBe(IMMUTABLE);
      expect(String(res.headers.vary).toLowerCase().split(/,\s*/)).toEqual([
        'origin',
        'accept-encoding',
      ]);
    });

    it('answers HEAD with the headers of the GET and no body', async () => {
      const server = await build({ gzip });
      const request = { url: '/assets/index-abc123.js', headers: { 'accept-encoding': BROWSER } };
      const get = await server.inject(request);
      const head = await server.inject({ ...request, method: 'HEAD' });

      expect(head.rawPayload).toHaveLength(0);
      for (const name of ['content-encoding', 'content-length', 'cache-control', 'vary', 'etag']) {
        expect(head.headers[name], name).toBe(get.headers[name]);
      }
    });

    it.each([undefined, 'gzip'])('sends an untouched slice for a Range with %s', async (accept) => {
      const server = await build({ gzip });
      const res = await server.inject({
        url: '/assets/plain-abc123.css',
        headers: { range: 'bytes=0-99', ...(accept && { 'accept-encoding': accept }) },
      });

      expect(res.statusCode).toBe(206);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['content-range']).toBe(`bytes 0-99/${STYLE.length}`);
      expect(res.headers['content-length']).toBe('100');
      expect(res.rawPayload.equals(STYLE.subarray(0, 100))).toBe(true);
    });

    it('answers 304 to the variant it sent and the full file to another one', async () => {
      const server = await build({ gzip });
      const url = '/assets/index-abc123.js';
      const { headers } = await server.inject({ url, headers: { 'accept-encoding': BROWSER } });
      const etag = String(headers.etag);

      const same = await server.inject({
        url,
        headers: { 'accept-encoding': BROWSER, 'if-none-match': etag },
      });
      expect(same.statusCode).toBe(304);
      expect(same.rawPayload).toHaveLength(0);
      expect(same.headers['cache-control']).toBe(IMMUTABLE);

      const other = await server.inject({ url, headers: { 'if-none-match': etag } });
      expect(other.statusCode).toBe(200);
      expect(other.rawPayload.equals(SCRIPT)).toBe(true);
    });

    it.each(['/assets/gone-abc123.js', '/assets/gone', '/assets/', '/assets/gone.js.br'])(
      'answers 404 for the unknown file %s and lets nobody keep it',
      async (url) => {
        const server = await build({ gzip });
        const res = await server.inject({ url, headers: { 'accept-encoding': BROWSER } });

        expect(res.statusCode).toBe(404);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toBe('');
      }
    );

    it('does not let a refused range be kept as the file', async () => {
      const server = await build({ gzip });
      const res = await server.inject({
        url: '/assets/index-abc123.js',
        headers: { range: 'bytes=999999-' },
      });

      expect(res.statusCode).toBe(416);
      expect(res.headers['cache-control']).toBeUndefined();
    });

    it.each([
      ['/basemaps/fonts/0-255.pbf', 'public, max-age=604800'],
      ['/site.webmanifest', 'public, max-age=3600'],
      ['/favicon.ico', 'public, max-age=3600'],
    ])('sends %s with %s', async (url, cacheControl) => {
      const server = await build({ gzip });
      const res = await server.inject({ url });

      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe(cacheControl);
    });

    it.each(['', '/tracearr'])(
      'puts the base path "%s" into every page address',
      async (basePath) => {
        const server = await build({ gzip, basePath });
        for (const path of ['/', '/library/watch', '/index.html']) {
          const res = await server.inject({ url: `${basePath}${path}` });

          expect(res.body, path).toContain(`<base href="${basePath}/">`);
          expect(res.headers['cache-control'], path).toBe('no-cache');
        }
      }
    );

    it('serves files under the base path and sends everything else there', async () => {
      const server = await build({ gzip, basePath: '/tracearr' });
      const file = await server.inject({
        url: '/tracearr/assets/index-abc123.js',
        headers: { 'accept-encoding': BROWSER },
      });
      expect(brotliDecompressSync(file.rawPayload).equals(SCRIPT)).toBe(true);
      expect((await server.inject('/tracearr/assets/gone.js')).statusCode).toBe(404);

      const outside = await server.inject('/history');
      expect(outside.statusCode).toBe(302);
      expect(outside.headers.location).toBe('/tracearr/');
    });
  }
);

describe('the base path without its slash', () => {
  it.each([
    ['/t', '/t/'],
    ['/t?x=1', '/t/?x=1'],
    ['/tx', '/t/'],
  ])('sends %s to %s', async (url, location) => {
    const server = await build({ basePath: '/t' });
    const res = await server.inject(url);

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(location);
  });

  it('opens the app at the address with the slash', async () => {
    const server = await build({ basePath: '/t' });
    const res = await server.inject('/t/?x=1');

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<base href="/t/">');
  });
});

describe('gzip while answering', () => {
  it('compresses files without a copy and API answers, and keeps Vary: Origin', async () => {
    const server = await build({ gzip: true });
    for (const url of ['/assets/plain-abc123.css', '/api/v1/list']) {
      const res = await server.inject({ url, headers: { 'accept-encoding': 'gzip' } });

      expect(res.headers['content-encoding'], url).toBe('gzip');
      expect(gunzipSync(res.rawPayload).toString(), url).toContain('x'.repeat(2000));
      expect(String(res.headers.vary).toLowerCase(), url).toBe('origin, accept-encoding');
    }
  });

  it('leaves the page readable for a proxy that adds to it', async () => {
    const server = await build({ gzip: true });
    const res = await server.inject({ url: '/', headers: { 'accept-encoding': 'gzip' } });

    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toContain('</head>');
  });

  it('compresses a long answer whole', async () => {
    const server = await build({ gzip: true });
    const res = await server.inject({
      url: '/api/v1/long-list',
      headers: { 'accept-encoding': 'gzip' },
    });

    expect(res.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual({ rows: LONG });
  });

  it('answers a file that cannot be read with an error a browser can read', async () => {
    const server = await build({ gzip: true });
    const res = await server.inject({
      url: '/api/v1/broken',
      headers: { 'accept-encoding': 'gzip' },
    });

    expect(res.statusCode).toBe(500);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.json()).toMatchObject({ message: 'disk gone' });
  });

  it('leaves a 304 without a body or an encoding', async () => {
    const server = await build({ gzip: true });
    const url = '/assets/plain-abc123.css';
    const headers = { 'accept-encoding': 'gzip' };
    const { etag } = (await server.inject({ url, headers })).headers;
    const res = await server.inject({ url, headers: { ...headers, 'if-none-match': etag } });

    expect(res.statusCode).toBe(304);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.rawPayload).toHaveLength(0);
  });

  it.each([undefined, 'gzip;q=0', 'br'])(
    'leaves an answer plain for %s and says it varies',
    async (accept) => {
      const server = await build({ gzip: true });
      const res = await server.inject({
        url: '/api/v1/list',
        headers: accept ? { 'accept-encoding': accept } : {},
      });

      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.json()).toEqual({ rows: 'x'.repeat(2000) });
      expect(String(res.headers.vary).toLowerCase()).toBe('origin, accept-encoding');
    }
  );
});
