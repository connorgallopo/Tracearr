/**
 * Server routes tests
 *
 * Tests the API endpoints for server management:
 * - GET /servers - List connected servers
 * - POST /servers - Add a new server
 * - DELETE /servers/:id - Remove a server
 * - POST /servers/:id/sync - Force sync
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { WS_EVENTS, type AuthUser } from '@tracearr/shared';

// Mock dependencies before imports
vi.mock('../../db/client.js', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('../../utils/crypto.js', () => ({
  encrypt: vi.fn((token: string) => `encrypted_${token}`),
  decrypt: vi.fn((token: string) => token.replace('encrypted_', '')),
}));

const { mockServerIdentity } = vi.hoisted(() => ({ mockServerIdentity: vi.fn() }));

vi.mock('../../services/mediaServer/index.js', () => ({
  verifyServerAdmin: vi.fn(),
  createMediaServerClient: () => ({ getServerIdentity: mockServerIdentity }),
  PlexClient: {
    getAccountInfo: vi.fn(),
    AdminVerifyError: {
      CONNECTION_FAILED: 'CONNECTION_FAILED',
      NOT_ADMIN: 'NOT_ADMIN',
    },
  },
  JellyfinClient: {
    AdminVerifyError: {
      CONNECTION_FAILED: 'CONNECTION_FAILED',
      INVALID_KEY: 'INVALID_KEY',
      NOT_ADMIN: 'NOT_ADMIN',
    },
  },
}));

vi.mock('../../services/sync.js', () => ({
  syncServer: vi.fn(),
}));

const mockPublish = vi.fn(() => Promise.resolve());
vi.mock('../../services/cache.js', () => ({
  getCacheService: vi.fn().mockReturnValue({
    invalidateServerStats: vi.fn().mockResolvedValue(undefined),
  }),
  getPubSubService: () => ({ publish: mockPublish }),
}));

vi.mock('../../jobs/serverUpdateChecker.js', () => ({
  installedVersionOf: vi.fn().mockResolvedValue(null),
  refreshServerVersion: vi.fn(),
}));

vi.mock('../../services/serverVersionHistory.js', () => ({
  recordServerVersion: vi.fn().mockResolvedValue(true),
  readVersionChanges: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('../../services/serverOutages.js', () => ({
  readOpenOutages: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('../../jobs/librarySyncQueue.js', () => ({
  enqueueLibrarySync: vi.fn().mockResolvedValue(undefined),
  markFirstSyncOwed: vi.fn().mockResolvedValue(undefined),
  rebuildAutoSyncSchedules: vi.fn().mockResolvedValue(undefined),
  scheduleAutoSync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/serverLiveStats.js', () => ({
  clearServersLiveStats: vi.fn(),
  forgetServerLiveStats: vi.fn(),
  getServerResourceStats: vi.fn(),
  getServerLiveStats: vi.fn(),
  getServersLiveStats: vi.fn(),
}));

vi.mock('../../services/serverIdentity.js', () => ({
  readServerIdentity: vi.fn(),
  sharesKnownUsers: vi.fn(),
}));

vi.mock('../../services/sseManager.js', () => ({
  sseManager: {
    refresh: vi.fn().mockResolvedValue(undefined),
    removeServer: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../jobs/poller/index.js', () => ({ isPollerRunning: () => true }));

vi.mock('../../services/historicalServers.js', () => ({
  markServerHistorical: vi.fn(),
  resumeServer: vi.fn(),
}));

vi.mock('../../services/settings.js', () => ({
  rearmImportedHistoryLink: vi.fn().mockResolvedValue(undefined),
  getSetting: vi.fn().mockResolvedValue({ local: true, plex: true, oidc: true, member: true }),
}));

vi.mock('../../lib/revoke.js', () => ({ revokeUnlessStillIn: vi.fn() }));

vi.mock('../../lib/authGuards.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/authGuards.js')>()),
  assertOwnerKeepsALoginAfter: vi.fn(),
}));

vi.mock('../../jobs/requestSyncQueue.js', () => ({
  scheduleRequestSync: vi.fn().mockResolvedValue(undefined),
  enqueueRequestSync: vi.fn().mockResolvedValue('job-1'),
}));

vi.mock('../../jobs/importQueue.js', () => ({
  holdServerHistoryImport: vi.fn().mockResolvedValue(undefined),
  dropHeldImport: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/import/siloHistory.js', () => ({
  clearHistoryCursor: vi.fn().mockResolvedValue(undefined),
}));

import type { SQL } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { dropHeldImport, holdServerHistoryImport } from '../../jobs/importQueue.js';
import { clearHistoryCursor } from '../../services/import/siloHistory.js';
import {
  enqueueLibrarySync,
  rebuildAutoSyncSchedules,
  scheduleAutoSync,
} from '../../jobs/librarySyncQueue.js';
import { enqueueRequestSync, scheduleRequestSync } from '../../jobs/requestSyncQueue.js';
import { getCacheService } from '../../services/cache.js';
import { markServerHistorical, resumeServer } from '../../services/historicalServers.js';
import { renderSql } from '../../test/helpers.js';
import { rearmImportedHistoryLink } from '../../services/settings.js';
import { PlexClient, verifyServerAdmin } from '../../services/mediaServer/index.js';
import {
  clearServersLiveStats,
  forgetServerLiveStats,
  getServerLiveStats,
  getServerResourceStats,
  getServersLiveStats,
} from '../../services/serverLiveStats.js';
import { syncServer } from '../../services/sync.js';
import { installedVersionOf, refreshServerVersion } from '../../jobs/serverUpdateChecker.js';
import { readOpenOutages } from '../../services/serverOutages.js';
import { readVersionChanges, recordServerVersion } from '../../services/serverVersionHistory.js';
import { readServerIdentity, sharesKnownUsers } from '../../services/serverIdentity.js';
import { sseManager } from '../../services/sseManager.js';
import { revokeUnlessStillIn } from '../../lib/revoke.js';
import { assertOwnerKeepsALoginAfter } from '../../lib/authGuards.js';
import { serverRoutes } from '../servers.js';
import { createServer, startAddedServer } from '../../services/serverCreate.js';
import { permissionGuard } from '../../lib/scope.js';

// Mock global fetch for image proxy tests
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Helper to create DB chain mocks
// For queries that end with .where() (no limit)
function mockDbSelectWhere(result: unknown[]) {
  const chain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockResolvedValue(result),
  };
  vi.mocked(db.select).mockReturnValue(chain as never);
  return chain;
}

// For queries that end with .limit()
function mockDbSelectLimit(result: unknown[]) {
  const chain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(result),
  };
  vi.mocked(db.select).mockReturnValue(chain as never);
  return chain;
}

function mockDbInsert(result: unknown[]) {
  const chain = {
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(result),
  };
  vi.mocked(db.insert).mockReturnValue(chain as never);
  return chain;
}

function mockDbDelete() {
  const chain = {
    where: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(db.delete).mockReturnValue(chain as never);
  return chain;
}

function mockDbUpdate() {
  const chain = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(db.update).mockReturnValue(chain as never);
  return chain;
}

function mockDbUpdateReturning(result: unknown[]) {
  const chain = {
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(result),
  };
  vi.mocked(db.update).mockReturnValue(chain as never);
  return chain;
}

async function buildTestApp(authUser: AuthUser, redis?: Redis): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  if (redis) app.decorate('redis', redis);

  // Mock authenticate
  app.decorate('authenticate', async (request: unknown) => {
    (request as { user: AuthUser }).user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));

  // Mock jwtVerify for image routes
  app.decorateRequest('jwtVerify', async function (this: { user: AuthUser }) {
    this.user = authUser;
  });

  await app.register(serverRoutes, { prefix: '/servers' });
  return app;
}

const ownerUser: AuthUser = {
  userId: randomUUID(),
  username: 'admin',
  role: 'owner',
  serverIds: [],
};

const viewerUser: AuthUser = {
  userId: randomUUID(),
  username: 'viewer',
  role: 'admin',
  serverIds: [randomUUID()],
};

const mockServer = {
  id: randomUUID(),
  name: 'Test Plex Server',
  type: 'plex' as const,
  url: 'http://localhost:32400',
  token: 'encrypted_test-token',
  historicalAt: null as Date | null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const LOCKOUT = 'That would leave the owner with no way to sign in.';

function refuseLockout() {
  vi.mocked(assertOwnerKeepsALoginAfter).mockRejectedValueOnce(
    new APIError('BAD_REQUEST', { message: LOCKOUT })
  );
}

describe('Server Routes', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    vi.mocked(db.execute).mockResolvedValue({ rows: [] } as never);
    vi.mocked(db.transaction).mockImplementation(async (fn: unknown) =>
      (fn as (tx: typeof db) => Promise<unknown>)(db)
    );
  });

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  describe('GET /servers', () => {
    it('returns all servers for owner', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectWhere([
        {
          id: mockServer.id,
          name: mockServer.name,
          type: mockServer.type,
          url: mockServer.url,
          displayOrder: 0,
          color: '#4B8BFF',
          historicalAt: null,
          createdAt: mockServer.createdAt,
          updatedAt: mockServer.updatedAt,
        },
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/servers',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe('Test Plex Server');
      expect(body.data[0].historicalAt).toBeNull();
      // Should not include token
      expect(body.data[0].token).toBeUndefined();
    });

    it('carries the installed and latest versions when they are known', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectWhere([
        {
          id: mockServer.id,
          name: mockServer.name,
          type: mockServer.type,
          url: mockServer.url,
          displayOrder: 0,
          color: '#4B8BFF',
          version: '10.11.11',
          latestVersion: '10.11.12',
          createdAt: mockServer.createdAt,
          updatedAt: mockServer.updatedAt,
        },
      ]);

      const response = await app.inject({ method: 'GET', url: '/servers' });

      expect(response.statusCode).toBe(200);
      const selected = vi.mocked(db.select).mock.calls[0]?.[0];
      expect(selected).toHaveProperty('version');
      expect(selected).toHaveProperty('latestVersion');
      const body = response.json();
      expect(body.data[0].version).toBe('10.11.11');
      expect(body.data[0].latestVersion).toBe('10.11.12');
    });

    it('says since when a server runs its version, once a change to that version was recorded', async () => {
      app = await buildTestApp(ownerUser);
      const row = { type: 'plex', color: '#4B8BFF', version: '1.43.6' };
      mockDbSelectWhere([
        { ...row, id: 'changed' },
        { ...row, id: 'never-changed' },
        { ...row, id: 'newer-than-recorded' },
      ]);
      const since = new Date('2026-12-28T04:00:00Z');
      vi.mocked(readVersionChanges).mockResolvedValueOnce(
        new Map([
          ['changed', { version: '1.43.6', since }],
          ['newer-than-recorded', { version: '1.43.5', since }],
        ])
      );

      const response = await app.inject({ method: 'GET', url: '/servers' });

      expect(
        response.json().data.map((s: { versionSince?: string }) => s.versionSince ?? null)
      ).toEqual([since.toISOString(), null, null]);
    });

    it('returns only authorized servers for guest', async () => {
      const guestServerId = randomUUID();
      const guestWithServer: AuthUser = {
        ...viewerUser,
        serverIds: [guestServerId],
      };
      app = await buildTestApp(guestWithServer);

      mockDbSelectWhere([
        {
          id: guestServerId,
          name: 'Guest Server',
          type: 'jellyfin',
          url: 'http://localhost:8096',
          displayOrder: 0,
          color: '#9B59B6',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/servers',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(guestServerId);
    });

    it('returns empty array when guest has no server access', async () => {
      const guestNoAccess: AuthUser = {
        ...viewerUser,
        serverIds: [],
      };
      app = await buildTestApp(guestNoAccess);

      mockDbSelectWhere([]);

      const response = await app.inject({
        method: 'GET',
        url: '/servers',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toHaveLength(0);
    });
  });

  describe('POST /servers', () => {
    beforeEach(() => {
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 5,
        usersUpdated: 0,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 3,
        usersRead: true,
        listedUserIds: [],
        errors: [],
      });
    });

    it('creates a new Plex server for owner', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(PlexClient.getAccountInfo).mockResolvedValue({
        id: 'plex-account-123',
        username: 'admin',
        isAdmin: true,
      });

      const newServer = {
        id: randomUUID(),
        name: 'New Plex',
        type: 'plex',
        url: 'http://plex.local:32400',
        color: '#4B8BFF',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 3) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });

      mockDbInsert([newServer]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New Plex',
          type: 'plex',
          url: 'http://plex.local:32400',
          token: 'my-plex-token',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(verifyServerAdmin).toHaveBeenCalledWith(
        'plex',
        'my-plex-token',
        'http://plex.local:32400'
      );
      const body = response.json();
      expect(body.name).toBe('New Plex');
      expect(body.type).toBe('plex');
      expect(rearmImportedHistoryLink).toHaveBeenCalledWith({ keepProviderPass: false });
      expect(refreshServerVersion).toHaveBeenCalledWith(body.id);
    });

    it('rebuilds the sync schedules for the new server without queuing a boot sync', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(PlexClient.getAccountInfo).mockResolvedValue({
        id: 'plex-account-123',
        username: 'admin',
        isAdmin: true,
      });

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 3) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      mockDbInsert([{ ...mockServer, id: randomUUID(), name: 'Scheduled Plex' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Scheduled Plex',
          type: 'plex',
          url: 'http://plex.local:32400',
          token: 'my-plex-token',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(rebuildAutoSyncSchedules).toHaveBeenCalledTimes(1);
      expect(scheduleAutoSync).not.toHaveBeenCalled();
    });

    it('creates a new Jellyfin server for owner', async () => {
      app = await buildTestApp(ownerUser);

      const newServer = {
        id: randomUUID(),
        name: 'New Jellyfin',
        type: 'jellyfin',
        url: 'http://jellyfin.local:8096',
        color: '#9B59B6',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 2) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });

      mockDbInsert([newServer]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New Jellyfin',
          type: 'jellyfin',
          url: 'http://jellyfin.local:8096',
          token: 'my-jellyfin-token',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(verifyServerAdmin).toHaveBeenCalledWith(
        'jellyfin',
        'my-jellyfin-token',
        'http://jellyfin.local:8096'
      );
    });

    it('stores whether a tofa API key can stop streams, and the watched rule, when adding it', async () => {
      app = await buildTestApp(ownerUser);
      mockFetch.mockImplementation(async (url: string) =>
        Response.json(
          url.endsWith('/auth/api-keys')
            ? [
                {
                  key_prefix: 'tofa_3b9e1c',
                  revoked_at: null,
                  read_only: true,
                  can_stop_streams: false,
                },
              ]
            : { version: '0.13.2', watched_rule: { percent: 90 } }
        )
      );

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 2) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      const insert = mockDbInsert([{ ...mockServer, id: randomUUID(), type: 'tofa' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New tofa',
          type: 'tofa',
          url: 'http://tofa.local:33333',
          token: 'tofa_3b9e1c7a5d2f8e4b',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({ canStopStreams: false, watchedRulePercent: 90 })
      );
    });

    it('stores the identity a tofa server added by its key reports', async () => {
      app = await buildTestApp(ownerUser);
      mockFetch.mockImplementation(async (url: string) =>
        Response.json(
          url.endsWith('/auth/api-keys')
            ? [{ key_prefix: 'tofa_3b9e1c', revoked_at: null }]
            : { version: '0.13.2' }
        )
      );
      mockServerIdentity.mockResolvedValueOnce('tofa-server-1');
      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 3) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      const insert = mockDbInsert([{ ...mockServer, id: randomUUID(), type: 'tofa' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New tofa',
          type: 'tofa',
          url: 'http://tofa.local:33333',
          token: 'tofa_3b9e1c7a5d2f8e4b',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({ machineIdentifier: 'tofa-server-1' })
      );
    });

    it('refuses a tofa server already connected at another address', async () => {
      app = await buildTestApp(ownerUser);
      mockFetch.mockImplementation(async (url: string) =>
        Response.json(
          url.endsWith('/auth/api-keys')
            ? [{ key_prefix: 'tofa_3b9e1c', revoked_at: null }]
            : { version: '0.13.2' }
        )
      );
      mockServerIdentity.mockResolvedValueOnce('tofa-server-1');
      const byUrl = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: mockServer.id }]);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        limit: byUrl,
      } as never);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New tofa',
          type: 'tofa',
          url: 'http://192.168.1.20:33333',
          token: 'tofa_3b9e1c7a5d2f8e4b',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('This server is already connected');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('adds a Silo server by a pasted key and stores the identity it reports', async () => {
      app = await buildTestApp(ownerUser);
      mockServerIdentity.mockResolvedValueOnce('6a0f3e1c-9b7d-4c52-8e14-2d5f7a9b0c31');
      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 3) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      const insert = mockDbInsert([{ ...mockServer, id: randomUUID(), type: 'silo' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: { name: 'Silo', type: 'silo', url: 'http://silo.local:8090', token: 'silo-key' },
      });

      expect(response.statusCode).toBe(201);
      expect(verifyServerAdmin).toHaveBeenCalledWith('silo', 'silo-key', 'http://silo.local:8090');
      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'silo',
          machineIdentifier: '6a0f3e1c-9b7d-4c52-8e14-2d5f7a9b0c31',
        })
      );
    });

    it('refuses a Silo key without the scopes Tracearr needs', async () => {
      app = await buildTestApp(ownerUser);
      const message =
        'This Silo API key lacks a scope Tracearr needs. Create a key with admin:monitor:read, admin:sessions:control and libraries:read. An unscoped admin key does not work; Tracearr needs a key with exactly those three scopes.';
      vi.mocked(verifyServerAdmin).mockResolvedValueOnce({
        success: false,
        code: 'MISSING_SCOPES',
        message,
      });
      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: { name: 'Silo', type: 'silo', url: 'http://silo.local:8090', token: 'silo-key' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().message).toBe(message);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a Silo server already connected at another address', async () => {
      app = await buildTestApp(ownerUser);
      mockServerIdentity.mockResolvedValueOnce('6a0f3e1c-9b7d-4c52-8e14-2d5f7a9b0c31');
      const byUrl = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: mockServer.id }]);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        limit: byUrl,
      } as never);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Silo',
          type: 'silo',
          url: 'http://192.168.1.20:8090',
          token: 'silo-key',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('This server is already connected');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('creates the built-in request service in the transaction that adds a tofa server', async () => {
      app = await buildTestApp(ownerUser);
      mockFetch.mockImplementation(async (url: string) =>
        Response.json(
          url.endsWith('/auth/api-keys')
            ? [{ key_prefix: 'tofa_3b9e1c', revoked_at: null }]
            : { version: '0.13.2' }
        )
      );
      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 2) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      mockDbInsert([{ ...mockServer, id: randomUUID(), type: 'tofa' }]);
      const serviceId = randomUUID();
      const tx = {
        insert: db.insert,
        execute: vi.fn(async (_query: SQL) => ({ rows: [{ id: serviceId }] })),
      };
      vi.mocked(db.transaction).mockImplementation(async (fn: unknown) =>
        (fn as (executor: typeof tx) => Promise<unknown>)(tx)
      );

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New tofa',
          type: 'tofa',
          url: 'http://tofa.local:33333',
          token: 'tofa_3b9e1c7a5d2f8e4b',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(tx.execute).toHaveBeenCalledTimes(1);
      const insert = tx.execute.mock.calls[0]?.[0];
      if (!insert) throw new Error('no statement ran on the transaction');
      expect(renderSql(insert).sql).toContain('INSERT INTO request_services');
      await vi.waitFor(() => expect(enqueueRequestSync).toHaveBeenCalledWith(serviceId, 'full'));
      expect(scheduleRequestSync).toHaveBeenCalled();
      const { id } = response.json<{ id: string }>();
      expect(holdServerHistoryImport).toHaveBeenCalledExactlyOnceWith(id, 'tofa');
      expect(enqueueLibrarySync).toHaveBeenCalledExactlyOnceWith(id, 'event', { firstSync: true });
      expect(dropHeldImport).not.toHaveBeenCalled();
    });

    it('creates a new Emby server for owner', async () => {
      app = await buildTestApp(ownerUser);

      const newServer = {
        id: randomUUID(),
        name: 'New Emby',
        type: 'emby',
        url: 'http://emby.local:8096',
        color: '#2ECC71',
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 2) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });

      mockDbInsert([newServer]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'New Emby',
          type: 'emby',
          url: 'http://emby.local:8096',
          token: 'my-emby-token',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(verifyServerAdmin).toHaveBeenCalledWith(
        'emby',
        'my-emby-token',
        'http://emby.local:8096'
      );
    });

    it('stores the public address with https prepended on a Jellyfin server and refuses one on Plex', async () => {
      app = await buildTestApp(ownerUser);

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 2) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      const insert = mockDbInsert([
        {
          id: randomUUID(),
          name: 'Attic',
          type: 'jellyfin',
          url: 'http://192.168.1.20:8096',
          publicUrl: 'https://jellyfin.example.com',
          color: '#9B59B6',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);

      const created = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Attic',
          type: 'jellyfin',
          url: 'http://192.168.1.20:8096',
          token: 'key-1',
          publicUrl: 'jellyfin.example.com',
        },
      });
      expect(created.statusCode).toBe(201);
      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({ publicUrl: 'https://jellyfin.example.com' })
      );
      expect(created.json().publicUrl).toBe('https://jellyfin.example.com');

      const plex = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Basement',
          type: 'plex',
          url: 'http://192.168.1.10:32400',
          token: 'plex-token',
          publicUrl: 'https://plex.example.com',
        },
      });
      expect(plex.statusCode).toBe(400);
      expect(plex.json().message).toBe('Plex servers take no public address');
    });

    it('rejects guest creating server', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Guest Server',
          type: 'plex',
          url: 'http://guest.local:32400',
          token: 'guest-token',
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().message).toContain('Only server owners');
    });

    it('rejects duplicate server URL', async () => {
      app = await buildTestApp(ownerUser);

      // Existing server with same URL
      mockDbSelectLimit([mockServer]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Duplicate',
          type: 'plex',
          url: mockServer.url,
          token: 'test-token',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toContain('already exists');
    });

    it('rejects non-admin token', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);
      vi.mocked(verifyServerAdmin).mockResolvedValue({
        success: false,
        code: 'NOT_ADMIN',
        message: 'You must be an admin on this Plex server',
      });

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Non-Admin',
          type: 'plex',
          url: 'http://nonadmin.local:32400',
          token: 'non-admin-token',
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().message).toContain('admin');
    });

    it('returns 400 when Jellyfin rejects the API key', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);
      vi.mocked(verifyServerAdmin).mockResolvedValue({
        success: false,
        code: 'INVALID_KEY',
        message: 'Jellyfin rejected this API key (it may be invalid or expired).',
      });

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Bad Key',
          type: 'jellyfin',
          url: 'http://jellyfin.local:8096',
          token: 'bad-key',
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('rejected');
    });

    it('returns 503 when the Emby server cannot be reached', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);
      vi.mocked(verifyServerAdmin).mockResolvedValue({
        success: false,
        code: 'CONNECTION_FAILED',
        message: 'Cannot reach Emby server at http://emby.local:8096. ECONNREFUSED',
      });

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Down Emby',
          type: 'emby',
          url: 'http://emby.local:8096',
          token: 'some-token',
        },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json().message).toContain('Cannot reach');
    });

    it('returns 400 when Emby rejects the API key', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);
      vi.mocked(verifyServerAdmin).mockResolvedValue({
        success: false,
        code: 'INVALID_KEY',
        message: 'Emby rejected this API key (it may be invalid or expired).',
      });

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Bad Key',
          type: 'emby',
          url: 'http://emby.local:8096',
          token: 'bad-key',
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('rejected');
    });

    it('handles connection error to media server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);
      vi.mocked(verifyServerAdmin).mockRejectedValue(new Error('Connection refused'));

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Unreachable',
          type: 'plex',
          url: 'http://unreachable.local:32400',
          token: 'test-token',
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('Failed to connect');
    });

    it('rejects invalid request body', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: '', // Invalid: empty name
          type: 'invalid-type',
          url: 'not-a-url',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('PATCH /servers/:id', () => {
    // Off already is the resend after a revoke that failed; it must still revoke.
    it.each([true, false])(
      'persists member login off and revokes everyone on the server except allowed people (was on: %s)',
      async (wasOn) => {
        app = await buildTestApp(ownerUser);
        const server = { ...mockServer, allowMemberLogin: wasOn };
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([server]),
        } as never);
        const holders = vi.fn().mockResolvedValue([
          { userId: 'u1', role: 'member', loginAccess: 'default' },
          { userId: 'u2', role: 'admin', loginAccess: 'block' },
          { userId: 'u3', role: 'member', loginAccess: 'allow' },
        ]);
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnThis(),
          innerJoin: vi.fn().mockReturnThis(),
          where: holders,
        } as never);
        const update = mockDbUpdateReturning([{ ...server, allowMemberLogin: false }]);

        const response = await app.inject({
          method: 'PATCH',
          url: `/servers/${server.id}`,
          payload: { allowMemberLogin: false },
        });

        expect(response.statusCode).toBe(200);
        expect(update.set).toHaveBeenCalledWith({
          allowMemberLogin: false,
          updatedAt: expect.any(Date),
        });
        expect(response.json().allowMemberLogin).toBe(false);
        expect(revokeUnlessStillIn).toHaveBeenCalledExactlyOnceWith(['u1', 'u2']);
        // Holders whose account there is removed or disabled have nothing to lose
        const condition = renderSql(holders.mock.calls[0]?.[0] as SQL).sql;
        expect(condition).toContain('removed_at is null');
        expect(condition).toContain('is_disabled =');
      }
    );

    it('updates server name only for owner', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([mockServer]);
      const updatedServer = {
        ...mockServer,
        name: 'Renamed Server',
        updatedAt: new Date(),
      };
      mockDbUpdateReturning([updatedServer]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { name: 'Renamed Server' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.name).toBe('Renamed Server');
      expect(body.id).toBe(mockServer.id);
      expect(db.update).toHaveBeenCalled();
    });

    it('renames and readdresses a tofa server built-in request service in the same transaction', async () => {
      app = await buildTestApp(ownerUser);
      const tofaServer = { ...mockServer, type: 'tofa' as const, url: 'http://tofa.local:33333' };
      mockDbSelectLimit([tofaServer]);
      const update = mockDbUpdateReturning([{ ...tofaServer, name: 'Den' }]);
      const tx = {
        update: db.update,
        execute: vi.fn(async (_query: SQL) => ({ rows: [] })),
      };
      vi.mocked(db.transaction).mockImplementation(async (fn: unknown) =>
        (fn as (executor: typeof tx) => Promise<unknown>)(tx)
      );

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${tofaServer.id}`,
        payload: { name: 'Den' },
      });

      expect(response.statusCode).toBe(200);
      expect(update.set).toHaveBeenCalledWith({ name: 'Den', updatedAt: expect.any(Date) });
      const follow = tx.execute.mock.calls[0]?.[0];
      if (!follow) throw new Error('no statement ran on the transaction');
      expect(renderSql(follow).sql).toContain(
        'UPDATE request_services SET name = servers.name, url = servers.url'
      );
    });

    it('opens member sign-in through a tofa server, whose members sign in with tofa', async () => {
      app = await buildTestApp(ownerUser);
      const server = { ...mockServer, type: 'tofa' as const, allowMemberLogin: false };
      mockDbSelectLimit([server]);
      const update = mockDbUpdateReturning([{ ...server, allowMemberLogin: true }]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${server.id}`,
        payload: { allowMemberLogin: true },
      });

      expect(response.statusCode).toBe(200);
      expect(update.set).toHaveBeenCalledWith({
        allowMemberLogin: true,
        updatedAt: expect.any(Date),
      });
    });

    it('saves a public address on a Jellyfin server, clears it on an empty string, and refuses it on Plex', async () => {
      app = await buildTestApp(ownerUser);
      const jellyfin = {
        ...mockServer,
        type: 'jellyfin' as const,
        url: 'http://192.168.1.20:8096',
        publicUrl: null as string | null,
        color: '#9B59B6',
      };

      mockDbSelectLimit([jellyfin]);
      let update = mockDbUpdateReturning([
        { ...jellyfin, publicUrl: 'https://jellyfin.example.com' },
      ]);
      const saved = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { publicUrl: 'jellyfin.example.com' },
      });
      expect(saved.statusCode).toBe(200);
      expect(update.set).toHaveBeenCalledWith({
        publicUrl: 'https://jellyfin.example.com',
        updatedAt: expect.any(Date),
      });
      expect(saved.json().publicUrl).toBe('https://jellyfin.example.com');

      mockDbSelectLimit([{ ...jellyfin, publicUrl: 'https://jellyfin.example.com' }]);
      update = mockDbUpdateReturning([jellyfin]);
      const cleared = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { publicUrl: '' },
      });
      expect(cleared.statusCode).toBe(200);
      expect(update.set).toHaveBeenCalledWith({ publicUrl: null, updatedAt: expect.any(Date) });

      mockDbSelectLimit([mockServer]);
      const plex = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { publicUrl: 'https://plex.example.com' },
      });
      expect(plex.statusCode).toBe(400);
      expect(plex.json().message).toBe('Plex servers take no public address');
    });

    it('checks a new Jellyfin API key against the saved URL and server before storing it', async () => {
      app = await buildTestApp(ownerUser);
      const jellyfin = {
        ...mockServer,
        type: 'jellyfin' as const,
        url: 'http://192.168.1.20:8096',
        token: 'old-key',
        machineIdentifier: 'jf-1',
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(readServerIdentity).mockResolvedValue('jf-1');
      mockDbSelectLimit([jellyfin]);
      const update = mockDbUpdateReturning([jellyfin]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { apiKey: ' new-key ' },
      });

      expect(response.statusCode).toBe(200);
      expect(verifyServerAdmin).toHaveBeenCalledWith(
        'jellyfin',
        'new-key',
        'http://192.168.1.20:8096'
      );
      expect(readServerIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'http://192.168.1.20:8096', token: 'new-key' })
      );
      expect(update.set).toHaveBeenCalledWith({
        token: 'new-key',
        apiKeyId: null,
        updatedAt: expect.any(Date),
      });
      expect(sseManager.refresh).toHaveBeenCalled();
      expect(forgetServerLiveStats).toHaveBeenCalledExactlyOnceWith(undefined, jellyfin.id);
    });

    it('forgets the id of a key Tracearr made when a key is pasted over it', async () => {
      app = await buildTestApp(ownerUser);
      const silo = {
        ...mockServer,
        type: 'silo' as const,
        url: 'http://silo.local:8090',
        token: 'made-key',
        apiKeyId: 'key-1',
        machineIdentifier: 'silo-1',
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(readServerIdentity).mockResolvedValue('silo-1');
      mockDbSelectLimit([silo]);
      const update = mockDbUpdateReturning([silo]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${silo.id}`,
        payload: { apiKey: 'pasted-key' },
      });

      expect(response.statusCode).toBe(200);
      expect(update.set).toHaveBeenCalledWith(
        expect.objectContaining({ token: 'pasted-key', apiKeyId: null })
      );
    });

    it('verifies a new URL and key as a pair and records the identity it confirmed', async () => {
      app = await buildTestApp(ownerUser);
      const jellyfin = {
        ...mockServer,
        type: 'jellyfin' as const,
        url: 'http://192.168.1.20:8096',
        token: 'old-key',
        machineIdentifier: null,
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(readServerIdentity).mockResolvedValueOnce('jf-1').mockResolvedValueOnce('jf-1');
      mockDbSelectLimit([jellyfin]);
      const update = mockDbUpdateReturning([jellyfin]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { url: 'http://new-host:8096', apiKey: 'new-key' },
      });

      expect(response.statusCode).toBe(200);
      expect(verifyServerAdmin).toHaveBeenCalledWith('jellyfin', 'new-key', 'http://new-host:8096');
      expect(readServerIdentity).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ url: 'http://192.168.1.20:8096', token: 'old-key' })
      );
      expect(readServerIdentity).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ url: 'http://new-host:8096', token: 'new-key' })
      );
      expect(update.set).toHaveBeenCalledWith({
        url: 'http://new-host:8096',
        token: 'new-key',
        apiKeyId: null,
        machineIdentifier: 'jf-1',
        updatedAt: expect.any(Date),
      });
    });

    it('refuses a URL or key that reaches a different server, or a server it cannot identify', async () => {
      app = await buildTestApp(ownerUser);
      const emby = {
        ...mockServer,
        type: 'emby' as const,
        url: 'http://192.168.1.30:8096',
        token: 'old-key',
        machineIdentifier: 'emby-1',
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });

      mockDbSelectLimit([emby]);
      vi.mocked(readServerIdentity).mockResolvedValueOnce('emby-2');
      const elsewhere = await app.inject({
        method: 'PATCH',
        url: `/servers/${emby.id}`,
        payload: { url: 'http://192.168.1.31:8096', apiKey: 'other-key' },
      });
      expect(elsewhere.statusCode).toBe(400);
      expect(elsewhere.json().message).toContain('different server');

      mockDbSelectLimit([{ ...emby, machineIdentifier: null }]);
      vi.mocked(readServerIdentity)
        .mockRejectedValueOnce(new Error('401'))
        .mockResolvedValueOnce('emby-2');
      vi.mocked(sharesKnownUsers).mockResolvedValueOnce(false);
      const unknown = await app.inject({
        method: 'PATCH',
        url: `/servers/${emby.id}`,
        payload: { apiKey: 'new-key' },
      });
      expect(unknown.statusCode).toBe(400);
      expect(unknown.json().message).toContain('no record of which server');

      expect(db.update).not.toHaveBeenCalled();
    });

    it('accepts a new key when the saved one is rejected but the server lists users Tracearr knows', async () => {
      app = await buildTestApp(ownerUser);
      const jellyfin = {
        ...mockServer,
        type: 'jellyfin' as const,
        url: 'http://192.168.1.20:8096',
        token: 'revoked-key',
        machineIdentifier: null,
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(readServerIdentity)
        .mockRejectedValueOnce(new Error('401'))
        .mockResolvedValueOnce('jf-1');
      vi.mocked(sharesKnownUsers).mockResolvedValueOnce(true);
      mockDbSelectLimit([jellyfin]);
      const update = mockDbUpdateReturning([jellyfin]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { apiKey: 'new-key' },
      });

      expect(response.statusCode).toBe(200);
      expect(sharesKnownUsers).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'http://192.168.1.20:8096', token: 'new-key' })
      );
      expect(update.set).toHaveBeenCalledWith({
        token: 'new-key',
        apiKeyId: null,
        machineIdentifier: 'jf-1',
        updatedAt: expect.any(Date),
      });
    });

    it('treats the saved key sent again as no change', async () => {
      app = await buildTestApp(ownerUser);
      const jellyfin = { ...mockServer, type: 'jellyfin' as const, token: 'same-key' };
      mockDbSelectLimit([jellyfin]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${jellyfin.id}`,
        payload: { apiKey: 'same-key' },
      });

      expect(response.statusCode).toBe(200);
      expect(verifyServerAdmin).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('answers a change that changes nothing with whether the key may stop streams', async () => {
      app = await buildTestApp(ownerUser);
      const tofaServer = { ...mockServer, type: 'tofa' as const, canStopStreams: false };
      mockDbSelectLimit([tofaServer]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${tofaServer.id}`,
        payload: { name: tofaServer.name },
      });

      expect(response.statusCode).toBe(200);
      expect(db.update).not.toHaveBeenCalled();
      expect(response.json()).toMatchObject({ canStopStreams: false });
    });

    it('keeps the old Emby key when the new one is refused, and refuses a key on Plex', async () => {
      app = await buildTestApp(ownerUser);
      const emby = {
        ...mockServer,
        type: 'emby' as const,
        url: 'http://192.168.1.30:8096',
        token: 'old-key',
      };
      vi.mocked(verifyServerAdmin).mockResolvedValue({
        success: false,
        code: 'INVALID_KEY',
        message: 'Invalid API key',
      });
      mockDbSelectLimit([emby]);
      vi.mocked(db.update).mockClear();

      const refused = await app.inject({
        method: 'PATCH',
        url: `/servers/${emby.id}`,
        payload: { apiKey: 'bad-key' },
      });
      expect(refused.statusCode).toBe(400);
      expect(db.update).not.toHaveBeenCalled();

      mockDbSelectLimit([mockServer]);
      vi.mocked(verifyServerAdmin).mockClear();
      const plex = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { apiKey: 'any-key' },
      });
      expect(plex.statusCode).toBe(400);
      expect(plex.json().message).toBe(
        'Plex servers sign in through plex.tv and have no API key to change'
      );
      expect(verifyServerAdmin).not.toHaveBeenCalled();
      expect(readServerIdentity).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects when neither name nor url provided', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: {},
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toMatch(/name or url|At least one/);
    });

    it('rejects non-owner with 403', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { name: 'New Name' },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().message).toContain('Only server owners');
    });

    it('returns 404 when server not found', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { name: 'New Name' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().message).toBe('Server not found');
    });

    it('refuses a URL or key change on a historical server but still renames it', async () => {
      app = await buildTestApp(ownerUser);
      const historical = {
        ...mockServer,
        type: 'jellyfin' as const,
        historicalAt: new Date('2026-09-01T00:00:00Z'),
      };

      mockDbSelectLimit([historical]);
      let response = await app.inject({
        method: 'PATCH',
        url: `/servers/${historical.id}`,
        payload: { url: 'http://moved.local:8096' },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('Resume this server to change its address or key');
      expect(verifyServerAdmin).not.toHaveBeenCalled();

      mockDbSelectLimit([historical]);
      response = await app.inject({
        method: 'PATCH',
        url: `/servers/${historical.id}`,
        payload: { apiKey: 'new-key' },
      });
      expect(response.statusCode).toBe(409);

      mockDbSelectLimit([historical]);
      mockDbUpdateReturning([{ ...historical, name: 'Old Attic' }]);
      response = await app.inject({
        method: 'PATCH',
        url: `/servers/${historical.id}`,
        payload: { name: 'Old Attic' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().name).toBe('Old Attic');
    });
  });

  describe('DELETE /servers/:id', () => {
    it('deletes server for owner', async () => {
      const redis = { name: 'route redis' } as unknown as Redis;
      app = await buildTestApp(ownerUser, redis);

      mockDbSelectLimit([mockServer]);
      mockDbDelete();

      const response = await app.inject({
        method: 'DELETE',
        url: `/servers/${mockServer.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
      expect(dropHeldImport).toHaveBeenCalledExactlyOnceWith(mockServer.id);
      expect(clearHistoryCursor).toHaveBeenCalledExactlyOnceWith(redis, mockServer.id);
      expect(forgetServerLiveStats).toHaveBeenCalledExactlyOnceWith(redis, mockServer.id);
    });

    it("refuses to delete the server holding the owner's last way to sign in", async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([mockServer]);
      const remove = mockDbDelete();
      refuseLockout();

      const response = await app.inject({
        method: 'DELETE',
        url: `/servers/${mockServer.id}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe(LOCKOUT);
      expect(assertOwnerKeepsALoginAfter).toHaveBeenCalledWith({
        kind: 'deleteServer',
        serverId: mockServer.id,
      });
      expect(remove.where).not.toHaveBeenCalled();
    });

    it('rejects guest deleting server', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'DELETE',
        url: `/servers/${mockServer.id}`,
      });

      expect(response.statusCode).toBe(403);
    });

    it('returns 404 for non-existent server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'DELETE',
        url: `/servers/${randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });

    it('returns 400 for invalid UUID', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'DELETE',
        url: '/servers/not-a-uuid',
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('servers:changed', () => {
    it('announces a created server', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(verifyServerAdmin).mockResolvedValue({ success: true });
      vi.mocked(PlexClient.getAccountInfo).mockResolvedValue({
        id: 'plex-account-123',
        username: 'admin',
        isAdmin: true,
      });
      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 0,
        usersUpdated: 0,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 0,
        usersRead: true,
        listedUserIds: [],
        errors: [],
      });

      let selectCall = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCall++;
        const chain = {
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue([]),
        };
        if (selectCall === 3) {
          chain.from = vi.fn().mockResolvedValue([]);
        }
        return chain as never;
      });
      mockDbInsert([{ ...mockServer, id: randomUUID() }]);

      const response = await app.inject({
        method: 'POST',
        url: '/servers',
        payload: {
          name: 'Announced Plex',
          type: 'plex',
          url: 'http://plex.local:32400',
          token: 'my-plex-token',
        },
      });

      expect(response.statusCode).toBe(201);
      expect(mockPublish).toHaveBeenCalledWith(WS_EVENTS.SERVERS_CHANGED, {});
    });

    it('announces an updated server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([mockServer]);
      mockDbUpdateReturning([{ ...mockServer, name: 'Renamed Server' }]);

      const response = await app.inject({
        method: 'PATCH',
        url: `/servers/${mockServer.id}`,
        payload: { name: 'Renamed Server' },
      });

      expect(response.statusCode).toBe(200);
      expect(mockPublish).toHaveBeenCalledWith(WS_EVENTS.SERVERS_CHANGED, {});
    });

    it('announces a reordered server list', async () => {
      app = await buildTestApp(ownerUser);

      const ids = [randomUUID(), randomUUID()];
      // The reorder lookup awaits .where() directly, with no orderBy or limit.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
      } as never);
      vi.mocked(db.transaction).mockImplementation(async (fn: unknown) =>
        (fn as (tx: unknown) => Promise<void>)({
          update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
        })
      );

      const response = await app.inject({
        method: 'PATCH',
        url: '/servers/reorder',
        payload: {
          servers: ids.map((id, index) => ({ id, displayOrder: index })),
        },
      });

      expect(response.statusCode).toBe(200);
      expect(mockPublish).toHaveBeenCalledWith(WS_EVENTS.SERVERS_CHANGED, {});
    });

    it('announces a deleted server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([mockServer]);
      mockDbDelete();

      const response = await app.inject({
        method: 'DELETE',
        url: `/servers/${mockServer.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(mockPublish).toHaveBeenCalledWith(WS_EVENTS.SERVERS_CHANGED, {});
    });
  });

  describe('POST /servers/:id/sync', () => {
    beforeEach(() => {
      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 3,
        usersUpdated: 2,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 5,
        usersRead: true,
        listedUserIds: [],
        errors: [],
      });
    });

    it('syncs server for owner', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([mockServer]);
      mockDbUpdate();

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/sync`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.success).toBe(true);
      expect(body.usersAdded).toBe(3);
      expect(body.usersUpdated).toBe(2);
      expect(body.librariesSynced).toBe(5);
      expect(body.errors).toEqual([]);
      expect(syncServer).toHaveBeenCalledWith(mockServer.id, {
        syncUsers: true,
        syncLibraries: true,
      });
    });

    it('stores the version the server reports now', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(installedVersionOf).mockResolvedValueOnce('10.11.12');
      mockDbSelectLimit([mockServer]);
      const update = mockDbUpdate();

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/sync`,
      });

      expect(response.statusCode).toBe(200);
      expect(installedVersionOf).toHaveBeenCalledWith(mockServer);
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ version: '10.11.12' }));
      expect(recordServerVersion).toHaveBeenCalledWith(mockServer.id, '10.11.12', expect.any(Date));
    });

    it('returns errors when sync has issues', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 1,
        usersUpdated: 0,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 0,
        usersRead: true,
        listedUserIds: [],
        errors: ['Failed to fetch library 1', 'User sync timeout'],
      });

      mockDbSelectLimit([mockServer]);
      mockDbUpdate();

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/sync`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.success).toBe(false);
      expect(body.errors).toHaveLength(2);
    });

    it('rejects guest syncing server', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/sync`,
      });

      expect(response.statusCode).toBe(403);
    });

    it('returns 404 for non-existent server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${randomUUID()}/sync`,
      });

      expect(response.statusCode).toBe(404);
    });

    it('handles sync service error', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([mockServer]);
      vi.mocked(syncServer).mockRejectedValue(new Error('Sync failed'));

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/sync`,
      });

      expect(response.statusCode).toBe(500);
    });
  });

  describe('GET /servers/:id/statistics', () => {
    it('returns 403 for a server the caller cannot see', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${mockServer.id}/statistics`,
      });

      expect(response.statusCode).toBe(403);
    });

    it('returns 404 for non-existent server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${randomUUID()}/statistics`,
      });

      expect(response.statusCode).toBe(404);
    });

    it('returns 400 for non-Plex server', async () => {
      const jellyfinServer = {
        ...mockServer,
        type: 'jellyfin' as const,
      };

      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServer]);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${jellyfinServer.id}/statistics`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toContain('only available for Plex');
    });

    it('returns 400 for invalid server ID', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/servers/not-a-uuid/statistics',
      });

      expect(response.statusCode).toBe(400);
    });

    it('returns cached resource data for a Plex server', async () => {
      const dataPoint = {
        timespan: 6,
        at: 1786145464,
        hostCpuUtilization: 2.757,
        processCpuUtilization: 0.025,
        hostMemoryUtilization: 12.41,
        processMemoryUtilization: 0.371,
      };

      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([mockServer]);
      vi.mocked(getServerResourceStats).mockResolvedValue([dataPoint]);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${mockServer.id}/statistics`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.serverId).toBe(mockServer.id);
      expect(body.data).toEqual([dataPoint]);
      expect(getServerResourceStats).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ id: mockServer.id, url: mockServer.url, token: mockServer.token })
      );
    });
  });

  describe('GET /servers/live-stats', () => {
    const SEEN = randomUUID();
    const UNSEEN = randomUUID();
    const admin: AuthUser = { ...viewerUser, serverIds: [SEEN] };
    const reply = { fetchedAt: '2026-12-26T12:00:00.000Z', servers: {} };

    function mockServerRows(rows: unknown[]) {
      const where = vi.fn().mockResolvedValue(rows);
      vi.mocked(db.select).mockReturnValue({ from: () => ({ where }) } as never);
      return () => renderSql(where.mock.calls[0]?.[0] as SQL).params;
    }

    it('reads the requested servers the caller may see and drops the others', async () => {
      app = await buildTestApp(admin);
      const params = mockServerRows([{ ...mockServer, id: SEEN }]);
      vi.mocked(getServersLiveStats).mockResolvedValue(reply);

      const response = await app.inject({
        url: `/servers/live-stats?serverIds=${SEEN}&serverIds=${UNSEEN}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(reply);
      expect(params()).toEqual([SEEN]);
      expect(getServersLiveStats).toHaveBeenCalledWith(
        undefined,
        [expect.objectContaining({ id: SEEN })],
        true
      );
      expect(response.body).not.toContain(UNSEEN);
      expect(getServerLiveStats).not.toHaveBeenCalled();
    });

    it('reads every server the caller may see when none are named', async () => {
      app = await buildTestApp(admin);
      const params = mockServerRows([]);
      vi.mocked(getServersLiveStats).mockResolvedValue(reply);

      const response = await app.inject({ url: '/servers/live-stats' });

      expect(response.statusCode).toBe(200);
      expect(params()).toEqual([SEEN]);
    });

    it('answers a member like a route that does not exist', async () => {
      app = await buildTestApp({ ...admin, role: 'member' });

      const response = await app.inject({ url: '/servers/live-stats' });

      expect(response.statusCode).toBe(404);
      expect(getServersLiveStats).not.toHaveBeenCalled();
    });

    it('is never read as the id of one server', async () => {
      app = await buildTestApp(ownerUser);

      expect((await app.inject({ url: '/servers/live-stats?serverIds=nope' })).statusCode).toBe(
        400
      );
      expect((await app.inject({ url: '/servers/live-stats/live-stats' })).statusCode).toBe(400);
    });

    it('forgets every reading when the server shuts down', async () => {
      app = await buildTestApp(ownerUser);

      await app.close();

      expect(clearServersLiveStats).toHaveBeenCalledExactlyOnceWith();
    });
  });

  describe('GET /servers/:id/live-stats', () => {
    it('returns 404 for non-existent server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([]);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${randomUUID()}/live-stats`,
      });

      expect(response.statusCode).toBe(404);
    });

    it('serves non-Plex servers through the stats service (plugin buffer path)', async () => {
      const jellyfinServer = {
        ...mockServer,
        type: 'jellyfin' as const,
      };
      const point = {
        at: 100,
        timespan: 6,
        hostCpuUtilization: 1,
        processCpuUtilization: 2,
        hostMemoryUtilization: 3,
        processMemoryUtilization: 4,
      };

      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServer]);
      vi.mocked(getServerLiveStats).mockClear();
      vi.mocked(getServerLiveStats).mockResolvedValue({
        statistics: [point],
        bandwidth: [],
        bandwidthSamples: [],
        bandwidthAccounts: [],
        bandwidthDevices: [],
      });

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${jellyfinServer.id}/live-stats`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.serverId).toBe(jellyfinServer.id);
      expect(body.statistics).toEqual([point]);
      expect(body.bandwidth).toEqual([]);
      expect(getServerLiveStats).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ id: jellyfinServer.id, type: 'jellyfin' })
      );
    });

    it('returns 400 for invalid server ID', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/servers/not-a-uuid/live-stats',
      });

      expect(response.statusCode).toBe(400);
    });

    it('returns 403 for a server the caller cannot see', async () => {
      app = await buildTestApp(viewerUser);
      vi.mocked(getServerLiveStats).mockClear();

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${mockServer.id}/live-stats`,
      });

      expect(response.statusCode).toBe(403);
      expect(getServerLiveStats).not.toHaveBeenCalled();
    });

    it('strips per-account bandwidth detail for non-owner callers', async () => {
      app = await buildTestApp({ ...viewerUser, serverIds: [mockServer.id] });
      mockDbSelectLimit([mockServer]);
      vi.mocked(getServerLiveStats).mockResolvedValue({
        statistics: [],
        bandwidth: [{ at: 101, timespan: 1, lanBytes: 28, wanBytes: 729 }],
        bandwidthSamples: [{ at: 101, accountId: 1, deviceId: 1, lan: true, bytes: 28 }],
        bandwidthAccounts: [{ id: 1, name: 'Gallapagos', thumb: null }],
        bandwidthDevices: [{ id: 1, name: 'Chromecast', platform: 'Chromecast' }],
      });

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${mockServer.id}/live-stats`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.bandwidth).toEqual([{ at: 101, timespan: 1, lanBytes: 28, wanBytes: 729 }]);
      expect(body.bandwidthSamples).toEqual([]);
      expect(body.bandwidthAccounts).toEqual([]);
      expect(body.bandwidthDevices).toEqual([]);
    });

    it('returns combined statistics and bandwidth with attribution', async () => {
      const liveStats = {
        statistics: [
          {
            timespan: 6,
            at: 1786145464,
            hostCpuUtilization: 2.757,
            processCpuUtilization: 0.025,
            hostMemoryUtilization: 12.41,
            processMemoryUtilization: 0.371,
          },
        ],
        bandwidth: [{ at: 101, timespan: 1, lanBytes: 28, wanBytes: 729 }],
        bandwidthSamples: [
          { at: 101, accountId: 1, deviceId: 1, lan: true, bytes: 28 },
          { at: 101, accountId: 1, deviceId: 382, lan: false, bytes: 729 },
        ],
        bandwidthAccounts: [{ id: 1, name: 'Gallapagos', thumb: null }],
        bandwidthDevices: [{ id: 1, name: 'Chromecast', platform: 'Chromecast' }],
      };

      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([mockServer]);
      vi.mocked(getServerLiveStats).mockResolvedValue(liveStats);

      const response = await app.inject({
        method: 'GET',
        url: `/servers/${mockServer.id}/live-stats`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.serverId).toBe(mockServer.id);
      expect(body.statistics).toEqual(liveStats.statistics);
      expect(body.bandwidth).toEqual(liveStats.bandwidth);
      expect(body.bandwidthSamples).toEqual(liveStats.bandwidthSamples);
      expect(body.bandwidthAccounts).toEqual(liveStats.bandwidthAccounts);
      expect(body.bandwidthDevices).toEqual(liveStats.bandwidthDevices);
      expect(body.fetchedAt).toBeTruthy();
      expect(getServerLiveStats).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ id: mockServer.id, url: mockServer.url, token: mockServer.token })
      );
    });
  });

  describe('POST /servers/:id/historical', () => {
    const flagged = { ...mockServer, historicalAt: new Date('2026-10-01T12:00:00Z') };

    it('marks a server historical for the owner and returns it without its token', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([mockServer]);
      vi.mocked(markServerHistorical).mockResolvedValue(flagged as never);

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/historical`,
        payload: { historical: true },
      });

      expect(response.statusCode).toBe(200);
      expect(markServerHistorical).toHaveBeenCalledWith(mockServer);
      expect(resumeServer).not.toHaveBeenCalled();
      expect(forgetServerLiveStats).toHaveBeenCalledExactlyOnceWith(undefined, mockServer.id);
      const body = response.json();
      expect(body.historicalAt).toBe('2026-10-01T12:00:00.000Z');
      expect(body.token).toBeUndefined();
    });

    it("refuses to make historical the server holding the owner's last way to sign in", async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([mockServer]);
      refuseLockout();

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/historical`,
        payload: { historical: true },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe(LOCKOUT);
      expect(assertOwnerKeepsALoginAfter).toHaveBeenCalledWith({
        kind: 'retireServer',
        serverId: mockServer.id,
      });
      expect(markServerHistorical).not.toHaveBeenCalled();
    });

    it('resumes a historical server', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([flagged]);
      vi.mocked(resumeServer).mockResolvedValue(mockServer as never);

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/historical`,
        payload: { historical: false },
      });

      expect(response.statusCode).toBe(200);
      expect(resumeServer).toHaveBeenCalledWith(flagged);
      expect(response.json().historicalAt).toBeNull();
    });

    it('is owner only and validates its input', async () => {
      app = await buildTestApp(viewerUser);
      let response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/historical`,
        payload: { historical: true },
      });
      expect(response.statusCode).toBe(403);
      await app.close();

      app = await buildTestApp(ownerUser);
      response = await app.inject({
        method: 'POST',
        url: `/servers/${mockServer.id}/historical`,
        payload: { historical: 'yes' },
      });
      expect(response.statusCode).toBe(400);

      mockDbSelectLimit([]);
      response = await app.inject({
        method: 'POST',
        url: `/servers/${randomUUID()}/historical`,
        payload: { historical: true },
      });
      expect(response.statusCode).toBe(404);
      expect(markServerHistorical).not.toHaveBeenCalled();
    });
  });

  describe('GET /servers/health', () => {
    it('returns the down reason for a server the cache marks unauthorized', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectWhere([{ id: 'srv-1', name: 'Living Room Plex' }]);
      vi.mocked(getCacheService).mockReturnValueOnce({
        getServerHealth: vi.fn().mockResolvedValue(false),
        getServerDownReason: vi.fn().mockResolvedValue('unauthorized'),
      } as never);

      const response = await app.inject({ method: 'GET', url: '/servers/health' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        data: [
          {
            serverId: 'srv-1',
            serverName: 'Living Room Plex',
            reason: 'unauthorized',
            since: null,
            playing: 0,
          },
        ],
      });
    });

    it('says since when a server is down and how many streams were playing', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectWhere([{ id: 'srv-1', name: 'Living Room Plex' }]);
      vi.mocked(getCacheService).mockReturnValueOnce({
        getServerHealth: vi.fn().mockResolvedValue(false),
        getServerDownReason: vi.fn().mockResolvedValue(null),
      } as never);
      vi.mocked(readOpenOutages).mockResolvedValueOnce(
        new Map([
          [
            'srv-1',
            {
              id: 'outage-1',
              serverId: 'srv-1',
              startedAt: new Date('2026-12-30T08:18:00Z'),
              reason: 'unreachable',
              playing: 3,
            },
          ],
        ])
      );

      const response = await app.inject({ method: 'GET', url: '/servers/health' });

      expect(response.json().data).toEqual([
        {
          serverId: 'srv-1',
          serverName: 'Living Room Plex',
          since: '2026-12-30T08:18:00.000Z',
          playing: 3,
        },
      ]);
    });
  });

  describe('GET /servers/health with an outage on record', () => {
    const health = async (
      recorded: 'unreachable' | 'unauthorized',
      lastCheck: 'unauthorized' | null
    ) => {
      app = await buildTestApp(ownerUser);
      mockDbSelectWhere([{ id: 'srv-1', name: 'Living Room Plex' }]);
      vi.mocked(getCacheService).mockReturnValueOnce({
        getServerHealth: vi.fn().mockResolvedValue(false),
        getServerDownReason: vi.fn().mockResolvedValue(lastCheck),
      } as never);
      const startedAt = new Date('2026-12-30T08:18:00Z');
      const outage = { id: 'outage-1', serverId: 'srv-1', startedAt, reason: recorded, playing: 3 };
      vi.mocked(readOpenOutages).mockResolvedValueOnce(new Map([['srv-1', outage]]));
      return (await app.inject({ method: 'GET', url: '/servers/health' })).json().data[0];
    };

    it('does not give the start of being unreachable to a token refused since', async () => {
      expect(await health('unreachable', 'unauthorized')).not.toHaveProperty('reason');
    });

    it('does not give the start of a refused token to being unreachable since', async () => {
      expect(await health('unauthorized', null)).toMatchObject({
        reason: 'unauthorized',
        since: '2026-12-30T08:18:00.000Z',
      });
    });
  });

  describe('GET /servers/outages', () => {
    function mockOutageRows(rows: unknown[]) {
      const chain = {
        from: vi.fn().mockReturnThis(),
        innerJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockResolvedValue(rows),
      };
      vi.mocked(db.select).mockReturnValue(chain as never);
      return chain;
    }

    it('counts the streams that were playing and leaves the streams themselves out', async () => {
      app = await buildTestApp(ownerUser);
      mockOutageRows([
        {
          id: 'outage-1',
          serverId: 'srv-1',
          startedAt: new Date('2026-12-30T08:18:00Z'),
          endedAt: null,
          endSeen: true,
          reason: 'unreachable',
          streams: [
            { sessionId: 'a', serverUserId: 'u', state: 'playing' },
            { sessionId: 'b', serverUserId: 'u', state: 'paused' },
          ],
        },
      ]);

      const response = await app.inject({ method: 'GET', url: '/servers/outages' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        data: [
          {
            id: 'outage-1',
            serverId: 'srv-1',
            startedAt: '2026-12-30T08:18:00.000Z',
            endedAt: null,
            endSeen: true,
            reason: 'unreachable',
            playing: 1,
          },
        ],
      });
    });

    it('refuses a member and reads an admin only their own servers', async () => {
      const chain = mockOutageRows([]);
      app = await buildTestApp({ ...viewerUser, role: 'member' });
      let response = await app.inject({ method: 'GET', url: '/servers/outages' });
      expect(response.statusCode).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
      await app.close();

      app = await buildTestApp(viewerUser);
      response = await app.inject({ method: 'GET', url: '/servers/outages' });
      expect(response.statusCode).toBe(200);
      const where = renderSql(chain.where.mock.calls[0]?.[0] as SQL);
      expect(where.sql).toContain('servers.id = ');
      expect(where.sql).toContain('servers.historical_at is null');
      expect(where.params).toContain(viewerUser.serverIds[0]);
    });
  });

  describe('historical servers elsewhere in the routes', () => {
    const historical = { ...mockServer, historicalAt: new Date('2026-09-01T00:00:00Z') };

    it('refuses a manual sync with 409 and never calls syncServer', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([historical]);

      const response = await app.inject({
        method: 'POST',
        url: `/servers/${historical.id}/sync`,
        payload: {},
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('Resume this server to sync it');
      expect(syncServer).not.toHaveBeenCalled();
    });

    it('serves empty live stats and statistics without asking the server', async () => {
      app = await buildTestApp(ownerUser);

      mockDbSelectLimit([historical]);
      let response = await app.inject({
        method: 'GET',
        url: `/servers/${historical.id}/live-stats`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        serverId: historical.id,
        statistics: [],
        bandwidth: [],
        bandwidthSamples: [],
        bandwidthAccounts: [],
        bandwidthDevices: [],
      });
      expect(getServerLiveStats).not.toHaveBeenCalled();

      mockDbSelectLimit([historical]);
      response = await app.inject({ method: 'GET', url: `/servers/${historical.id}/statistics` });
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toEqual([]);
      expect(getServerResourceStats).not.toHaveBeenCalled();
    });

    it('leaves historical servers out of /health and /connection-status', async () => {
      app = await buildTestApp(ownerUser);

      const healthChain = mockDbSelectWhere([]);
      let response = await app.inject({ method: 'GET', url: '/servers/health' });
      expect(response.statusCode).toBe(200);
      expect(renderSql(healthChain.where.mock.calls[0]?.[0] as SQL).sql).toContain(
        'servers.historical_at is null'
      );

      const statusChain = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([]),
      };
      vi.mocked(db.select).mockReturnValue(statusChain as never);
      response = await app.inject({ method: 'GET', url: '/servers/connection-status' });
      expect(response.statusCode).toBe(200);
      expect(renderSql(statusChain.where.mock.calls[0]?.[0] as SQL).sql).toContain(
        'servers.historical_at is null'
      );
    });
  });

  describe('createServer', () => {
    it("inserts the owner's account on the new server before the first sync", async () => {
      const serverId = randomUUID();
      vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockResolvedValue([]) } as never);
      const insert = mockDbInsert([{ ...mockServer, id: serverId, type: 'tofa' }]);
      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 0,
        usersUpdated: 0,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 0,
        usersRead: true,
        listedUserIds: [],
        errors: [],
      });

      const { server } = await createServer({
        name: 'tofa',
        type: 'tofa',
        url: 'http://192.168.1.122:33333',
        token: 'tofa_secret',
        machineIdentifier: 'tofa-server-1',
        facts: { canStopStreams: true, watchedRulePercent: 90 },
        ownerServerUser: {
          userId: 'owner-1',
          externalId: 'tofa-user-1',
          username: 'morgan',
          email: 'morgan@example.com',
          cloudIdentityId: 'identity-1',
        },
      });
      await startAddedServer(server, []);

      expect(server.id).toBe(serverId);
      expect(insert.values).toHaveBeenCalledWith(
        expect.objectContaining({ machineIdentifier: 'tofa-server-1', canStopStreams: true })
      );
      expect(insert.values).toHaveBeenCalledWith({
        userId: 'owner-1',
        serverId,
        externalId: 'tofa-user-1',
        username: 'morgan',
        email: 'morgan@example.com',
        cloudIdentityId: 'identity-1',
        isServerAdmin: true,
      });
      const ownerInsert = insert.values.mock.invocationCallOrder[1] ?? Infinity;
      expect(ownerInsert).toBeLessThan(vi.mocked(syncServer).mock.invocationCallOrder[0] ?? 0);
    });

    it('keeps the key when a step after the server is saved fails', async () => {
      const serverId = randomUUID();
      vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockResolvedValue([]) } as never);
      mockDbInsert([{ ...mockServer, id: serverId, type: 'plex' }]);
      vi.mocked(syncServer).mockResolvedValue({
        usersAdded: 0,
        usersUpdated: 0,
        usersSkipped: 0,
        usersRemoved: 0,
        usersRestored: 0,
        librariesSynced: 0,
        usersRead: true,
        listedUserIds: [],
        errors: [],
      });
      mockPublish.mockImplementationOnce(() => {
        throw new Error('redis down');
      });
      vi.mocked(rearmImportedHistoryLink).mockRejectedValueOnce(new Error('db down'));

      const { server } = await createServer({
        name: 'Plex',
        type: 'plex',
        url: 'http://plex.local:32400',
        token: 'plex-token',
        facts: {},
      });
      await startAddedServer(server, []);

      expect(server.id).toBe(serverId);
      expect(syncServer).toHaveBeenCalledWith(serverId, { syncUsers: true, syncLibraries: false });
      expect(sseManager.refresh).toHaveBeenCalled();
    });
  });
});
