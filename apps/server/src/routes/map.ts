/**
 * Map basemap routes
 *
 * Serves the self-hosted PMTiles vector basemap in parts. The browser fetches
 * only those for tiles in the current viewport, so the archive is never read
 * whole. Which file it is comes from services/basemapDownload.ts.
 */

import { open, type FileHandle } from 'node:fs/promises';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { fromNodeHeaders } from 'better-auth/node';
import { getAuth } from '../lib/auth.js';
import {
  findBasemap,
  isBuiltInBasemapMissing,
  onBasemapChange,
} from '../services/basemapDownload.js';

const RANGE_RE = /^bytes=(\d+)-(\d*)$/;
const PART_RE = /^(\d+)-(\d+)$/;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const STAT_TTL_MS = 10_000;

interface OpenFile {
  fh: FileHandle;
  size: number;
  mtimeMs: number;
  etag: string;
}

interface Archive extends OpenFile {
  path: string;
  checkedAt: number;
}

let archive: Archive | null = null;
let refreshing: Promise<Archive | null> | null = null;

// One open handle serves all range reads via pread; a viewport pan is dozens
// of small ranges and per-request open/stat/close is pure syscall churn. The
// stat is revalidated on a short TTL so a swapped archive is picked up.
// Everyone who arrives during a refresh shares it: a second open would drop a
// handle unclosed, and Node ends the process when it garbage collects one.
// Start reading as soon as this resolves: close() waits for reads already
// running, but one started after it fails.
async function getArchive(): Promise<Archive | null> {
  if (archive && Date.now() - archive.checkedAt < STAT_TTL_MS) {
    return archive;
  }
  refreshing ??= refreshArchive().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function refreshArchive(): Promise<Archive | null> {
  const checkedAt = Date.now();
  const found = await findBasemap();
  if (!found) {
    replaceArchive(null);
    return null;
  }
  const { path } = found;
  if (archive?.path === path && archive.mtimeMs === found.mtimeMs && archive.size === found.size) {
    archive.checkedAt = checkedAt;
    return archive;
  }
  let file;
  try {
    file = await openFile(path);
  } catch (err) {
    // Deleted since it was found, so another one is next in line
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return refreshArchive();
    throw err;
  }
  const next: Archive = { path, checkedAt, ...file };
  replaceArchive(next);
  return next;
}

/** Size and ETag are those of the opened file: the path may already lead to another one. */
async function openFile(path: string): Promise<OpenFile> {
  const fh = await open(path, 'r');
  try {
    const { size, mtimeMs } = await fh.stat();
    return { fh, size, mtimeMs, etag: `"${size.toString(16)}-${mtimeMs.toString(16)}"` };
  } catch (err) {
    await fh.close();
    throw err;
  }
}

const versionOf = (file: OpenFile) => file.etag.replaceAll('"', '');

async function readPart(file: OpenFile, start: number, end: number): Promise<Buffer> {
  const length = end - start + 1;
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.fh.read(buffer, 0, length, start);
  return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
}

// Not awaited, so a slow read on the old file does not hold up the new one.
function replaceArchive(next: Archive | null): void {
  const previous = archive;
  archive = next;
  previous?.fh.close().catch(() => undefined);
}

// A deleted map keeps its disk space for as long as it is open here.
onBasemapChange(() => {
  void Promise.resolve(refreshing)
    .then(() => {
      if (!archive) return null;
      archive.checkedAt = 0;
      return getArchive();
    })
    .catch(() => undefined);
});

// Tiles are public OpenStreetMap-derived bytes, so this is the one authorized
// surface that accepts Better Auth's signed cookie cache instead of forcing a
// session-store lookup: a pan issues dozens of requests, and a revoked session
// keeping basemap access for the cache TTL leaks nothing user-specific.
async function requireSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  let session = null;
  try {
    session = await getAuth().api.getSession({ headers: fromNodeHeaders(request.headers) });
  } catch {
    // fail closed
  }
  if (!session) {
    await reply.unauthorized('Authentication required');
  }
}

export const mapRoutes: FastifyPluginAsync = async (app) => {
  // The archive ships in the image, so a missing file means something removed it
  // — almost always a volume mounted over the directory it lives in.
  app.get('/basemap/status', { preHandler: [requireSession] }, async () => {
    const current = await getArchive();
    return {
      installed: current !== null && !(await isBuiltInBasemapMissing()),
      version: current && versionOf(current),
    };
  });

  // A part with an address of its own, and not a range of the whole file: a proxy may drop the
  // range and fetch the file whole, which Cloudflare does for everything it is set to cache.
  app.get<{ Params: { version: string; part: string } }>(
    '/basemap/:version/:part',
    { preHandler: [requireSession] },
    async (request, reply) => {
      const current = await getArchive();
      if (!current || request.params.version !== versionOf(current)) {
        reply.header('Cache-Control', 'no-store');
        return reply.notFound('This version of the basemap is not installed');
      }
      const match = PART_RE.exec(request.params.part);
      const start = Number(match?.[1] ?? NaN);
      const end = Math.min(Number(match?.[2] ?? NaN), current.size - 1);
      if (!(start <= end && end - start < MAX_BUFFERED_BYTES)) {
        return reply.badRequest('Invalid part of the basemap');
      }
      reply.header('Cache-Control', 'private, max-age=31536000, immutable');
      reply.type('application/octet-stream');
      return reply.send(await readPart(current, start, end));
    }
  );

  // For tabs that were opened before the parts had addresses
  app.get('/basemap', { preHandler: [requireSession] }, async (request, reply) => {
    const current = await getArchive();
    if (!current) {
      return reply.notFound('Basemap not installed');
    }

    reply.header('Accept-Ranges', 'bytes');
    // The client reads the ETag with the archive header and drops its own
    // cache when it changes, so repeat range reads can come from the browser.
    reply.header('Cache-Control', 'private, max-age=86400');
    reply.header('ETag', current.etag);
    reply.type('application/octet-stream');

    if (request.headers['if-none-match'] === current.etag) {
      return reply.status(304).send();
    }

    // If-Range names the version the client has a part of; of another one it needs the whole
    const ifRange = request.headers['if-range'];
    const sameVersion = ifRange === undefined || ifRange === current.etag;
    const match = sameVersion ? RANGE_RE.exec(request.headers.range ?? '') : null;
    let part: { start: number; end: number } | null = null;
    if (match?.[1] !== undefined) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), current.size - 1) : current.size - 1;
      if (start >= current.size || start > end) {
        reply.header('Content-Range', `bytes */${current.size}`);
        return reply.status(416).send();
      }
      part = { start, end };
    }
    const partHeaders = ({ start, end }: { start: number; end: number }, bytes: number) =>
      reply
        .status(206)
        .header('Content-Range', `bytes ${start}-${end}/${current.size}`)
        .header('Content-Length', bytes);

    // What the map asks for. Anything longer is streamed, as it could be the whole file.
    if (part && part.end - part.start < MAX_BUFFERED_BYTES) {
      const bytes = await readPart(current, part.start, part.end);
      partHeaders(part, bytes.length);
      return reply.send(bytes);
    }

    // A handle of its own: the shared one closes when the map is swapped, mid-stream too
    const file = await openFile(current.path);
    if (part && file.etag === current.etag) {
      partHeaders(part, part.end - part.start + 1);
      return reply.send(file.fh.createReadStream(part));
    }
    reply.header('ETag', file.etag);
    reply.header('Content-Length', file.size);
    return reply.send(file.fh.createReadStream());
  });
};
