import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as HttpModule from '../../../../utils/http.js';
import { PlexClient } from '../client.js';

vi.mock('../../../../utils/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HttpModule>()),
  fetchJson: vi.fn(),
}));

import { fetchJson } from '../../../../utils/http.js';

const mockFetchJson = vi.mocked(fetchJson);
const client = new PlexClient({ url: 'http://plex.local:32400', token: 'test-token' });

beforeEach(() => {
  mockFetchJson.mockReset().mockResolvedValue({ MediaContainer: { size: 0 } });
});

describe('PlexClient getServerBandwidth', () => {
  it('asks for everything Plex keeps without a start', async () => {
    await client.getServerBandwidth(6);

    expect(mockFetchJson.mock.calls[0]?.[0]).toBe(
      'http://plex.local:32400/statistics/bandwidth?timespan=6'
    );
  });

  // Plex 1.43.6 answers 400 to at%3E%3D
  it('leaves the = of the range as it is, the only form Plex takes', async () => {
    await client.getServerBandwidth(6, 1798364384);

    expect(mockFetchJson.mock.calls[0]?.[0]).toBe(
      'http://plex.local:32400/statistics/bandwidth?timespan=6&at%3E=1798364384'
    );
  });
});
