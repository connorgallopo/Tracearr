import { createGzip, gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply } from 'fastify';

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

/** Gzips text responses that nothing compressed yet (GZIP_ENABLED). */
export function registerGzip(app: FastifyInstance): void {
  app.addHook('onSend', (request, reply, payload, done) => {
    if (payload == null) return done(null, payload);

    const existing = reply.getHeader('Content-Encoding');
    if (existing && existing !== 'identity') return done(null, payload);

    // Content-Range counts the bytes of the plain file, and a 304 has no body
    if (reply.statusCode === 206 || reply.statusCode === 304) return done(null, payload);

    // Only compress text-like content types (not images, fonts, etc.)
    const ct = (reply.getHeader('Content-Type') || 'application/json') as string;
    if (!/text\/(?!event-stream)|json|xml|javascript|css/i.test(ct)) return done(null, payload);

    varyOnEncoding(reply);
    if (!acceptsGzip(request.headers['accept-encoding'])) return done(null, payload);

    // Streams (from reply.sendFile: JS, CSS, SVG, etc.)
    if (
      typeof payload === 'object' &&
      typeof (payload as NodeJS.ReadableStream).pipe === 'function'
    ) {
      reply.header('Content-Encoding', 'gzip');
      reply.removeHeader('Content-Length');
      const gz = createGzip();
      (payload as NodeJS.ReadableStream).pipe(gz);
      return done(null, gz);
    }

    // Strings and buffers (API JSON, SPA HTML)
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
      if (body.length < 1024) return done(null, payload);
      reply.header('Content-Encoding', 'gzip');
      reply.removeHeader('Content-Length');
      return done(null, gzipSync(body));
    }

    return done(null, payload);
  });
}
