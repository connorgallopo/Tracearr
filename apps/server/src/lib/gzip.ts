import { pipeline } from 'node:stream';
import { constants, createGzip, gzip, gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply } from 'fastify';

/** Most of the gain for a third of the time of the default level */
const FAST = { level: constants.Z_BEST_SPEED };
/** Takes long enough on a small host that it goes to another thread */
const LARGE_BYTES = 256 * 1024;

function acceptsGzip(header = ''): boolean {
  return header.split(',').some((entry) => {
    const [name, ...params] = entry.toLowerCase().split(';');
    return name?.trim() === 'gzip' && !params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
  });
}

function varyOnEncoding(reply: FastifyReply): void {
  const current = String(reply.getHeader('Vary') ?? '');
  if (/accept-encoding|\*/i.test(current)) return;
  reply.header('Vary', current ? `${current}, Accept-Encoding` : 'Accept-Encoding');
}

/** Gzips text responses that nothing compressed yet. Proxies pass those on as they are. */
export function registerGzip(app: FastifyInstance): void {
  const streamed = new WeakSet<FastifyReply>();

  app.addHook('onSend', (request, reply, payload, done) => {
    if (payload == null) return done(null, payload);

    // The stream failed before its first byte, and this is the error that goes out in its place
    if (streamed.delete(reply)) reply.removeHeader('Content-Encoding');

    const existing = reply.getHeader('Content-Encoding');
    if (existing && existing !== 'identity') return done(null, payload);

    // Content-Range counts the bytes of the plain file, and a 304 has no body
    if (reply.statusCode === 206 || reply.statusCode === 304) return done(null, payload);

    // Only compress text-like content types (not images, fonts, etc.). Not the page itself: it is
    // 2 kB, and a proxy that adds something to it, such as a theme, has to be able to read it.
    const ct = (reply.getHeader('Content-Type') || 'application/json') as string;
    if (!/text\/(?!event-stream|html)|json|xml|javascript|css/i.test(ct))
      return done(null, payload);

    varyOnEncoding(reply);
    if (!acceptsGzip(request.headers['accept-encoding'])) return done(null, payload);

    // Streams (from reply.sendFile: JS, CSS, SVG, etc.)
    if (
      typeof payload === 'object' &&
      typeof (payload as NodeJS.ReadableStream).pipe === 'function'
    ) {
      reply.header('Content-Encoding', 'gzip');
      reply.removeHeader('Content-Length');
      streamed.add(reply);
      const gz = createGzip();
      // Ends both when one fails or the client leaves; the failure reaches Fastify through gz
      pipeline(payload as NodeJS.ReadableStream, gz, () => undefined);
      return done(null, gz);
    }

    // Strings and buffers (API JSON, SPA HTML)
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
      if (body.length < 1024) return done(null, payload);
      reply.header('Content-Encoding', 'gzip');
      reply.removeHeader('Content-Length');
      if (body.length < LARGE_BYTES) return done(null, gzipSync(body, FAST));
      gzip(body, FAST, done);
      return;
    }

    return done(null, payload);
  });
}
