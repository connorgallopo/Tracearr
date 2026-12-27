/**
 * The full map download against real settings and a real Redis: the choice between the maps is made
 * once per install, and two servers on one volume fetch the file once.
 */
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { REDIS_KEYS } from '@tracearr/shared';
import { createTestOwner } from '@tracearr/test-utils/factories';

const env = vi.hoisted(() => ({
  cacheDir: '',
  pin: {
    release: '',
    standard: { file: 'small.pmtiles', bytes: 0, sha256: '' },
    full: { file: 'big.pmtiles', bytes: 0, sha256: '' },
  },
}));
vi.mock('../../src/services/basemapPin.json', () => ({ default: env.pin }));
vi.mock('../../src/services/imageProxy.js', () => ({
  BASEMAP_FOLDER: 'basemap',
  get IMAGE_CACHE_DIR() {
    return env.cacheDir;
  },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (path: string) =>
      actual.stat(path.endsWith('/data/basemap.pmtiles') ? join(env.cacheDir, 'none') : path),
  };
});

import { db } from '../../src/db/client.js';
import { getRedis } from '../../src/lib/redisShared.js';
import { settings } from '../../src/db/schema.js';
import { getSetting, resetSettingsCache, setSetting } from '../../src/services/settings.js';

const MAP = Buffer.concat([Buffer.from('PMTiles'), Buffer.alloc(3_000_000, 'map data ')]);

type Service = typeof import('../../src/services/basemapDownload.js');
const servers: Service[] = [];

/** Its own copy of the module, like another process has. */
async function startServer(): Promise<Service> {
  vi.resetModules();
  const service = await import('../../src/services/basemapDownload.js');
  servers.push(service);
  return service;
}

let release: Server;
let requests = 0;

beforeAll(async () => {
  release = createServer((_req, res) => {
    requests++;
    res.setHeader('Content-Length', MAP.length);
    res.write(MAP.subarray(0, 1_000_000));
    setTimeout(() => res.end(MAP.subarray(1_000_000)), 300);
  });
  await new Promise<void>((resolve) => release.listen(0, '127.0.0.1', resolve));
  env.pin.release = `http://127.0.0.1:${(release.address() as AddressInfo).port}`;
  env.pin.full.bytes = MAP.length;
  env.pin.full.sha256 = createHash('sha256').update(MAP).digest('hex');
});

beforeEach(async () => {
  env.cacheDir = await mkdtemp(join(tmpdir(), 'basemap-'));
  resetSettingsCache();
  // What earlier runs loaded counts for a day
  await getRedis().del(REDIS_KEYS.BASEMAP_DOWNLOAD_STATE, REDIS_KEYS.BASEMAP_DOWNLOAD_USAGE);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stopBasemapDownload()));
  await rm(env.cacheDir, { recursive: true, force: true });
});

afterAll(() => void release.close());

describe('full map download', () => {
  it('keeps the first choice of a new install after its owner signs up', async () => {
    const server = await startServer();
    await server.startBasemapDownload();
    await createTestOwner();
    await server.startBasemapDownload();
    resetSettingsCache();
    expect(await getSetting('mapDetail')).toBe('standard');
  });

  it('gives full to an updated install and to a restored backup that never had the choice', async () => {
    await createTestOwner();
    await setSetting('mapDetail', 'standard');
    await db.delete(settings).where(eq(settings.name, 'mapDetail'));

    const server = await startServer();
    await server.startBasemapDownload();
    resetSettingsCache();
    expect(await getSetting('mapDetail')).toBe('full');
  });

  it('is fetched once by two servers on the same volume', async () => {
    await setSetting('mapDetail', 'full');
    const [one, two] = [await startServer(), await startServer()];
    await Promise.all([one.applyMapDetail(), two.applyMapDetail()]);
    expect(requests).toBe(1);
    expect(await readFile(one.fullBasemapPath())).toEqual(MAP);
    expect(await two.getMapDetailStatus()).toMatchObject({ inUse: 'full', downloading: false });
  });
});
