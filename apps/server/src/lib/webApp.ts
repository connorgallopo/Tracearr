import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { deriveScheme } from './betterAuthRequest.js';
import { escapeHtml } from '../utils/sanitizeText.js';
import { resolveWebAsset } from '../utils/webRoot.js';

/** The caching for a file under the web root, asked for with forward slashes. */
function cacheControlFor(file: string): string {
  // Vite content-hashes /assets/ filenames, so they are immutable; basemap
  // glyphs and sprites are stable vendored files. Icons and the manifest keep
  // their names when they change.
  if (file.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  if (file.startsWith('basemaps/')) return 'public, max-age=604800';
  return 'public, max-age=3600';
}

/** Serves the built web app from `root`, under `basePath` ('' or '/prefix'). */
export async function registerWebApp(
  app: FastifyInstance,
  { root, basePath }: { root: string; basePath: string }
): Promise<void> {
  // Read index.html once at startup for <base> tag injection
  const cachedIndexHtml = readFileSync(resolve(root, 'index.html'), 'utf-8');

  // Register @fastify/static for reply.sendFile() without auto-serving routes.
  // We handle all routing ourselves to inject <base> into index.html responses.
  // Cache-Control is ours alone, so the plugin's own max-age=0 is off. setHeaders runs for
  // a file, a range of it and its 304, never for an error, so no error gets a file's lifetime.
  await app.register(fastifyStatic, {
    root,
    prefix: '/',
    serve: false,
    preCompressed: true,
    cacheControl: false,
    setHeaders: (reply, path) => {
      reply.header('Cache-Control', cacheControlFor(relative(root, path).split(sep).join('/')));
    },
  });

  // All non-API requests: serve static assets or SPA fallback with <base> tag
  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/') || request.url === '/health') {
      return reply.code(404).send({ error: 'Not Found' });
    }

    // Redirect to basePath if original URL isn't under it (e.g. "/" to "/tracearr/")
    if (basePath) {
      const originalUrl = request.originalUrl;
      // The router and the relative asset paths need the slash after the base path
      if (/^[^?]*/.exec(originalUrl)?.[0] === basePath) {
        return reply.redirect(`${basePath}/${originalUrl.slice(basePath.length)}`);
      }
      if (!originalUrl.startsWith(`${basePath}/`)) {
        return reply.redirect(`${basePath}/`);
      }
    }

    // request.url is already stripped by rewriteUrl
    const urlPath = request.url.split('?', 1)[0] ?? '/';

    // resolveWebAsset returns null for anything escaping the web root, so a crafted
    // path falls through to the SPA response instead of stat-ing the filesystem.
    const assetPath = resolveWebAsset(root, urlPath);

    // Serve static files (paths with a file extension). index.html is only right
    // with <base> in it, so its own address gets the SPA response too.
    if (
      assetPath &&
      assetPath !== 'index.html' &&
      /\.\w+$/.test(urlPath) &&
      existsSync(resolve(root, assetPath))
    ) {
      return reply.sendFile(assetPath);
    }

    // A hashed chunk that no longer exists after an upgrade must 404; the HTML
    // fallback would resolve as a module and break the import with a parse error.
    if (assetPath === 'assets' || assetPath?.startsWith('assets/')) {
      return reply.code(404).header('Cache-Control', 'no-store').send();
    }

    // SPA fallback: always inject <base> tag so relative asset paths (./assets/...)
    // resolve correctly on nested routes like /library/watch
    const baseHref = basePath ? `${basePath}/` : '/';
    // Link preview crawlers need og:image as an absolute URL.
    const ogImage = escapeHtml(
      `${deriveScheme(request)}://${request.host}${baseHref}images/og_image.png`
    );
    const html = cachedIndexHtml.replace(
      '<head>',
      `<head>\n    <base href="${baseHref}">\n    <meta property="og:image" content="${ogImage}" />`
    );
    reply.header('Cache-Control', 'no-cache');
    return reply.type('text/html').send(html);
  });
}
