/**
 * Import routes unit tests
 *
 * Tests the API endpoints for data import from external sources:
 * - POST /import/tautulli - Start Tautulli history import
 * - POST /import/tautulli/test - Test Tautulli connection
 */

import '../../test/ownTmpdir.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuthUser, JellystatBackupSummary } from '@tracearr/shared';

// Mock class for TautulliService
let mockTautulliInstance: {
  testConnection: ReturnType<typeof vi.fn>;
  getUsers: ReturnType<typeof vi.fn>;
  getHistory: ReturnType<typeof vi.fn>;
  watchesServer: ReturnType<typeof vi.fn>;
  reportsServer: ReturnType<typeof vi.fn>;
};

// Mock external services
vi.mock('../../services/tautulli.js', () => {
  const MockTautulliService = vi.fn().mockImplementation(function (
    this: typeof mockTautulliInstance
  ) {
    // Copy mock instance methods to this
    this.testConnection = mockTautulliInstance.testConnection;
    this.getUsers = mockTautulliInstance.getUsers;
    this.getHistory = mockTautulliInstance.getHistory;
    this.watchesServer = mockTautulliInstance.watchesServer;
    this.reportsServer = mockTautulliInstance.reportsServer;
  });
  // Add static method
  (MockTautulliService as unknown as { importHistory: ReturnType<typeof vi.fn> }).importHistory =
    vi.fn();
  return { TautulliService: MockTautulliService };
});

vi.mock('../../services/cache.js', () => ({
  getPubSubService: vi.fn().mockReturnValue(null),
}));

vi.mock('../../services/sync.js', () => ({
  syncServer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../services/playbackReporting.js', () => ({
  importPlaybackReporting: vi.fn().mockResolvedValue({ imported: 0 }),
}));

vi.mock('../../services/jellystat.js', () => ({
  importJellystatBackup: vi.fn().mockResolvedValue({ imported: 0 }),
}));

vi.mock('../../services/import/jellystatInspect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/import/jellystatInspect.js')>()),
  inspectJellystatBackup: vi.fn(),
}));

vi.mock('../../db/client.js', () => ({
  db: { select: vi.fn() },
}));

// Jellyfin/Emby client for the Playback Reporting test endpoint
let mockPlaybackReportingClient: {
  getPlaybackReportingInfo: ReturnType<typeof vi.fn>;
};

vi.mock('../../services/mediaServer/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/mediaServer/index.js')>()),
  createJellyfinEmbyClient: () => ({
    getPlaybackReportingInfo: mockPlaybackReportingClient.getPlaybackReportingInfo,
  }),
}));

// Mock import queue functions
vi.mock('../../jobs/importQueue.js', () => ({
  enqueueImport: vi.fn().mockRejectedValue(new Error('Queue not available')),
  enqueuePlaybackReportingImport: vi.fn().mockRejectedValue(new Error('Queue not available')),
  enqueueJellystatImport: vi.fn().mockRejectedValue(new Error('Queue not available')),
  getImportStatus: vi.fn().mockResolvedValue(null),
  cancelImport: vi.fn().mockResolvedValue(false),
  getImportQueueStats: vi.fn().mockResolvedValue(null),
  getActiveImportForServer: vi.fn().mockResolvedValue(null),
  getActivePlaybackReportingImportForServer: vi.fn().mockResolvedValue(null),
  getActiveJellystatImportForServer: vi.fn().mockResolvedValue(null),
  getJellystatImportStatus: vi.fn().mockResolvedValue(null),
  getActiveServerHistoryImport: vi.fn().mockResolvedValue(null),
  enqueueServerHistoryImport: vi.fn().mockRejectedValue(new Error('Queue not available')),
  runServerHistoryImport: vi.fn().mockResolvedValue({}),
  getLatestImport: vi.fn().mockResolvedValue(null),
  publishImportFailed: vi.fn(),
}));

vi.mock('../../jobs/librarySyncQueue.js', () => ({
  getLibrarySyncStatus: vi.fn().mockResolvedValue({ isActive: false }),
}));

// Import mocked services and routes
import { TautulliService } from '../../services/tautulli.js';
import { importJellystatBackup } from '../../services/jellystat.js';
import { JellystatFileError } from '../../services/import/jellystatFile.js';
import { inspectJellystatBackup } from '../../services/import/jellystatInspect.js';
import {
  clearJellystatUploads,
  waitingJellystatUpload,
} from '../../services/import/jellystatUpload.js';
import { BAC_SERVER_ID, writeBac } from '../../test/jellystatBackups.js';
import { syncServer } from '../../services/sync.js';
import { db } from '../../db/client.js';
import {
  enqueueImport,
  enqueuePlaybackReportingImport,
  enqueueJellystatImport,
  getImportStatus,
  cancelImport,
  getImportQueueStats,
  getActiveImportForServer,
  getActivePlaybackReportingImportForServer,
  getActiveJellystatImportForServer,
  getJellystatImportStatus,
  getActiveServerHistoryImport,
  enqueueServerHistoryImport,
  getLatestImport,
  publishImportFailed,
} from '../../jobs/importQueue.js';
import { importPlaybackReporting } from '../../services/playbackReporting.js';
import { getLibrarySyncStatus } from '../../jobs/librarySyncQueue.js';
import { importRoutes } from '../import.js';
import { permissionGuard } from '../../lib/scope.js';

