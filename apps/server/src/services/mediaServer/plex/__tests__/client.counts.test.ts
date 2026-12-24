import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as HttpModule from '../../../../utils/http.js';
import { PlexClient } from '../client.js';
import { NOT_NEEDED } from '../../types.js';

vi.mock('../../../../utils/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HttpModule>()),
  fetchJson: vi.fn(),
  fetchText: vi.fn(),
  plexHeaders: vi.fn().mockReturnValue({ 'X-Plex-Token': 'test-token' }),
}));

import { fetchJson, HttpClientError } from '../../../../utils/http.js';

const mockFetchJson = vi.mocked(fetchJson);
const SHOWS = { id: '2', type: 'show' };
const SINCE = { kind: 'date', since: new Date('2026-12-01T00:00:00Z') } as const;
const SINCE_UNIX = SINCE.since.getTime() / 1000;

function makeClient() {
  return new PlexClient({ url: 'http://plex.local:32400', token: 'test-token' });
}

interface Asked {
  path: string;
  type: string | null;
  updatedAfter: number | null;
  start: string | undefined;
  size: string | undefined;
}

function asked(url: string, options: unknown): Asked {
  const { pathname, searchParams } = new URL(url);
  const { headers } = options as { headers: Record<string, string> };
  return {
    path: pathname,
    type: searchParams.get('type'),
    updatedAfter: searchParams.has('updatedAt>>') ? Number(searchParams.get('updatedAt>>')) : null,
    start: headers['X-Plex-Container-Start'],
    size: headers['X-Plex-Container-Size'],
  };
}

/** Answers every count with what count returns for the request */
function answerCounts(count: (request: Asked) => number) {
  mockFetchJson.mockImplementation(async (url, options) => ({
    MediaContainer: { size: 0, totalSize: count(asked(url, options)) },
  }));
}

const requests = () => mockFetchJson.mock.calls.map(([url, options]) => asked(url, options));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PlexClient countLibrary', () => {
  it('counts shows, seasons and episodes without downloading any', async () => {
    answerCounts(({ path, type }) =>
      path.endsWith('/allLeaves') ? 6720 : type === '3' ? 626 : 259
    );

    expect(await makeClient().countLibrary(SHOWS)).toEqual({
      items: 259,
      containers: 626,
      leaves: 6720,
    });
    expect(requests().map(({ size }) => size)).toEqual(['0', '0', '0']);
  });

  it('counts artists, albums and tracks', async () => {
    answerCounts(({ path, type }) =>
      path.endsWith('/allLeaves') ? 8953 : type === '9' ? 1027 : 163
    );

    expect(await makeClient().countLibrary({ id: '4', type: 'artist' })).toEqual({
      items: 163,
      containers: 1027,
      leaves: 8953,
    });
  });

  it('asks a movie library for its movies alone', async () => {
    answerCounts(() => 1664);

    expect(await makeClient().countLibrary({ id: '3', type: 'movie' })).toEqual({
      items: 1664,
      containers: 0,
      leaves: 0,
    });
    expect(mockFetchJson).toHaveBeenCalledTimes(1);
  });

  it('counts what changed from the cursor second on', async () => {
    answerCounts(() => 0);

    expect(await makeClient().countLibrary(SHOWS, SINCE)).toEqual({
      items: 0,
      containers: 0,
      leaves: 0,
    });
    // Plex reads this filter as strictly after
    expect(requests().map(({ updatedAfter }) => updatedAfter)).toEqual(
      Array.from({ length: 3 }, () => SINCE_UNIX - 1)
    );
  });

  it('answers with the changes when the server applies the filter', async () => {
    answerCounts(({ path, updatedAfter }) =>
      updatedAfter === SINCE_UNIX - 1 && path.endsWith('/allLeaves') ? 12 : 0
    );

    expect(await makeClient().countLibrary(SHOWS, SINCE)).toEqual({
      items: 0,
      containers: 0,
      leaves: 12,
    });
  });

  it('has no answer when the server ignores the filter and counts everything', async () => {
    answerCounts(() => 259);

    expect(await makeClient().countLibrary(SHOWS, SINCE)).toBe(NOT_NEEDED);
  });
});

describe('PlexClient countLibrary on servers that answer differently', () => {
  it('has no answer when one listing applies the filter and another ignores it', async () => {
    answerCounts(({ path, updatedAfter }) => {
      if (path.endsWith('/allLeaves')) return 6720;
      return updatedAfter === SINCE_UNIX - 1 ? 1 : 0;
    });

    expect(await makeClient().countLibrary(SHOWS, SINCE)).toBe(NOT_NEEDED);
  });

  it('has no answer when the server leaves out the total', async () => {
    mockFetchJson.mockResolvedValue({ MediaContainer: { size: 0 } });

    expect(await makeClient().countLibrary(SHOWS)).toBe(NOT_NEEDED);
  });
});

