import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const maplibre = vi.hoisted(() => ({ tile: null as unknown }));
vi.mock('maplibre-gl', () => ({
  addProtocol: (_name: string, tile: unknown) => {
    maplibre.tile = tile;
  },
  setWorkerUrl: vi.fn(),
}));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({ default: 'worker.js' }));

const TILE = 'tile';

/** The smallest valid archive: a header, a directory with the world tile, and that tile. */
function archive(maxZoom: number): Uint8Array<ArrayBuffer> {
  const directory = Uint8Array.of(1, 0, 1, TILE.length, 1);
  const bytes = new Uint8Array(127 + directory.length + TILE.length);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('PMTiles'));
  bytes[7] = 3;
  view.setUint32(8, 127, true);
  view.setUint32(16, directory.length, true);
  view.setUint32(56, 127 + directory.length, true);
  view.setUint32(64, TILE.length, true);
  bytes.set([1, 1, 1, 1, 0, maxZoom], 96);
  bytes.set(directory, 127);
  bytes.set(new TextEncoder().encode(TILE), 127 + directory.length);
  return bytes;
}

let served = { bytes: archive(12), version: 'full' };
let asked: string[];

/** The server: which version it has, and parts of that one. */
async function fetchPart(address: string) {
  asked.push(address);
  if (address.endsWith('/map/basemap/status')) {
    return Response.json({ installed: true, version: served.version });
  }
  const [, version, start, end] = /\/map\/basemap\/([^/]+)\/(\d+)-(\d+)$/.exec(address) ?? [];
  if (version !== served.version) return new Response(null, { status: 404 });
  return new Response(served.bytes.slice(Number(start), Number(end) + 1));
}

type LoadTile = (
  req: { type: string; url: string },
  abort: AbortController
) => Promise<{ data: Uint8Array }>;
async function loadTile(basemapUrl: string | false | null): Promise<string> {
  const { data } = await (maplibre.tile as LoadTile)(
    { type: 'arrayBuffer', url: `pmtiles://${basemapUrl}/0/0/0` },
    new AbortController()
  );
  return new TextDecoder().decode(data);
}

describe('a map file that changes under an open tab', () => {
  beforeEach(() => {
    served = { bytes: archive(12), version: 'full' };
    asked = [];
    vi.stubGlobal('fetch', fetchPart);
  });

  afterEach(() => vi.resetModules());

  it('asks for parts by address, so that nothing in between can fetch the whole file', async () => {
    const { checkBasemap, getBasemapUrl } = await import('./maplibre');
    await checkBasemap();

    expect(await loadTile(getBasemapUrl())).toBe(TILE);
    expect(asked).toEqual([
      '/api/v1/map/basemap/status',
      '/api/v1/map/basemap/full/0-16383',
      expect.stringMatching(/^\/api\/v1\/map\/basemap\/full\/\d+-\d+$/),
    ]);
  });

  it('moves the map to the new file and its zoom levels', async () => {
    const { mapMaxZoom } = await import('./maplibre');
    const { useBasemapUrl } = await import('./useMapLibre');
    const { result } = renderHook(() => useBasemapUrl());
    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBeTruthy());
    const before = result.current;
    expect(mapMaxZoom()).toBe(14);
    await loadTile(before);
    expect(result.current).toBe(before);

    served = { bytes: archive(9), version: 'standard' };
    await act(async () => {
      await loadTile(before).catch(() => undefined);
    });
    await waitFor(() => expect(result.current).not.toBe(before));
    expect(mapMaxZoom()).toBe(11);
    expect(await loadTile(result.current)).toBe(TILE);
  });
});