/**
 * Build a test Fastify instance with mocked auth
 */
async function buildTestApp(authUser: AuthUser): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  // Register sensible for HTTP error helpers
  await app.register(sensible);

  // Mock the authenticate decorator
  app.decorate('authenticate', async (request: unknown) => {
    (request as { user: AuthUser }).user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));

  // Register routes
  await app.register(importRoutes, { prefix: '/import' });

  return app;
}

/**
 * Create a mock owner auth user
 */
function createOwnerUser(): AuthUser {
  return {
    userId: randomUUID(),
    username: 'owner',
    role: 'owner',
    serverIds: [randomUUID()],
  };
}

/**
 * Create a mock viewer auth user (non-owner)
 */
function createViewerUser(): AuthUser {
  return {
    userId: randomUUID(),
    username: 'viewer',
    role: 'admin',
    serverIds: [randomUUID()],
  };
}

describe('Import Routes', () => {
  let app: FastifyInstance;
  const ownerUser = createOwnerUser();
  const viewerUser = createViewerUser();

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset mock instance with default behavior
    mockTautulliInstance = {
      testConnection: vi.fn().mockResolvedValue(false),
      getUsers: vi.fn().mockResolvedValue([]),
      getHistory: vi.fn().mockResolvedValue({ total: 0 }),
      watchesServer: vi.fn().mockResolvedValue(false),
      reportsServer: vi.fn().mockResolvedValue(false),
    };
    mockPlaybackReportingClient = {
      getPlaybackReportingInfo: vi.fn().mockResolvedValue({ installed: false }),
    };
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  /** Mocks db.select().from().where().limit() to resolve with `result`. */
  function mockDbSelectLimit(result: unknown[]) {
    const chain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue(result),
    };
    vi.mocked(db.select).mockReturnValue(chain as never);
    return chain;
  }

  describe('POST /import/tautulli', () => {
    const validServerId = randomUUID();

    beforeEach(() => {
      mockDbSelectLimit([{ id: validServerId, type: 'plex', historicalAt: null }]);
    });

    it('refuses to import into a historical server', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([
        { id: validServerId, type: 'plex', historicalAt: new Date('2026-09-01T00:00:00Z') },
      ]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('Resume this server to import into it');
      expect(syncServer).not.toHaveBeenCalled();
    });

    it('refuses a server that is not Plex', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ id: validServerId, type: 'jellyfin', historicalAt: null }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId, movedServer: true },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe('Tautulli import only supports Plex servers');
      expect(enqueueImport).not.toHaveBeenCalled();
    });

    it('starts import for owner user', async () => {
      app = await buildTestApp(ownerUser);

      // Mock TautulliService.importHistory static method
      const mockImportHistory = vi.fn().mockResolvedValue({ imported: 100 });
      (TautulliService as unknown as { importHistory: ReturnType<typeof vi.fn> }).importHistory =
        mockImportHistory;

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId },
      });

      expect(mockImportHistory.mock.calls[0]?.[3]).toMatchObject({ movedServer: false });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      // When queue is not available (no Redis in tests), falls back to direct execution
      expect(body.status).toBe('started');
      expect(body.message).toContain('Import started');
      // The importer syncs the users, so the start does not wait on the media server
      expect(syncServer).not.toHaveBeenCalled();
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(403);
      const body = response.json();
      expect(body.message).toBe('Only server owners can import data');
    });

    it('rejects missing serverId', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: {},
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.message).toContain('serverId is required');
    });

    it('rejects invalid request body', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: 123 }, // Should be string
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /import/tautulli/test', () => {
    const validUrl = 'http://localhost:8181';
    const validApiKey = 'test-api-key-12345';

    it('returns success when connection works', async () => {
      // Configure mock instance for successful connection
      mockTautulliInstance.testConnection.mockResolvedValue(true);
      mockTautulliInstance.getUsers.mockResolvedValue([{ user_id: 1 }, { user_id: 2 }]);
      mockTautulliInstance.getHistory.mockResolvedValue({ total: 1500 });

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({
        success: true,
        message: 'Connection successful',
        users: 2,
        historyRecords: 1500,
      });
    });

    it.each([true, false])(
      'says whether Tautulli watches the picked server (%s)',
      async (sameServer) => {
        mockTautulliInstance.testConnection.mockResolvedValue(true);
        mockTautulliInstance.watchesServer.mockResolvedValue(sameServer);
        mockDbSelectLimit([{ machineIdentifier: 'pms-1' }]);
        app = await buildTestApp(ownerUser);

        const response = await app.inject({
          method: 'POST',
          url: '/import/tautulli/test',
          payload: { url: validUrl, apiKey: validApiKey, serverId: randomUUID() },
        });

        expect(response.json()).toMatchObject({ success: true, sameServer });
        expect(mockTautulliInstance.watchesServer).toHaveBeenCalledWith('pms-1');
      }
    );

    it('asks Tautulli nothing else when only that is wanted, and says when it gave no answer', async () => {
      const ask = async () => {
        mockDbSelectLimit([{ machineIdentifier: 'pms-1' }]);
        const response = await app.inject({
          method: 'POST',
          url: '/import/tautulli/test',
          payload: {
            url: validUrl,
            apiKey: validApiKey,
            serverId: randomUUID(),
            onlySameServer: true,
          },
        });
        return response.json();
      };
      app = await buildTestApp(ownerUser);
      mockTautulliInstance.reportsServer
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      expect(await ask()).toEqual({
        success: true,
        message: 'Connection successful',
        sameServer: true,
      });
      expect(mockTautulliInstance.reportsServer).toHaveBeenCalledWith('pms-1');
      expect(await ask()).toEqual({ success: false, message: 'connect ECONNREFUSED' });
      expect(mockTautulliInstance.testConnection).not.toHaveBeenCalled();
      expect(mockTautulliInstance.getUsers).not.toHaveBeenCalled();
      expect(mockTautulliInstance.getHistory).not.toHaveBeenCalled();
    });

    it('refuses a server Tracearr does not have', async () => {
      mockDbSelectLimit([]);
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey, serverId: randomUUID() },
      });

      expect(response.statusCode).toBe(404);
    });

    it('returns failure when connection fails', async () => {
      // Configure mock instance for failed connection
      mockTautulliInstance.testConnection.mockResolvedValue(false);

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({
        success: false,
        message: 'Connection failed. Please check URL and API key.',
      });
    });

    it('handles connection error gracefully', async () => {
      // Configure mock instance for connection error
      mockTautulliInstance.testConnection.mockRejectedValue(new Error('Network unreachable'));

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({
        success: false,
        message: 'Network unreachable',
      });
    });

    it('handles non-Error exceptions', async () => {
      // Configure mock instance for non-Error exception
      mockTautulliInstance.testConnection.mockRejectedValue('String error');

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({
        success: false,
        message: 'Connection failed',
      });
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl, apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(403);
      const body = response.json();
      expect(body.message).toBe('Only server owners can test Tautulli connection');
    });

    it('rejects missing URL', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { apiKey: validApiKey },
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.message).toContain('URL and API key are required');
    });

    it('rejects missing API key', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: { url: validUrl },
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.message).toContain('URL and API key are required');
    });

    it('rejects empty request body', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli/test',
        payload: {},
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /import/tautulli/active/:serverId', () => {
    const serverId = randomUUID();

    it('returns active: false when no import is active', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: `/import/tautulli/active/${serverId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({ active: false, latest: null });
    });

    it('returns active: true with status when import is active', async () => {
      app = await buildTestApp(ownerUser);

      const mockStatus = {
        jobId: 'job-123',
        state: 'active',
        held: false,
        progress: { processed: 50, total: 100 },
      };

      vi.mocked(getActiveImportForServer).mockResolvedValueOnce('job-123');
      vi.mocked(getImportStatus).mockResolvedValueOnce(mockStatus);

      const response = await app.inject({
        method: 'GET',
        url: `/import/tautulli/active/${serverId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.active).toBe(true);
      expect(body.jobId).toBe('job-123');
    });

    it('returns active: false when job exists but status is null', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(getActiveImportForServer).mockResolvedValueOnce('job-123');
      vi.mocked(getImportStatus).mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'GET',
        url: `/import/tautulli/active/${serverId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({ active: false, latest: null });
    });
  });

  describe('GET /import/tautulli/:jobId', () => {
    it('returns job status when found', async () => {
      app = await buildTestApp(ownerUser);

      const mockStatus = {
        jobId: 'job-456',
        state: 'completed',
        held: false,
        progress: { processed: 100, total: 100 },
      };

      vi.mocked(getImportStatus).mockResolvedValueOnce(mockStatus);

      const response = await app.inject({
        method: 'GET',
        url: '/import/tautulli/job-456',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.jobId).toBe('job-456');
      expect(body.state).toBe('completed');
    });

    it('returns 404 when job not found', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(getImportStatus).mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'GET',
        url: '/import/tautulli/nonexistent-job',
      });

      expect(response.statusCode).toBe(404);
      const body = response.json();
      expect(body.message).toBe('Import job not found');
    });
  });

  describe('DELETE /import/tautulli/:jobId', () => {
    it('cancels job successfully for owner', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(cancelImport).mockResolvedValueOnce(true);

      const response = await app.inject({
        method: 'DELETE',
        url: '/import/tautulli/job-789',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({ status: 'cancelled', jobId: 'job-789' });
    });

    it('returns 400 when cancel fails', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(cancelImport).mockResolvedValueOnce(false);

      const response = await app.inject({
        method: 'DELETE',
        url: '/import/tautulli/job-789',
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.message).toContain('Cannot cancel job');
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'DELETE',
        url: '/import/tautulli/job-789',
      });

      expect(response.statusCode).toBe(403);
      const body = response.json();
      expect(body.message).toBe('Only server owners can cancel imports');
    });
  });

  describe('GET /import/stats', () => {
    it('returns queue stats when available', async () => {
      app = await buildTestApp(ownerUser);

      const mockStats = {
        waiting: 2,
        active: 1,
        completed: 10,
        failed: 0,
        delayed: 0,
        dlqSize: 0,
      };

      vi.mocked(getImportQueueStats).mockResolvedValueOnce(mockStats);

      const response = await app.inject({
        method: 'GET',
        url: '/import/stats',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual(mockStats);
    });

    it('returns 503 when queue is unavailable', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(getImportQueueStats).mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'GET',
        url: '/import/stats',
      });

      expect(response.statusCode).toBe(503);
      const body = response.json();
      expect(body.message).toBe('Import queue not available');
    });
  });

  describe('POST /import/tautulli with queue', () => {
    const validServerId = randomUUID();

    beforeEach(() => {
      mockDbSelectLimit([{ id: validServerId, type: 'plex', historicalAt: null }]);
    });

    it('returns queued status when queue is available', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(enqueueImport).mockResolvedValueOnce('job-queue-123');

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.status).toBe('queued');
      expect(body.jobId).toBe('job-queue-123');
    });

    it('queues that the server was moved, and passes it on without a queue', async () => {
      app = await buildTestApp(ownerUser);
      const importHistory = vi.fn().mockResolvedValue({ imported: 1 });
      (TautulliService as unknown as { importHistory: typeof importHistory }).importHistory =
        importHistory;
      vi.mocked(enqueueImport).mockResolvedValueOnce('job-queue-123');
      const start = {
        method: 'POST' as const,
        url: '/import/tautulli',
        payload: { serverId: validServerId, movedServer: true },
      };

      await app.inject(start);
      expect(vi.mocked(enqueueImport).mock.calls[0]?.[4]).toBe(true);
      expect(importHistory).not.toHaveBeenCalled();

      await app.inject(start);
      expect(importHistory.mock.calls[0]?.[3]).toMatchObject({ movedServer: true });
    });

    it('returns conflict when import already in progress', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(enqueueImport).mockRejectedValueOnce(
        new Error('Import already in progress for this server')
      );

      const response = await app.inject({
        method: 'POST',
        url: '/import/tautulli',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.message).toContain('already in progress');
    });
  });

  describe('POST /import/playback-reporting', () => {
    const validServerId = randomUUID();
    const jellyfinServerRow = {
      id: validServerId,
      type: 'jellyfin',
      url: 'http://jf.local:8096',
      token: 'tok123',
      name: 'My Jellyfin',
    };

    it('refuses a historical server before syncing it', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ ...jellyfinServerRow, historicalAt: new Date('2026-09-01T00:00:00Z') }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: jellyfinServerRow.id, timezone: 'UTC' },
      });

      expect(response.statusCode).toBe(409);
      expect(syncServer).not.toHaveBeenCalled();
    });

    it('queues an import for an owner and applies schema defaults', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      vi.mocked(enqueuePlaybackReportingImport).mockResolvedValueOnce('job-pr-1');

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'America/New_York' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.status).toBe('queued');
      expect(body.jobId).toBe('job-pr-1');
      expect(enqueuePlaybackReportingImport).toHaveBeenCalledWith(
        validServerId,
        ownerUser.userId,
        'America/New_York',
        true,
        false
      );
      expect(syncServer).not.toHaveBeenCalled();
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'America/New_York' },
      });

      expect(response.statusCode).toBe(403);
      expect(enqueuePlaybackReportingImport).not.toHaveBeenCalled();
    });

    it('rejects servers that are not Jellyfin/Emby', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ ...jellyfinServerRow, type: 'plex' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'America/New_York' },
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.message).toContain('Jellyfin');
      expect(body.message).toContain('Emby');
    });

    it('rejects an invalid IANA timezone', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'Mars/Olympus' },
      });

      expect(response.statusCode).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('tells the progress panel when an import run without the queue fails', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      const failure = new Error('sync lock timed out');
      vi.mocked(importPlaybackReporting).mockRejectedValueOnce(failure);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'UTC' },
      });

      expect(response.json().status).toBe('started');
      await vi.waitFor(() =>
        expect(publishImportFailed).toHaveBeenCalledWith(
          'playback-reporting',
          validServerId,
          failure
        )
      );
    });

    it('returns 409 when an import is already in progress', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      vi.mocked(enqueuePlaybackReportingImport).mockRejectedValueOnce(
        new Error(`Import already in progress for server ${validServerId} (job job-x)`)
      );

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting',
        payload: { serverId: validServerId, timezone: 'America/New_York' },
      });

      expect(response.statusCode).toBe(409);
      const body = response.json();
      expect(body.message).toContain('already in progress');
    });
  });

  describe('POST /import/playback-reporting/test', () => {
    const validServerId = randomUUID();
    const jellyfinServerRow = {
      id: validServerId,
      type: 'jellyfin',
      url: 'http://jf.local:8096',
      token: 'tok123',
      name: 'My Jellyfin',
    };

    it('returns installed info and record counts from the client', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      mockPlaybackReportingClient.getPlaybackReportingInfo.mockResolvedValueOnce({
        installed: true,
        columns: ['DateCreated', 'UserId'],
        totalRecords: 4200,
        oldestDate: '2023-01-01 10:00:00',
        newestDate: '2026-08-01 21:00:00',
      });

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.success).toBe(true);
      expect(body.installed).toBe(true);
      expect(body.records).toBe(4200);
      expect(body.oldestDate).toBe('2023-01-01 10:00:00');
      expect(body.newestDate).toBe('2026-08-01 21:00:00');
    });

    it('reports installed: false without calling the plugin when not present', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      mockPlaybackReportingClient.getPlaybackReportingInfo.mockResolvedValueOnce({
        installed: false,
      });

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ success: true, installed: false });
    });

    it('returns success: false on a connection error', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([jellyfinServerRow]);
      mockPlaybackReportingClient.getPlaybackReportingInfo.mockRejectedValueOnce(
        new Error('Connection refused')
      );

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toEqual({
        success: false,
        installed: false,
        message: 'Connection refused',
      });
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(403);
    });

    it('rejects servers that are not Jellyfin/Emby', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ ...jellyfinServerRow, type: 'plex' }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(400);
    });

    it('refuses a historical server', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ ...jellyfinServerRow, historicalAt: new Date('2026-09-01T00:00:00Z') }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/playback-reporting/test',
        payload: { serverId: validServerId },
      });

      expect(response.statusCode).toBe(409);
    });
  });

  describe('GET /import/playback-reporting/active/:serverId', () => {
    it('returns active: true with status from the playback-reporting-specific lookup', async () => {
      app = await buildTestApp(ownerUser);
      const serverId = randomUUID();

      vi.mocked(getActivePlaybackReportingImportForServer).mockResolvedValueOnce('job-pr-active');
      vi.mocked(getImportStatus).mockResolvedValueOnce({
        jobId: 'job-pr-active',
        state: 'active',
        held: false,
        progress: { processed: 10, total: 100 },
      });

      const response = await app.inject({
        method: 'GET',
        url: `/import/playback-reporting/active/${serverId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.active).toBe(true);
      expect(body.jobId).toBe('job-pr-active');
      expect(getActivePlaybackReportingImportForServer).toHaveBeenCalledWith(serverId);
    });

    it('says an import held for the first library sync waits for the queued sync', async () => {
      app = await buildTestApp(ownerUser);
      const serverId = randomUUID();
      vi.mocked(getActivePlaybackReportingImportForServer).mockResolvedValueOnce('job-pr-held');
      vi.mocked(getImportStatus).mockResolvedValueOnce({
        jobId: 'job-pr-held',
        state: 'delayed',
        held: true,
        progress: 0,
      });
      vi.mocked(getLibrarySyncStatus).mockResolvedValueOnce({ isActive: false, jobId: 'sync-1' });

      const response = await app.inject({
        url: `/import/playback-reporting/active/${serverId}`,
      });

      expect(response.json()).toMatchObject({
        active: true,
        jobId: 'job-pr-held',
        waiting: {
          state: 'waitingForLibrarySync',
          librarySync: { state: 'queued', progress: null },
        },
      });
    });

    it('returns active: false when no import is active', async () => {
      app = await buildTestApp(ownerUser);
      const serverId = randomUUID();

      const response = await app.inject({
        method: 'GET',
        url: `/import/playback-reporting/active/${serverId}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ active: false, latest: null });
    });
  });

  describe('GET /import/playback-reporting/:jobId', () => {
    it('returns job status when found', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(getImportStatus).mockResolvedValueOnce({
        jobId: 'job-pr-999',
        state: 'completed',
        held: false,
        progress: { processed: 100, total: 100 },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/import/playback-reporting/job-pr-999',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().jobId).toBe('job-pr-999');
    });

    it('returns 404 when job not found', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/import/playback-reporting/nonexistent-job',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('DELETE /import/playback-reporting/:jobId', () => {
    it('cancels job successfully for owner', async () => {
      app = await buildTestApp(ownerUser);

      vi.mocked(cancelImport).mockResolvedValueOnce(true);

      const response = await app.inject({
        method: 'DELETE',
        url: '/import/playback-reporting/job-pr-789',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'cancelled', jobId: 'job-pr-789' });
      expect(cancelImport).toHaveBeenCalledWith('job-pr-789');
    });

    it('rejects non-owner users', async () => {
      app = await buildTestApp(viewerUser);

      const response = await app.inject({
        method: 'DELETE',
        url: '/import/playback-reporting/job-pr-789',
      });

      expect(response.statusCode).toBe(403);
    });
  });

  describe('Jellystat uploads', () => {
    const serverId = randomUUID();
    const SERVER = { id: serverId, type: 'jellyfin', machineIdentifier: BAC_SERVER_ID };
    const backup = '[{"jf_playback_activity":[]}]';
    const CABIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2';

    async function bac() {
      const path = writeBac(
        join(process.env.TMPDIR!, `${randomUUID()}.bac`),
        [{ Id: 'home' }, { Id: 'cabin', ServerId: CABIN_ID }],
        [
          { id: BAC_SERVER_ID, name: 'Home' },
          { id: CABIN_ID, name: 'Cabin' },
        ]
      );
      return readFile(path);
    }

    function uploadRequest(content: string | Buffer, field = 'file') {
      const boundary = 'tracearr-test-boundary';
      const head = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="${field}"; filename="backup"`,
        'Content-Type: application/octet-stream',
        '',
        '',
      ].join('\r\n');
      return {
        method: 'POST' as const,
        url: '/import/jellystat/uploads',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(head),
          Buffer.from(content),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      };
    }

    async function upload(content: string | Buffer = backup): Promise<string> {
      const response = await app.inject(uploadRequest(content));
      expect(response.statusCode).toBe(201);
      return response.json<{ uploadId: string }>().uploadId;
    }

    const start = (body: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/import/jellystat', payload: { serverId, ...body } });

    const look = (uploadId: string, query: Record<string, string> = {}) =>
      app.inject({
        url: `/import/jellystat/uploads/${uploadId}`,
        query: { serverId, ...query },
      });

    beforeEach(() => {
      mockDbSelectLimit([SERVER]);
    });

    afterEach(async () => {
      await clearJellystatUploads();
    });

    it('is the owner’s alone', async () => {
      app = await buildTestApp(viewerUser);
      const uploadId = randomUUID();

      const answers = await Promise.all([
        app.inject(uploadRequest(backup)),
        look(uploadId),
        app.inject({ method: 'DELETE', url: `/import/jellystat/uploads/${uploadId}` }),
        start({ uploadId }),
      ]);

      expect(answers.map(({ statusCode }) => statusCode)).toEqual([403, 403, 403, 403]);
    });

    it('answers 400 to a request without a file', async () => {
      app = await buildTestApp(ownerUser);
      const response = await app.inject({
        ...uploadRequest(''),
        payload: '--tracearr-test-boundary--\r\n',
      });

      expect(response.statusCode).toBe(400);
    });

    it('looks at the upload with the owner’s choices', async () => {
      app = await buildTestApp(ownerUser);
      const summary = { kind: 'jellystat1', plays: 3 } as JellystatBackupSummary;
      vi.mocked(inspectJellystatBackup).mockResolvedValue(summary);
      const uploadId = await upload();

      const response = await look(uploadId);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(summary);
      await look(uploadId, { sourceServerId: CABIN_ID, movedServer: 'true' });
      await look(uploadId, { movedServer: 'false' });

      const calls = vi.mocked(inspectJellystatBackup).mock.calls;
      expect(calls[0]?.[0]).toContain(uploadId);
      expect(calls[0]?.[1]).toBe(SERVER);
      expect(calls.map(([, , choices]) => choices)).toEqual([
        { sourceServerId: undefined, movedServer: false },
        { sourceServerId: CABIN_ID, movedServer: true },
        { sourceServerId: undefined, movedServer: false },
      ]);
    });

    it('says what a file is that is no Jellystat backup', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(inspectJellystatBackup).mockRejectedValueOnce(
        new JellystatFileError('streamystats', 'This is a Streamystats export')
      );

      const response = await look(await upload());

      expect(response.statusCode).toBe(422);
      expect(response.json()).toEqual({ problem: 'streamystats' });
    });

    it('answers 404 when a new upload takes its place during the look', async () => {
      app = await buildTestApp(ownerUser);
      const uploadId = await upload();
      vi.mocked(inspectJellystatBackup).mockImplementationOnce(async () => {
        await upload();
        throw new JellystatFileError('unreadable', 'damaged');
      });

      expect((await look(uploadId)).statusCode).toBe(404);
    });

    it('answers 404 for an upload that is gone or was deleted', async () => {
      app = await buildTestApp(ownerUser);
      const uploadId = await upload();
      const deleted = await app.inject({
        method: 'DELETE',
        url: `/import/jellystat/uploads/${uploadId}`,
      });

      expect(deleted.statusCode).toBe(204);
      expect((await look(uploadId)).statusCode).toBe(404);
      expect((await start({ uploadId })).statusCode).toBe(404);
      expect((await look('..%2F..%2Fetc%2Fhosts')).statusCode).toBe(400);
      expect(inspectJellystatBackup).not.toHaveBeenCalled();
    });

    it.each([
      ['a server of another type', { type: 'plex' }, 400],
      ['a historical server', { historicalAt: new Date('2026-09-01T00:00:00Z') }, 409],
    ])('refuses %s, and keeps the upload', async (_name, more, statusCode) => {
      app = await buildTestApp(ownerUser);
      const uploadId = await upload();
      mockDbSelectLimit([{ ...SERVER, ...more }]);

      expect((await look(uploadId)).statusCode).toBe(statusCode);
      expect((await start({ uploadId })).statusCode).toBe(statusCode);
      expect(enqueueJellystatImport).not.toHaveBeenCalled();
      expect(await waitingJellystatUpload(uploadId)).toContain(uploadId);
    });

    it('asks for a reload when a page from before an update sends the file itself', async () => {
      app = await buildTestApp(ownerUser);

      const response = await app.inject({ ...uploadRequest(backup), url: '/import/jellystat' });

      expect(response.statusCode).toBe(400);
      expect(response.json<{ message: string }>().message).toContain('Reload');
      expect(enqueueJellystatImport).not.toHaveBeenCalled();
    });

    it('queues the path of the upload with the owner’s choices', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(enqueueJellystatImport).mockResolvedValueOnce('job-js-1');

      const response = await start({
        uploadId: await upload(),
        movedServer: true,
        enrichMedia: false,
        updateStreamDetails: true,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'queued', jobId: 'job-js-1' });
      const [, , path, choices] = vi.mocked(enqueueJellystatImport).mock.calls[0]!;
      expect(await readFile(path, 'utf-8')).toBe(backup);
      expect(choices).toEqual({
        movedServer: true,
        enrichMedia: false,
        updateStreamDetails: true,
        sourceServerId: undefined,
      });
      expect(syncServer).not.toHaveBeenCalled();
    });

    it.each([
      ['its own server', undefined, BAC_SERVER_ID, false],
      ['another server, which was this one before a move', CABIN_ID, CABIN_ID, true],
    ])('takes from a version 2 backup %s', async (_name, asked, sourceServerId, movedServer) => {
      app = await buildTestApp(ownerUser);
      vi.mocked(enqueueJellystatImport).mockResolvedValueOnce('job-js-1');

      await start({ uploadId: await upload(await bac()), sourceServerId: asked });

      expect(vi.mocked(enqueueJellystatImport).mock.calls[0]?.[3]).toMatchObject({
        sourceServerId,
        movedServer,
      });
    });

    it('does not start a version 2 backup until the owner chose one of its servers', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ ...SERVER, machineIdentifier: 'not-in-the-file' }]);
      const uploadId = await upload(await bac());

      expect((await start({ uploadId })).statusCode).toBe(400);
      expect((await start({ uploadId, sourceServerId: 'nor-this' })).statusCode).toBe(400);
      expect(enqueueJellystatImport).not.toHaveBeenCalled();
      expect(await waitingJellystatUpload(uploadId)).toContain(uploadId);
    });

    it('imports at once and removes the upload when there is no queue', async () => {
      app = await buildTestApp(ownerUser);

      const response = await start({ uploadId: await upload(), movedServer: true });

      expect(response.json()).toMatchObject({ status: 'started' });
      await vi.waitFor(() => expect(importJellystatBackup).toHaveBeenCalled());
      const [, path, , , options] = vi.mocked(importJellystatBackup).mock.calls[0]!;
      expect(options).toMatchObject({ movedServer: true });
      await vi.waitFor(() => expect(existsSync(path)).toBe(false));
    });

    it('keeps the upload when an import is already running', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(enqueueJellystatImport).mockRejectedValueOnce(
        new Error(`Import already in progress for server ${serverId} (job job-js-1)`)
      );
      const uploadId = await upload();

      expect((await start({ uploadId })).statusCode).toBe(409);
      expect(await waitingJellystatUpload(uploadId)).toContain(uploadId);
    });
  });

  describe('GET /import/jellystat/active/:serverId', () => {
    it('says an import held for the first library sync waits for the running sync', async () => {
      app = await buildTestApp(ownerUser);
      const serverId = randomUUID();
      vi.mocked(getActiveJellystatImportForServer).mockResolvedValueOnce('job-js-held');
      vi.mocked(getJellystatImportStatus).mockResolvedValueOnce({
        jobId: 'job-js-held',
        state: 'delayed',
        held: true,
        progress: 0,
      });
      vi.mocked(getLibrarySyncStatus).mockResolvedValueOnce({
        isActive: true,
        progress: 65,
        jobId: 'sync-1',
      });

      const response = await app.inject({ url: `/import/jellystat/active/${serverId}` });

      expect(response.json()).toMatchObject({
        active: true,
        jobId: 'job-js-held',
        waiting: {
          state: 'waitingForLibrarySync',
          librarySync: { state: 'running', progress: 65 },
        },
      });
      expect(getActiveJellystatImportForServer).toHaveBeenCalledWith(serverId);
    });

    it('reports a running import as not waiting', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getActiveJellystatImportForServer).mockResolvedValueOnce('job-js-1');
      vi.mocked(getJellystatImportStatus).mockResolvedValueOnce({
        jobId: 'job-js-1',
        state: 'active',
        held: true,
        progress: 20,
      });

      const response = await app.inject({ url: `/import/jellystat/active/${randomUUID()}` });

      expect(response.json()).toMatchObject({ active: true, state: 'active', waiting: null });
    });
  });

  describe('POST /import/server-history', () => {
    const serverId = randomUUID();

    it.each([
      ['tofa', 'tofa'],
      ['Silo', 'silo'],
    ] as const)("queues a %s server's own history import", async (_name, type) => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ id: serverId, type, historicalAt: null }]);
      vi.mocked(enqueueServerHistoryImport).mockResolvedValueOnce('job-history-1');

      const response = await app.inject({
        method: 'POST',
        url: '/import/server-history',
        payload: { serverId },
      });

      expect(response.json()).toMatchObject({ status: 'queued', jobId: 'job-history-1' });
      expect(enqueueServerHistoryImport).toHaveBeenCalledExactlyOnceWith(
        serverId,
        type,
        ownerUser.userId
      );
    });

    it('refuses a server that keeps no history of its own', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ id: serverId, type: 'plex', historicalAt: null }]);

      const response = await app.inject({
        method: 'POST',
        url: '/import/server-history',
        payload: { serverId },
      });

      expect(response.statusCode).toBe(400);
      expect(enqueueServerHistoryImport).not.toHaveBeenCalled();
    });
  });

  describe('GET /import/server-history/active/:serverId', () => {
    const serverId = randomUUID();
    const result = {
      success: true as const,
      imported: 9,
      skipped: 3,
      duplicates: 3,
      errors: 0,
      departedAccounts: 0,
      message: 'Import complete: 9 imported, 3 already in Tracearr',
    };

    beforeEach(() => {
      mockDbSelectLimit([{ type: 'tofa' }]);
    });

    it('answers no import for a server that keeps no history of its own', async () => {
      app = await buildTestApp(ownerUser);
      mockDbSelectLimit([{ type: 'plex' }]);

      const response = await app.inject({ url: `/import/server-history/active/${serverId}` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ active: false, latest: null });
      expect(getLatestImport).not.toHaveBeenCalled();
    });

    it('says the held backfill waits for the library sync running for the server', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getActiveServerHistoryImport).mockResolvedValueOnce('held-import-1');
      vi.mocked(getImportStatus).mockResolvedValueOnce({
        jobId: 'held-import-1',
        state: 'delayed',
        held: true,
        progress: 0,
      });
      vi.mocked(getLatestImport).mockResolvedValueOnce({
        held: true,
        state: 'delayed',
        progress: null,
        result: null,
        failedReason: null,
        finishedAt: null,
        attemptsMade: 0,
        attempts: 3,
      });
      vi.mocked(getLibrarySyncStatus).mockResolvedValueOnce({
        isActive: true,
        progress: 40,
        jobId: 'sync-1',
      });

      const response = await app.inject({ url: `/import/server-history/active/${serverId}` });

      expect(response.json()).toMatchObject({
        active: true,
        jobId: 'held-import-1',
        latest: {
          state: 'waitingForLibrarySync',
          librarySync: { state: 'running', progress: 40 },
        },
      });
    });

    it('reports a finished import as complete by its result, whatever progress it last wrote', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getLatestImport).mockResolvedValueOnce({
        held: false,
        state: 'completed',
        progress: {
          serverId,
          status: 'processing',
          fetchedRecords: 12,
          processedRecords: 10,
          importedRecords: 7,
          skippedRecords: 3,
          duplicateRecords: 3,
          unknownUserRecords: 0,
          activeRecords: 0,
          errorRecords: 0,
          message: 'Processing: 10 plays',
        },
        result,
        failedReason: null,
        finishedAt: 1_763_100_000_000,
        attemptsMade: 1,
        attempts: 3,
      });

      const response = await app.inject({ url: `/import/server-history/active/${serverId}` });

      expect(response.json()).toEqual({
        active: false,
        latest: { state: 'complete', result, finishedAt: 1_763_100_000_000 },
      });
      expect(getLatestImport).toHaveBeenCalledWith('tofa', serverId);
    });
  });

  describe('latest import status', () => {
    const serverId = randomUUID();
    const kept = {
      held: false,
      progress: null,
      result: null,
      failedReason: null,
      finishedAt: null,
      attemptsMade: 0,
      attempts: 3,
    };
    const progress = {
      serverId,
      status: 'processing' as const,
      fetchedRecords: 12,
      processedRecords: 10,
      importedRecords: 7,
      skippedRecords: 3,
      duplicateRecords: 3,
      unknownUserRecords: 0,
      activeRecords: 0,
      errorRecords: 0,
      message: 'Processing: 10 plays',
    };

    beforeEach(() => {
      mockDbSelectLimit([{ type: 'tofa' }]);
    });

    it.each([
      ['tautulli', 'tautulli'],
      ['jellystat', 'jellystat'],
      ['playback-reporting', 'playback-reporting'],
      ['server-history', 'tofa'],
    ] as const)('answers the %s route in its latest field', async (path, type) => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getLatestImport).mockResolvedValueOnce({ ...kept, state: 'waiting' });

      const response = await app.inject({ url: `/import/${path}/active/${serverId}` });

      expect(response.json()).toEqual({ active: false, latest: { state: 'queued' } });
      expect(getLatestImport).toHaveBeenCalledWith(type, serverId);
    });

    it.each([
      [
        'held for the first library sync',
        { ...kept, state: 'delayed', held: true },
        { state: 'waitingForLibrarySync', librarySync: null },
      ],
      ['queued', { ...kept, state: 'prioritized' }, { state: 'queued' }],
      ['running', { ...kept, state: 'active', progress }, { state: 'running', progress }],
      [
        'waiting out a retry',
        { ...kept, state: 'delayed', attemptsMade: 1, failedReason: 'connect ECONNREFUSED' },
        { state: 'retrying', attempt: 1, attempts: 3, reason: 'connect ECONNREFUSED' },
      ],
      [
        'failed',
        { ...kept, state: 'failed', attemptsMade: 1, failedReason: 'Tautulli is not configured' },
        { state: 'failed', reason: 'Tautulli is not configured' },
      ],
      [
        'completed with a failure stored as its result',
        { ...kept, state: 'completed', failedReason: 'Import failed: Plex answered 500' },
        { state: 'failed', reason: 'Import failed: Plex answered 500' },
      ],
    ])('says an import %s is so', async (_state, latest, expected) => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getLatestImport).mockResolvedValueOnce(latest);

      const response = await app.inject({ url: `/import/tautulli/active/${serverId}` });

      expect(response.json().latest).toEqual(expected);
    });

    it('says a held Tautulli import waits for the library sync queued for the server', async () => {
      app = await buildTestApp(ownerUser);
      vi.mocked(getActiveImportForServer).mockResolvedValueOnce('job-tt-held');
      vi.mocked(getImportStatus).mockResolvedValueOnce({
        jobId: 'job-tt-held',
        state: 'delayed',
        held: true,
        progress: 0,
      });
      vi.mocked(getLibrarySyncStatus).mockResolvedValueOnce({ isActive: false, jobId: 'sync-1' });

      const response = await app.inject({ url: `/import/tautulli/active/${serverId}` });

      expect(response.json()).toMatchObject({
        active: true,
        jobId: 'job-tt-held',
        waiting: {
          state: 'waitingForLibrarySync',
          librarySync: { state: 'queued', progress: null },
        },
      });
    });
  });
});
