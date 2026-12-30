/**
 * Plex GeoIP Service Tests
 *
 * Tests the Redis caching layer added around the Plex GeoIP fetch in plexGeoip.ts:
 * - Cache hit skips the plex.tv fetch
 * - Cache miss fetches, then stores a positive entry with the 24h TTL
 * - A fetch failure, or an address Plex does not know, stores a negative entry with the 10 minute TTL
 * - Redis being unavailable degrades to the uncached fetch behavior
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CACHE_TTL } from '@tracearr/shared';

vi.mock('../cache.js', () => ({
  getCacheService: vi.fn(),
}));

vi.mock('../geoip.js', () => ({
  geoipService: {
    isPrivateIP: vi.fn().mockReturnValue(false),
    isTailscaleIP: vi.fn((ip: string) => ip === '100.100.1.2'),
    lookup: vi.fn().mockReturnValue({
      city: 'MaxMind City',
      region: null,
      country: null,
      countryCode: null,
      continent: null,
      postal: null,
      lat: null,
      lon: null,
      asnNumber: null,
      asnOrganization: null,
    }),
  },
}));

vi.mock('../geoasn.js', () => ({
  geoasnService: {
    lookup: vi.fn().mockReturnValue({ number: null, organization: null }),
  },
}));

import { getCacheService } from '../cache.js';
import { lookupGeoIP } from '../plexGeoip.js';

const PLEX_XML_RESPONSE =
  '<location code="US" country="United States" city="New York" subdivisions="New York" coordinates="40.7, -74.0"/>';

const PLEX_UNKNOWN_RESPONSE =
  '<location code="ZZ" country="Unknown" city="Unknown" subdivisions="Unknown" coordinates="0.0, 0.0"/>';

function mockCacheService(overrides: Record<string, unknown> = {}) {
  return {
    getPlexGeoipCache: vi.fn().mockResolvedValue(null),
    setPlexGeoipCache: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('lookupGeoIP Plex caching', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn());
  });

  it('returns the cached location and never calls fetch on a cache hit', async () => {
    const cached = {
      city: 'Cached City',
      region: 'NY',
      country: 'United States',
      countryCode: 'US',
      continent: null,
      postal: null,
      lat: 40.7,
      lon: -74.0,
      asnNumber: null,
      asnOrganization: null,
    };
    const cache = mockCacheService({
      getPlexGeoipCache: vi.fn().mockResolvedValue(JSON.stringify(cached)),
    });
    vi.mocked(getCacheService).mockReturnValue(cache as never);

    const result = await lookupGeoIP('1.2.3.4', true);

    expect(result.city).toBe('Cached City');
    expect(fetch).not.toHaveBeenCalled();
    expect(cache.setPlexGeoipCache).not.toHaveBeenCalled();
  });

  it('fetches on a cache miss and stores a positive entry with the 24h TTL', async () => {
    const cache = mockCacheService();
    vi.mocked(getCacheService).mockReturnValue(cache as never);
    vi.mocked(fetch).mockResolvedValue(new Response(PLEX_XML_RESPONSE, { status: 200 }));

    const result = await lookupGeoIP('1.2.3.4', true);

    expect(result.city).toBe('New York');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.setPlexGeoipCache).toHaveBeenCalledWith(
      '1.2.3.4',
      expect.stringContaining('New York'),
      CACHE_TTL.PLEX_GEOIP
    );
  });

  it('stores a negative entry with the 10 minute TTL when the plex.tv fetch fails', async () => {
    const cache = mockCacheService();
    vi.mocked(getCacheService).mockReturnValue(cache as never);
    vi.mocked(fetch).mockResolvedValue(new Response('', { status: 500 }));

    const result = await lookupGeoIP('1.2.3.4', true);

    expect(result.city).toBe('MaxMind City');
    expect(cache.setPlexGeoipCache).toHaveBeenCalledWith(
      '1.2.3.4',
      'null',
      CACHE_TTL.PLEX_GEOIP_NEGATIVE
    );
  });

  it('asks MaxMind for an address Plex does not know, never placing it at 0,0 in country ZZ', async () => {
    const cache = mockCacheService();
    vi.mocked(getCacheService).mockReturnValue(cache as never);
    vi.mocked(fetch).mockResolvedValue(new Response(PLEX_UNKNOWN_RESPONSE, { status: 200 }));

    const result = await lookupGeoIP('192.0.2.1', true);

    expect(result).toMatchObject({ city: 'MaxMind City', countryCode: null, lat: null, lon: null });
    expect(cache.setPlexGeoipCache).toHaveBeenCalledWith(
      '192.0.2.1',
      'null',
      CACHE_TTL.PLEX_GEOIP_NEGATIVE
    );
  });

  it('never sends a Tailscale address to Plex', async () => {
    vi.mocked(getCacheService).mockReturnValue(null);

    await lookupGeoIP('100.100.1.2', true);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('falls back to an uncached fetch when Redis is unavailable', async () => {
    vi.mocked(getCacheService).mockReturnValue(null);
    vi.mocked(fetch).mockResolvedValue(new Response(PLEX_XML_RESPONSE, { status: 200 }));

    const result = await lookupGeoIP('1.2.3.4', true);

    expect(result.city).toBe('New York');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to an uncached fetch when the cache read throws', async () => {
    const cache = mockCacheService({
      getPlexGeoipCache: vi.fn().mockRejectedValue(new Error('redis down')),
    });
    vi.mocked(getCacheService).mockReturnValue(cache as never);
    vi.mocked(fetch).mockResolvedValue(new Response(PLEX_XML_RESPONSE, { status: 200 }));

    const result = await lookupGeoIP('1.2.3.4', true);

    expect(result.city).toBe('New York');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
