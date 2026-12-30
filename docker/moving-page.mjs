/**
 * Answers in place of Tracearr while move-database.sh works, without the app or its dependencies.
 * Ends with that script.
 */

import { createServer } from 'node:http';

const trimmed = (process.env.BASE_PATH ?? '').trim().replace(/^\/+|\/+$/g, '');
const basePath = trimmed ? `/${trimmed}` : '';

// An open page of the app takes a mode it doesn't know for a server that is ready. This is what it
// gets while TimescaleDB is prepared, and it then asks the owner not to restart.
const health = JSON.stringify({
  status: 'maintenance',
  mode: 'starting',
  moving: true,
  db: false,
  redis: false,
  initStep: 'timescale',
});

// The shape of the app's own answer while it can't serve the API
const unavailable = JSON.stringify({
  error: 'Service Unavailable',
  message: 'Tracearr is moving its database to PostgreSQL 18.',
  maintenance: true,
});

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>Tracearr is moving its database</title>
<noscript><meta http-equiv="refresh" content="30"></noscript>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.6 system-ui, sans-serif; }
main { max-width: 32rem; padding: 1.5rem; }
h1 { font-size: 1.375rem; line-height: 1.3; }
</style>
</head>
<body>
<main>
<h1>Tracearr is moving its database to PostgreSQL 18</h1>
<p>This happens once, after the update. A large database takes longer. How large it is, and when the move is done, is in the log of the container.</p>
<p>Leave the container running. If it stops, nothing is lost, but the move begins again.</p>
<p>This page opens Tracearr when it is ready.</p>
</main>
<script>
setInterval(async () => {
  try {
    const answer = await fetch(${JSON.stringify(`${basePath}/health`)}, { cache: 'no-store' });
    if (answer.ok && !(await answer.json()).moving) location.reload();
  } catch {}
}, 5000);
</script>
</body>
</html>
`;

const server = createServer((req, res) => {
  const [url = '/'] = (req.url ?? '/').split('?');
  const path = basePath && url.startsWith(`${basePath}/`) ? url.slice(basePath.length) : url;
  const [status, type, body] =
    path === '/health'
      ? [200, 'application/json; charset=utf-8', health]
      : path.startsWith('/api/')
        ? [503, 'application/json; charset=utf-8', unavailable]
        : [503, 'text/html; charset=utf-8', page];
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(status === 503 ? { 'retry-after': '30' } : {}),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
});

server.on('error', (err) => {
  console.error(`[Tracearr] No page is shown during the move: ${err.message}`);
  process.exit(1);
});
server.listen(Number(process.env.PORT) || 3000, process.env.HOST || '0.0.0.0');

// Left alone, it would keep the port from Tracearr
const script = process.ppid;
setInterval(() => {
  if (process.ppid !== script) process.exit();
}, 500);
