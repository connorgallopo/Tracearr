import { beforeEach, describe, expect, it, vi } from 'vitest';

interface DbChain {
  select: ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  values: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  returning: ReturnType<typeof vi.fn>;
  groupBy: ReturnType<typeof vi.fn>;
  then: ReturnType<typeof vi.fn>;
  rows: unknown[];
}

const { chain, mockPublish, mockInvalidatePattern } = vi.hoisted(() => {
  const rows: unknown[] = [];
  const chain: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const name of [
    'select',
    'from',
    'where',
    'orderBy',
    'limit',
    'insert',
    'values',
    'update',
    'set',
    'delete',
    'returning',
    'groupBy',
  ]) {
    chain[name] = vi.fn(() => chain);
  }
  chain.then = vi.fn();
  return {
    chain: Object.assign(chain, { rows }),
    mockPublish: vi.fn().mockResolvedValue(undefined),
    mockInvalidatePattern: vi.fn().mockResolvedValue(undefined),
  };
}) as unknown as {
  chain: DbChain;
  mockPublish: ReturnType<typeof vi.fn>;
  mockInvalidatePattern: ReturnType<typeof vi.fn>;
};

vi.mock('../../../db/client.js', () => ({ db: chain }));
vi.mock('../../cache.js', () => ({
  getPubSubService: () => ({ publish: mockPublish }),
  getCacheService: () => ({ invalidatePattern: mockInvalidatePattern }),
}));
vi.mock('../../notifications/destinationCrypto.js', () => ({
  encryptConfig: vi.fn(
    (config: Record<string, unknown>) =>
      `enc:${Buffer.from(JSON.stringify(config)).toString('base64')}`
  ),
  decryptConfig: vi.fn((blob: string) =>
    blob.startsWith('enc:')
      ? {
          ok: true,
          config: JSON.parse(Buffer.from(blob.slice(4), 'base64').toString()),
          rewrap: false,
        }
      : { ok: false, reason: 'no-key' }
  ),
}));

import {
  EMPTY_COUNTS,
  createRequestService,
  readApiKey,
  toPublicRequestService,
  type RequestServiceRow,
} from '../store.js';

function makeRow(overrides: Partial<RequestServiceRow> = {}): RequestServiceRow {
  return {
    id: 'svc-1',
    serverId: 'srv-1',
    type: 'seerr',
    name: 'Beckon Requests',
    url: 'http://seerr.local:5055',
    config: 'enc:eyJhcGlLZXkiOiJrIn0=',
    configStatus: 'ok',
    enabled: true,
    takesRequests: true,
    remoteServerId: 'abc',
    version: 'develop-4fc2',
    syncCursor: null,
    lastCounts: null,
    lastSyncAt: null,
    lastFullSyncAt: null,
    lastSyncError: null,
    createdAt: new Date('2026-09-11T00:00:00Z'),
    updatedAt: new Date('2026-09-11T00:00:00Z'),
    ...overrides,
  };
}

describe('request service store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('encrypts the api key on create and never stores it in plain text', async () => {
    chain.returning.mockResolvedValueOnce([makeRow()]);
    await createRequestService({
      serverId: 'srv-1',
      type: 'seerr',
      name: 'Beckon Requests',
      url: 'http://seerr.local:5055',
      apiKey: 'k',
      remoteServerId: 'abc',
      version: 'develop-4fc2',
    });
    const values = chain.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(values.config).toBe('enc:eyJhcGlLZXkiOiJrIn0=');
    expect(values.config).not.toContain('apiKey');
    expect(mockPublish).toHaveBeenCalledWith('requests:changed', { serviceId: 'svc-1' });
    expect(mockInvalidatePattern).toHaveBeenCalledWith('tracearr:requests:analytics:v2:*');
  });

  it('reads the key back and reports a failed decrypt', () => {
    expect(readApiKey(makeRow())).toEqual({ ok: true, apiKey: 'k' });
    expect(readApiKey(makeRow({ config: 'garbage' }))).toEqual({ ok: false });
  });

  it('public shape carries counts and no config', () => {
    const pub = toPublicRequestService(makeRow(), {
      requests: 3,
      unmatchedMedia: 1,
      unmatchedUsers: 0,
    });
    expect(pub).toMatchObject({ id: 'svc-1', counts: { requests: 3 } });
    expect(JSON.stringify(pub)).not.toContain('enc:');
    expect(pub.createdAt).toBe('2026-09-11T00:00:00.000Z');
  });

  it.each([
    ['a stored key that cannot be read', { config: 'garbage' }, 'reencrypt'],
    [
      'a paused service whose key cannot be read',
      { config: 'garbage', enabled: false },
      'reencrypt',
    ],
    ['a readable key', {}, 'ok'],
    ['a built-in service, which has no key', { type: 'server', config: null }, 'ok'],
  ] as const)('reports %s before the next sync finds out', (_, overrides, status) => {
    const pub = toPublicRequestService(makeRow(overrides), EMPTY_COUNTS);

    expect(pub.configStatus).toBe(status);
    expect(chain.update).not.toHaveBeenCalled();
    expect(mockPublish).not.toHaveBeenCalled();
  });
});