describe('PlexClient listRatingKeys', () => {
  it.each([
    { level: 'items', path: '/library/sections/2/all', type: null },
    { level: 'containers', path: '/library/sections/2/all', type: '3' },
    { level: 'leaves', path: '/library/sections/2/allLeaves', type: null },
  ] as const)('lists the keys at the $level level', async ({ level, path, type }) => {
    mockFetchJson.mockResolvedValue({
      MediaContainer: { totalSize: 2, Metadata: [{ ratingKey: '10' }, { ratingKey: '11' }] },
    });

    expect([...(await makeClient().listRatingKeys(SHOWS, level))]).toEqual(['10', '11']);
    expect(requests()).toEqual([expect.objectContaining({ path, type, start: '0' })]);
  });

  it('keeps an item in the Plex trash, which the counts include too', async () => {
    mockFetchJson.mockResolvedValue({
      MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: '10', deletedAt: 1_798_000_000 }] },
    });

    expect([...(await makeClient().listRatingKeys(SHOWS, 'items'))]).toEqual(['10']);
  });

  it('pages until the total is covered', async () => {
    mockFetchJson.mockImplementation(async (url, options) => {
      const start = Number(asked(url, options).start);
      const size = Number(asked(url, options).size);
      const Metadata = Array.from({ length: Math.min(size, 2500 - start) }, (_, i) => ({
        ratingKey: String(start + i),
      }));
      return { MediaContainer: { totalSize: 2500, Metadata } };
    });

    expect((await makeClient().listRatingKeys(SHOWS, 'leaves')).size).toBe(2500);
    expect(requests().map(({ start }) => start)).toEqual(['0', '1000', '2000']);
  });

  it('keeps to the page size set for a server that struggles with large pages', async () => {
    vi.stubEnv('LIBRARY_SYNC_PAGE_SIZE', '75');
    vi.resetModules();
    try {
      const { PlexClient: Configured } = await import('../client.js');
      const http = await import('../../../../utils/http.js');
      vi.mocked(http.fetchJson).mockResolvedValue({ MediaContainer: { totalSize: 0 } });

      await new Configured({ url: 'http://plex.local', token: 't' }).listRatingKeys(SHOWS, 'items');

      const [url, options] = vi.mocked(http.fetchJson).mock.calls[0] ?? [];
      expect(asked(String(url), options).size).toBe('75');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('throws when the listing stops short, so nothing is taken for deleted', async () => {
    mockFetchJson
      .mockResolvedValueOnce({
        MediaContainer: { totalSize: 2, Metadata: [{ ratingKey: '10' }] },
      })
      .mockResolvedValueOnce({ MediaContainer: { totalSize: 2 } });

    await expect(makeClient().listRatingKeys(SHOWS, 'items')).rejects.toThrow('1 of 2');
  });
});

describe('PlexClient getItemsByRatingKey', () => {
  const movie = (ratingKey: string) => ({
    ratingKey,
    title: `Movie ${ratingKey}`,
    type: 'movie',
    addedAt: 1_798_000_000,
    Guid: [{ id: `tmdb://${ratingKey}` }],
    Genre: [{ tag: 'Action' }, { tag: 'Crime' }, { tag: 'Drama' }],
  });

  it('reads items by id with their external ids and full genres', async () => {
    mockFetchJson.mockResolvedValue({ MediaContainer: { Metadata: [movie('7')] } });

    const items = await makeClient().getItemsByRatingKey(['7', '8']);

    expect(items).toEqual([
      expect.objectContaining({ ratingKey: '7', tmdbId: 7, genres: ['Action', 'Crime', 'Drama'] }),
    ]);
    const url = new URL(String(mockFetchJson.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/library/metadata/7,8');
    expect(url.searchParams.get('includeGuids')).toBe('1');
  });

  it('leaves out an item in the Plex trash, so a retired copy is not brought back', async () => {
    mockFetchJson.mockResolvedValue({
      MediaContainer: { Metadata: [{ ...movie('7'), deletedAt: 1_798_000_000 }, movie('8')] },
    });

    const items = await makeClient().getItemsByRatingKey(['7', '8']);

    expect(items.map((item) => item.ratingKey)).toEqual(['8']);
  });

  it('keeps a show Plex marks deleted because one of its episodes is in the trash', async () => {
    const show = { ratingKey: '9', title: 'Severance', type: 'show', addedAt: 1_798_000_000 };
    mockFetchJson.mockResolvedValue({
      MediaContainer: { Metadata: [{ ...show, deletedAt: 1_798_000_000 }] },
    });

    const items = await makeClient().getItemsByRatingKey(['9']);

    expect(items.map((item) => item.ratingKey)).toEqual(['9']);
  });

  it('answers with nothing for a batch the server no longer has', async () => {
    mockFetchJson.mockRejectedValue(
      new HttpClientError({
        service: 'plex',
        statusCode: 404,
        statusText: 'Not Found',
        url: 'http://plex.local:32400/library/metadata/7',
      })
    );

    expect(await makeClient().getItemsByRatingKey(['7'])).toEqual([]);
  });
});
