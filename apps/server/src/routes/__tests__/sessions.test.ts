/**
 * Session routes tests
 *
 * Tests the API endpoints for session queries:
 * - GET /sessions - List historical sessions with filters
 * - GET /sessions/active - Get currently active streams
 * - GET /sessions/:id - Get a specific session
 * - GET /sessions/history/aggregates - Totals over the filtered history
 * - GET /sessions/filter-options - Dropdown values, cached per window
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import type { AuthUser } from '@tracearr/shared';
import { createMockActiveSession } from '../../test/fixtures.js';
import { PROFILE_TEST_SERVERS, queryChain, renderSql } from '../../test/helpers.js';

// Mock the database module before importing routes
vi.mock('../../db/client.js', () => ({
  db: {
    select: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
}));

// Mock cache service - need to provide getAllActiveSessions for /active endpoint
const mockGetAllActiveSessions = vi.fn().mockResolvedValue([]);
const mockGetFilterOptions = vi.fn().mockResolvedValue(null);
vi.mock('../../services/cache.js', () => ({
  getCacheService: vi.fn(() => ({
    getAllActiveSessions: mockGetAllActiveSessions,
    getSessionById: vi.fn().mockResolvedValue(null),
    getFilterOptions: mockGetFilterOptions,
    setFilterOptions: vi.fn(),
  })),
}));

vi.mock('../../services/termination.js', () => ({
  terminateSession: vi.fn(),
}));

vi.mock('../../jobs/poller/database.js', async (importOriginal) =>
  (await import('../../test/helpers.js')).withProfileTestServerTypes(importOriginal)
);

// Import the mocked db and the routes
import { db } from '../../db/client.js';
import { terminateSession } from '../../services/termination.js';
import { sessionRoutes } from '../sessions/index.js';
import { permissionGuard } from '../../lib/scope.js';

const { plex: PLEX_SERVER } = PROFILE_TEST_SERVERS;

/**
 * Build a test Fastify instance with mocked auth and redis
 */
async function buildTestApp(
  authUser: AuthUser,
  redisMock?: { get: ReturnType<typeof vi.fn>; setex?: ReturnType<typeof vi.fn> }
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(sensible);

  // Mock the authenticate decorator
  app.decorate('authenticate', async (request: any) => {
    request.user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('requireOwner', async (request: any, reply: any) => {
    request.user = authUser;
    if (authUser.role !== 'owner') return reply.forbidden('Owner access required');
  });

  // Mock Redis (cast to never for test mock)
  app.decorate(
    'redis',
    (redisMock ?? { get: vi.fn().mockResolvedValue(null), setex: vi.fn() }) as never
  );

  await app.register(sessionRoutes, { prefix: '/sessions' });

  return app;
}

function createOwnerUser(serverIds?: string[]): AuthUser {
  return {
    userId: randomUUID(),
    username: 'owner',
    role: 'owner',
    serverIds: serverIds ?? [randomUUID()],
  };
}

function createAdminUser(serverIds?: string[]): AuthUser {
  return {
    userId: randomUUID(),
    username: 'admin',
    role: 'admin',
    serverIds: serverIds ?? [randomUUID()],
  };
}

describe('Session Routes', () => {
  let app: FastifyInstance;
  let mockDb: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb = db as any;
    mockDb.transaction.mockImplementation(async (run: (tx: unknown) => unknown) => run(mockDb));
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('GET /sessions', () => {
    it('should return paginated sessions for owner', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const mockSessionRows = [
        {
          id: randomUUID(),
          started_at: new Date(),
          last_started_at: new Date(),
          stopped_at: new Date(),
          duration_ms: '3600000',
          paused_duration_ms: '0',
          progress_ms: 3600000,
          segment_count: '1',
          watched: true,
          state: 'stopped',
          server_id: ownerUser.serverIds[0],
          server_name: 'Test Server',
          server_type: 'plex',
          server_user_id: randomUUID(),
          username: 'testuser',
          user_thumb: null,
          session_key: 'session-1',
          media_type: 'movie',
          media_title: 'Test Movie',
          grandparent_title: null,
          season_number: null,
          episode_number: null,
          year: 2024,
          thumb_path: '/thumb',
          reference_id: null,
          ip_address: '192.168.1.1',
          geo_city: 'NYC',
          geo_region: 'NY',
          geo_country: 'US',
          geo_lat: 40.7,
          geo_lon: -74.0,
          player_name: 'Chrome',
          device_id: 'dev-1',
          product: 'Plex Web',
          device: 'Chrome',
          platform: 'Chrome',
          quality: '1080p',
          is_transcode: false,
          bitrate: 20000,
        },
      ];

      // Mock the main query
      mockDb.execute.mockResolvedValueOnce({ rows: mockSessionRows });
      // Mock the count query
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 1 }] });

      const response = await app.inject({
        method: 'GET',
        url: '/sessions',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.page).toBe(1);
      expect(body.total).toBe(1);
    });

    it('should filter by serverUserId', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockDb.execute.mockResolvedValueOnce({ rows: [] });
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 0 }] });

      const serverUserId = randomUUID();
      const response = await app.inject({
        method: 'GET',
        url: `/sessions?serverUserId=${serverUserId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(0);
    });

    it('should filter by mediaType', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockDb.execute.mockResolvedValueOnce({ rows: [] });
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 0 }] });

      const response = await app.inject({
        method: 'GET',
        url: '/sessions?mediaType=movie',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should filter by date range', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockDb.execute.mockResolvedValueOnce({ rows: [] });
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 0 }] });

      const response = await app.inject({
        method: 'GET',
        url: '/sessions?startDate=2024-01-01&endDate=2024-12-31',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should handle pagination', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockDb.execute.mockResolvedValueOnce({ rows: [] });
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 100 }] });

      const response = await app.inject({
        method: 'GET',
        url: '/sessions?page=2&pageSize=25',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.page).toBe(2);
      expect(body.pageSize).toBe(25);
      expect(body.totalPages).toBe(4);
    });

    it('returns the media ids on each row', async () => {
      app = await buildTestApp(createOwnerUser());
      const mediaId = randomUUID();
      const showMediaId = randomUUID();
      mockDb.execute.mockResolvedValueOnce({
        rows: [
          {
            id: randomUUID(),
            started_at: new Date(),
            last_started_at: new Date(),
            segment_count: '1',
            media_type: 'episode',
            media_id: mediaId,
            show_media_id: showMediaId,
          },
        ],
      });
      mockDb.execute.mockResolvedValueOnce({ rows: [{ count: 1 }] });

      const response = await app.inject({ method: 'GET', url: '/sessions' });

      const { sql: query } = renderSql(mockDb.execute.mock.calls[0][0] as SQL);
      expect(query).toContain('s.media_id,');
      expect(query).toContain('s.show_media_id,');
      const [row] = JSON.parse(response.body).data;
      expect(row.mediaId).toBe(mediaId);
      expect(row.showMediaId).toBe(showMediaId);
    });

    it('should reject invalid query parameters', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions?page=-1',
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /sessions/:id/terminate', () => {
    it('answers 409 when the stream sits on a historical server', async () => {
      const owner = createOwnerUser();
      const app = await buildTestApp(owner);
      const sessionId = randomUUID();
      const serverId = owner.serverIds[0] ?? randomUUID();
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        limit: vi
          .fn()
          .mockResolvedValue([
            { id: sessionId, serverId, serverUserId: randomUUID(), state: 'playing' },
          ]),
      } as never);
      vi.mocked(terminateSession).mockResolvedValue({
        success: false,
        terminationLogId: 'log-h',
        error: 'Server is historical',
        outcome: 'server_historical',
      });

      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${sessionId}/terminate`,
        payload: { reason: 'test' },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().message).toBe('Resume this server to end its streams');
      await app.close();
    });
  });

  describe('GET /sessions/active', () => {
    it('should return active sessions from cache', async () => {
      const serverId = randomUUID();
      const ownerUser = createOwnerUser([serverId]);
      const activeSessions = [createMockActiveSession({ serverId })];

      // Mock the cache service response
      mockGetAllActiveSessions.mockResolvedValueOnce(activeSessions);

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/active',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(mockGetAllActiveSessions).toHaveBeenCalled();
    });

    it('should return empty array when cache is empty', async () => {
      const ownerUser = createOwnerUser();

      // Mock empty cache
      mockGetAllActiveSessions.mockResolvedValueOnce([]);

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/active',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(0);
    });

    it('should filter sessions by user serverIds', async () => {
      const serverId1 = randomUUID();
      const serverId2 = randomUUID();
      const adminUser = createAdminUser([serverId1]);

      const activeSessions = [
        createMockActiveSession({ serverId: serverId1 }),
        createMockActiveSession({ serverId: serverId2 }),
      ];

      // Mock the cache service response
      mockGetAllActiveSessions.mockResolvedValueOnce(activeSessions);

      app = await buildTestApp(adminUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/active',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].serverId).toBe(serverId1);
    });

    it('should handle invalid JSON in cache', async () => {
      const ownerUser = createOwnerUser();

      // getAllActiveSessions handles parsing internally, so this just tests empty
      mockGetAllActiveSessions.mockResolvedValueOnce([]);

      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/active',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(0);
    });

    it('gives the owner only their own streams with self, and every stream without', async () => {
      const ownAccount = randomUUID();
      const streams = [
        createMockActiveSession({ serverUserId: ownAccount }),
        createMockActiveSession(),
      ];
      mockGetAllActiveSessions.mockResolvedValueOnce(streams).mockResolvedValueOnce(streams);
      vi.mocked(db.select).mockReturnValue(
        queryChain(vi.fn, [{ id: ownAccount, serverId: randomUUID() }])
      );
      app = await buildTestApp(createOwnerUser());

      const self = (await app.inject({ url: '/sessions/active?self=true' })).json();
      const all = (await app.inject({ url: '/sessions/active' })).json();

      expect(self.data.map((s: { serverUserId: string }) => s.serverUserId)).toEqual([ownAccount]);
      expect(self).not.toHaveProperty('othersActive');
      expect(all.data).toHaveLength(2);
      expect(all).not.toHaveProperty('othersActive');
    });
  });

  describe('GET /sessions/:id', () => {
    beforeEach(() => {
      mockDb.execute.mockResolvedValue({
        rows: [{ last_started_at: new Date(), segment_count: '1', state: 'stopped' }],
      });
    });

    it('should return session from cache if active', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      const ownerUser = createOwnerUser([serverId]);

      const activeSession = createMockActiveSession({ id: sessionId, serverId });

      const redisMock = {
        get: vi.fn().mockResolvedValue(JSON.stringify(activeSession)),
      };

      app = await buildTestApp(ownerUser, redisMock);

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${sessionId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.id).toBe(sessionId);
      expect(body.user.username).toBe(activeSession.user.username);
      expect(body.server.name).toBe(activeSession.server.name);
    });

    it('should return session from database if not in cache', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      const ownerUser = createOwnerUser([serverId]);

      const redisMock = {
        get: vi.fn().mockResolvedValue(null),
      };

      app = await buildTestApp(ownerUser, redisMock);

      const dbSession = {
        id: sessionId,
        serverId,
        serverName: 'Test Server',
        serverType: 'plex',
        serverUserId: randomUUID(),
        username: 'testuser',
        userThumb: null,
        identityName: null,
        sessionKey: 'session-1',
        state: 'stopped',
        mediaType: 'movie',
        mediaTitle: 'Test Movie',
        grandparentTitle: null,
        seasonNumber: null,
        episodeNumber: null,
        year: 2024,
        thumbPath: '/thumb',
        startedAt: new Date(),
        stoppedAt: new Date(),
        durationMs: 3600000,
        progressMs: 3600000,
        totalDurationMs: 7200000,
        lastPausedAt: null,
        pausedDurationMs: 0,
        referenceId: null,
        watched: true,
        ipAddress: '192.168.1.1',
        geoCity: 'NYC',
        geoRegion: 'NY',
        geoCountry: 'US',
        geoLat: 40.7,
        geoLon: -74.0,
        playerName: 'Chrome',
        deviceId: 'dev-1',
        product: 'Plex Web',
        device: 'Chrome',
        platform: 'Chrome',
        quality: '1080p',
        isTranscode: false,
        videoDecision: 'directplay',
        audioDecision: 'directplay',
        bitrate: 20000,
      };

      mockDb.select.mockReturnValue(queryChain(vi.fn, [dbSession]));

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${sessionId}`,
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.id).toBe(sessionId);
    });

    it('returns the media ids for a finished session', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      const mediaId = randomUUID();
      const showMediaId = randomUUID();
      app = await buildTestApp(createOwnerUser([serverId]));

      mockDb.select.mockReturnValue(
        queryChain(vi.fn, [{ id: sessionId, serverId, mediaType: 'episode', mediaId, showMediaId }])
      );

      const response = await app.inject({ method: 'GET', url: `/sessions/${sessionId}` });

      expect(mockDb.select.mock.calls[0][0]).toMatchObject({
        mediaId: expect.anything(),
        showMediaId: expect.anything(),
      });
      const body = JSON.parse(response.body);
      expect(body.mediaId).toBe(mediaId);
      expect(body.showMediaId).toBe(showMediaId);
    });

    it('answers 404 when the session is deleted while its play is read', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      app = await buildTestApp(createOwnerUser([serverId]));
      mockDb.select.mockReturnValue(queryChain(vi.fn, [{ id: sessionId, serverId }]));
      mockDb.execute.mockResolvedValue({ rows: [] });

      const response = await app.inject({ method: 'GET', url: `/sessions/${sessionId}` });

      expect(response.statusCode).toBe(404);
    });

    it('should return 404 for non-existent session', async () => {
      const ownerUser = createOwnerUser();
      const redisMock = {
        get: vi.fn().mockResolvedValue(null),
      };

      app = await buildTestApp(ownerUser, redisMock);

      mockDb.select.mockReturnValue(queryChain(vi.fn, []));

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${randomUUID()}`,
      });

      expect(response.statusCode).toBe(404);
    });

    it('should return 400 for invalid UUID', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/not-a-uuid',
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 403 when user lacks access to session server', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      const differentServerId = randomUUID();
      const adminUser = createAdminUser([differentServerId]);

      const redisMock = {
        get: vi.fn().mockResolvedValue(null),
      };

      app = await buildTestApp(adminUser, redisMock);

      const dbSession = {
        id: sessionId,
        serverId,
        serverName: 'Test Server',
        serverType: 'plex',
        serverUserId: randomUUID(),
        username: 'testuser',
        userThumb: null,
        identityName: null,
        sessionKey: 'session-1',
        state: 'stopped',
        mediaType: 'movie',
        mediaTitle: 'Test Movie',
        grandparentTitle: null,
        seasonNumber: null,
        episodeNumber: null,
        year: 2024,
        thumbPath: '/thumb',
        startedAt: new Date(),
        stoppedAt: new Date(),
        durationMs: 3600000,
        progressMs: 3600000,
        totalDurationMs: 7200000,
        lastPausedAt: null,
        pausedDurationMs: 0,
        referenceId: null,
        watched: true,
        ipAddress: '192.168.1.1',
        geoCity: 'NYC',
        geoRegion: 'NY',
        geoCountry: 'US',
        geoLat: 40.7,
        geoLon: -74.0,
        playerName: 'Chrome',
        deviceId: 'dev-1',
        product: 'Plex Web',
        device: 'Chrome',
        platform: 'Chrome',
        quality: '1080p',
        isTranscode: false,
        videoDecision: 'directplay',
        audioDecision: 'directplay',
        bitrate: 20000,
      };

      mockDb.select.mockReturnValue(queryChain(vi.fn, [dbSession]));

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${sessionId}`,
      });

      expect(response.statusCode).toBe(403);
    });

    it('should deny access to cached session from wrong server', async () => {
      const serverId = randomUUID();
      const sessionId = randomUUID();
      const differentServerId = randomUUID();
      const adminUser = createAdminUser([differentServerId]);

      const activeSession = createMockActiveSession({ id: sessionId, serverId });

      const redisMock = {
        get: vi.fn().mockResolvedValue(JSON.stringify(activeSession)),
      };

      app = await buildTestApp(adminUser, redisMock);

      // Should fall through to DB since server access denied
      mockDb.select.mockReturnValue(queryChain(vi.fn, []));

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${sessionId}`,
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('GET /sessions/history', () => {
    function createMockHistoryRow(overrides: Record<string, unknown> = {}) {
      const startedAt = overrides.started_at ?? new Date();
      return {
        id: randomUUID(),
        last_started_at: startedAt,
        started_at: startedAt,
        stopped_at: new Date(),
        duration_ms: '3600000',
        paused_duration_ms: '0',
        progress_ms: 3600000,
        total_duration_ms: 7200000,
        segment_count: '1',
        segments: null,
        watched: true,
        state: 'stopped',
        server_id: randomUUID(),
        server_name: 'Test Server',
        server_type: 'plex',
        server_user_id: randomUUID(),
        username: 'testuser',
        user_thumb: null,
        identity_name: null,
        session_key: 'session-1',
        media_type: 'movie',
        media_title: 'Test Movie',
        grandparent_title: null,
        season_number: null,
        episode_number: null,
        year: 2024,
        artist_name: null,
        album_name: null,
        thumb_path: null,
        reference_id: null,
        ip_address: '192.168.1.1',
        geo_city: null,
        geo_region: null,
        geo_country: null,
        geo_continent: null,
        geo_postal: null,
        geo_lat: null,
        geo_lon: null,
        geo_asn_number: null,
        geo_asn_organization: null,
        player_name: null,
        device_id: null,
        product: null,
        device: null,
        platform: null,
        quality: null,
        is_transcode: false,
        video_decision: null,
        audio_decision: null,
        bitrate: null,
        source_video_codec: null,
        source_audio_codec: null,
        source_audio_channels: null,
        source_video_width: null,
        source_video_height: null,
        source_video_details: null,
        source_audio_details: null,
        stream_video_codec: null,
        stream_audio_codec: null,
        stream_video_details: null,
        stream_audio_details: null,
        transcode_info: null,
        subtitle_info: null,
        page_candidate_count: 1,
        ...overrides,
      };
    }

    /** Answers a started-at page's statements in order: the setting, the page ids, the rows. */
    function mockStartedAtPage(rows: ReturnType<typeof createMockHistoryRow>[]) {
      mockDb.execute.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
        rows: rows.map((row) => ({
          play_id: row.id,
          started_utc: (row.started_at as Date).toISOString(),
          last_started_utc: (row.last_started_at as Date).toISOString(),
        })),
      });
      if (rows.length > 0) mockDb.execute.mockResolvedValueOnce({ rows });
    }

    const sentSql = (call: number) => renderSql(mockDb.execute.mock.calls[call][0] as SQL);

    it('reads the started-at page ids in a transaction with chunkwise aggregation off, then the rows', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const playId = randomUUID();
      const startedAt = new Date('2024-06-01T12:00:00Z');

      mockStartedAtPage([createMockHistoryRow({ id: playId, started_at: startedAt })]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe(playId);
      expect(body.hasMore).toBe(false);
      expect(body.nextCursor).toBeUndefined();
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockDb.execute).toHaveBeenCalledTimes(3);
      expect(sentSql(0).sql).toContain(
        "set_config(name, 'off', true) FROM pg_settings WHERE name = 'timescaledb.enable_chunkwise_aggregation'"
      );
      expect(sentSql(1).sql).not.toContain('ROW_NUMBER');
    });

    it.each(['durationMs', 'mediaTitle'])(
      'reads a %s page in one statement outside a transaction',
      async (orderBy) => {
        app = await buildTestApp(createOwnerUser());
        mockDb.execute.mockResolvedValueOnce({ rows: [createMockHistoryRow({ sort_key: 1 })] });

        const response = await app.inject({
          method: 'GET',
          url: `/sessions/history?orderBy=${orderBy}`,
        });

        expect(response.statusCode).toBe(200);
        expect(mockDb.transaction).not.toHaveBeenCalled();
        expect(mockDb.execute).toHaveBeenCalledTimes(1);
        expect(sentSql(0).sql).toContain('ROW_NUMBER() OVER');
      }
    );

    it("bounds the started-at join-back by the page's own starts", async () => {
      app = await buildTestApp(createOwnerUser());
      const newer = new Date('2024-06-02T00:00:00Z');
      const older = new Date('2024-06-01T00:00:00Z');
      const latest = new Date('2024-06-03T00:00:00Z');
      mockStartedAtPage([
        createMockHistoryRow({ started_at: newer }),
        createMockHistoryRow({ started_at: older, last_started_at: latest }),
      ]);

      await app.inject({ method: 'GET', url: '/sessions/history' });

      const { sql: query, params } = sentSql(2);
      expect(query).toContain(
        'COALESCE(s.reference_id, s.id) IN (SELECT play_id FROM history_page_ids)'
      );
      expect(query).not.toContain('SELECT MIN(started_at)');
      const ranges = [
        ...query.matchAll(
          /AND s\.started_at >= \$(\d+)::timestamptz\s+AND s\.started_at <= \$(\d+)::timestamptz/g
        ),
      ].map((m) => [params[Number(m[1]) - 1], params[Number(m[2]) - 1]]);
      // The aggregation's bounds, then the first-segment join's.
      expect(ranges).toEqual([
        [older.toISOString(), latest.toISOString()],
        [older.toISOString(), newer.toISOString()],
      ]);
      expect(query).toContain('s2.started_at <= gs.last_started_at');
      expect(query).toContain('ORDER BY s2.started_at, s2.id');
    });

    it('scopes the sorted join-back to the page-id CTE and time-bounds it by the page minimum', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockDb.execute.mockResolvedValueOnce({ rows: [createMockHistoryRow()] });

      await app.inject({ method: 'GET', url: '/sessions/history?pageSize=1&orderBy=durationMs' });

      const { sql: query } = renderSql(mockDb.execute.mock.calls[0][0] as SQL);
      expect(query).toContain('history_page AS MATERIALIZED');
      expect(query).toContain('history_page_ids AS MATERIALIZED');
      expect(query).toContain(
        'COALESCE(s.reference_id, s.id) IN (SELECT play_id FROM history_page_ids)'
      );
      expect(query).toContain('s.started_at >= (SELECT MIN(started_at) FROM history_page_ids)');
      expect(query).toContain(
        's.started_at <= (SELECT MAX(last_started_at) FROM history_page_ids)'
      );
      expect(query).toContain('s.started_at = gs.started_at');
    });

    it.each([
      ['startedAt', 2],
      ['durationMs', 0],
    ])(
      'repeats the date window on the %s join-back and the segment lookup',
      async (orderBy, rowsCall) => {
        app = await buildTestApp(createOwnerUser());
        if (orderBy === 'startedAt') mockStartedAtPage([createMockHistoryRow()]);
        else mockDb.execute.mockResolvedValueOnce({ rows: [createMockHistoryRow()] });
        const startDate = '2026-09-24T01:45:32.427Z';

        await app.inject({
          method: 'GET',
          url: `/sessions/history?orderBy=${orderBy}&startDate=${startDate}`,
        });

        const { sql: query, params } = sentSql(rowsCall);
        const head =
          /s\.started_at <= (?:\(SELECT MAX\(started_at\) FROM history_page_ids\)|\$\d+::timestamptz)\s+AND s\.started_at >= \$(\d+)/.exec(
            query
          );
        const segment = /AND s2\.started_at >= \$(\d+)::timestamptz - INTERVAL '30 days'/.exec(
          query
        );
        expect(params[Number(head?.[1]) - 1]).toEqual(new Date(startDate));
        expect(params[Number(segment?.[1]) - 1]).toEqual(new Date(startDate));
      }
    );

    it('leaves trailers out when no media type is picked', async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([]);

      await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(sentSql(1).sql).toContain("media_type <> 'trailer'");
    });

    it('returns trailers when the trailer type is picked', async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([]);

      await app.inject({ method: 'GET', url: '/sessions/history?mediaTypes=trailer' });

      expect(sentSql(1).sql).not.toContain("media_type <> 'trailer'");
    });

    it('skips the rows statement when no plays match', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockStartedAtPage([]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data).toEqual([]);
      expect(body.hasMore).toBe(false);
      expect(mockDb.execute).toHaveBeenCalledTimes(2);
    });

    it('paginates a reference chain straddling the cursor without splitting or duplicating it', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const playX = randomUUID();
      const playXStart = new Date('2024-06-10T00:00:00Z');
      const playXLastStart = new Date('2024-06-11T00:00:00Z');
      const playY = randomUUID();
      const playYStart = new Date('2024-05-01T00:00:00Z');

      mockStartedAtPage([
        createMockHistoryRow({
          id: playX,
          started_at: playXStart,
          last_started_at: playXLastStart,
          segment_count: '2',
          page_candidate_count: 2,
        }),
      ]);

      const page1 = await app.inject({ method: 'GET', url: '/sessions/history?pageSize=1' });
      const page1Body = JSON.parse(page1.body);
      expect(page1Body.data.map((row: { id: string }) => row.id)).toEqual([playX]);
      expect(page1Body.hasMore).toBe(true);
      expect(page1Body.data[0].startedAt).toBe(playXStart.toISOString());
      expect(page1Body.data[0].lastStartedAt).toBe(playXLastStart.toISOString());
      expect(page1Body.nextCursor).toBe(`${playXLastStart.getTime()}_${playX}`);

      mockStartedAtPage([
        createMockHistoryRow({
          id: playY,
          started_at: playYStart,
          segment_count: '2',
          page_candidate_count: 1,
        }),
      ]);

      const page2 = await app.inject({
        method: 'GET',
        url: `/sessions/history?pageSize=1&cursor=${page1Body.nextCursor}`,
      });
      const page2Body = JSON.parse(page2.body);
      expect(page2Body.data.map((row: { id: string }) => row.id)).toEqual([playY]);
      expect(page2Body.data[0].segmentCount).toBe(2);
      expect(page2Body.hasMore).toBe(false);

      const page1Ids = page1Body.data.map((row: { id: string }) => row.id);
      const page2Ids = page2Body.data.map((row: { id: string }) => row.id);
      expect(page1Ids.some((id: string) => page2Ids.includes(id))).toBe(false);
      expect(mockDb.execute).toHaveBeenCalledTimes(6);
    });

    it('aggregates every segment of a chain across a 45-day resume gap', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const playId = randomUUID();
      const earliestSegment = new Date('2024-01-01T00:00:00Z');
      const latestSegment = new Date('2024-02-15T00:00:00Z');

      mockStartedAtPage([
        createMockHistoryRow({
          id: playId,
          started_at: earliestSegment,
          stopped_at: latestSegment,
          segment_count: '2',
          duration_ms: '7200000',
        }),
      ]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data[0].segmentCount).toBe(2);
      expect(body.data[0].durationMs).toBe(7200000);

      const { sql: query, params } = sentSql(2);
      expect(query.slice(0, query.indexOf('LEFT JOIN LATERAL'))).not.toContain('30 days');
      expect(params).toContain(earliestSegment.toISOString());
    });

    it('omits nextCursor when the page is not full', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const playId = randomUUID();
      const startedAt = new Date();

      mockStartedAtPage([
        createMockHistoryRow({ id: playId, started_at: startedAt, page_candidate_count: 1 }),
      ]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history?pageSize=50' });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.hasMore).toBe(false);
      expect(body.nextCursor).toBeUndefined();
    });

    it('rejects invalid query parameters', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/history?pageSize=0',
      });

      expect(response.statusCode).toBe(400);
    });

    it('rejects a profile id that is not a uuid before running any query', async () => {
      app = await buildTestApp(createOwnerUser());

      const response = await app.inject({
        method: 'GET',
        url: `/sessions/history?profileIds=${randomUUID()},abc`,
      });

      expect(response.statusCode).toBe(400);
      expect(mockDb.execute).not.toHaveBeenCalled();
    });

    it('rejects a malformed cursor before running any query', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/history?cursor=not-a-number_abc',
      });

      expect(response.statusCode).toBe(400);
      expect(mockDb.execute).not.toHaveBeenCalled();
    });

    it('rejects a cursor whose id is not a uuid', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const response = await app.inject({
        method: 'GET',
        url: '/sessions/history?cursor=1717027200000_not-a-real-uuid-garbage',
      });

      expect(response.statusCode).toBe(400);
      expect(mockDb.execute).not.toHaveBeenCalled();
    });

    it('breaks ties on play id in every ORDER BY', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      mockStartedAtPage([createMockHistoryRow()]);

      await app.inject({ method: 'GET', url: '/sessions/history' });

      const normalized = (call: number) => sentSql(call).sql.replace(/\s+/g, ' ');
      expect(normalized(1)).toContain(
        'MAX(s.started_at) DESC, COALESCE(s.reference_id, s.id)::text DESC'
      );
      expect(normalized(1)).toContain('ORDER BY last_started_at DESC, play_id::text DESC');
      expect(normalized(2)).toContain('JOIN history_page_ids hp ON hp.play_id = gs.play_id');
      expect(normalized(2)).toContain('ORDER BY hp.rn');
    });

    it('paginates two plays with an identical started_at without duplicating or dropping either', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);

      const tiedTime = new Date('2024-06-10T00:00:00Z');
      const [firstId, secondId] = [randomUUID(), randomUUID()].sort().reverse();

      mockStartedAtPage([
        createMockHistoryRow({ id: firstId, started_at: tiedTime, page_candidate_count: 2 }),
      ]);

      const page1 = await app.inject({ method: 'GET', url: '/sessions/history?pageSize=1' });
      const page1Body = JSON.parse(page1.body);
      expect(page1Body.data.map((row: { id: string }) => row.id)).toEqual([firstId]);
      expect(page1Body.nextCursor).toBe(`${tiedTime.getTime()}_${firstId}`);

      mockStartedAtPage([
        createMockHistoryRow({ id: secondId, started_at: tiedTime, page_candidate_count: 1 }),
      ]);

      const page2 = await app.inject({
        method: 'GET',
        url: `/sessions/history?pageSize=1&cursor=${page1Body.nextCursor}`,
      });
      const page2Body = JSON.parse(page2.body);
      expect(page2Body.data.map((row: { id: string }) => row.id)).toEqual([secondId]);
      expect(page2Body.hasMore).toBe(false);

      const { params: page2Params } = sentSql(4);
      expect(page2Params).toContain(firstId);
      expect(page2Params.some((p) => p instanceof Date && p.getTime() === tiedTime.getTime())).toBe(
        true
      );
    });

    it('filters to local sessions with the shared local definition', async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([createMockHistoryRow()]);
      mockStartedAtPage([createMockHistoryRow()]);

      await app.inject({ method: 'GET', url: '/sessions/history' });
      await app.inject({ method: 'GET', url: '/sessions/history?network=local' });

      const queryAt = (call: number) => sentSql(call).sql;
      const occurrences = (query: string) =>
        query.split('s.is_local IS TRUE OR (s.is_local IS NULL').length - 1;
      // The select list carries the fragment too; the filter adds it to both statements.
      expect(occurrences(queryAt(4)) - occurrences(queryAt(1))).toBe(1);
      expect(occurrences(queryAt(5)) - occurrences(queryAt(2))).toBe(1);
      expect(queryAt(4)).not.toContain('NOT (s.is_local');
    });

    it('filters to remote sessions with the negated local definition', async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([]);

      await app.inject({ method: 'GET', url: '/sessions/history?network=remote' });

      expect(sentSql(1).sql).toContain('NOT (s.is_local IS TRUE');
    });

    it("filters to the profiles' plays and their accounts in both statements", async () => {
      app = await buildTestApp(createOwnerUser());
      const profileId = randomUUID();
      mockStartedAtPage([createMockHistoryRow()]);

      await app.inject({ method: 'GET', url: `/sessions/history?profileIds=${profileId}` });

      for (const call of [1, 2]) {
        const { sql: query, params } = sentSql(call);
        expect(query).toMatch(
          /s\.profile_id = ANY\(\$\d+::uuid\[\]\) AND s\.server_user_id IN \(SELECT server_user_id FROM server_profiles WHERE id = ANY\(\$\d+::uuid\[\]\)\)/
        );
        expect(params).toContainEqual([profileId]);
      }
    });

    it('returns the flag on each history row', async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([
        createMockHistoryRow({ is_local: true, geo_city: 'Chicago', geo_country: 'US' }),
      ]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(JSON.parse(response.body).data[0].isLocal).toBe(true);
    });

    it('returns the media ids on each history row', async () => {
      app = await buildTestApp(createOwnerUser());
      const mediaId = randomUUID();
      const showMediaId = randomUUID();
      mockStartedAtPage([createMockHistoryRow({ media_id: mediaId, show_media_id: showMediaId })]);

      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      const { sql: query } = sentSql(2);
      expect(query).toContain('s.media_id,');
      expect(query).toContain('s.show_media_id,');
      const [row] = JSON.parse(response.body).data;
      expect(row.mediaId).toBe(mediaId);
      expect(row.showMediaId).toBe(showMediaId);
    });

    it('reads profile_id only when a server in scope has profiles', async () => {
      app = await buildTestApp(createOwnerUser());
      const rowsSql = async (url: string) => {
        mockDb.execute.mockClear();
        mockStartedAtPage([createMockHistoryRow()]);
        await app.inject({ method: 'GET', url });
        return sentSql(2).sql;
      };

      expect(await rowsSql(`/sessions/history?serverIds=${PLEX_SERVER}`)).toContain(
        'NULL::uuid AS profile_id'
      );
      expect(await rowsSql('/sessions/history')).toContain('s.profile_id,');
    });

    it("reads the page's profiles in one query, and none for a page without one", async () => {
      app = await buildTestApp(createOwnerUser());
      mockStartedAtPage([createMockHistoryRow({ profile_id: null, profile_name: null })]);
      await app.inject({ method: 'GET', url: '/sessions/history' });
      expect(mockDb.select).not.toHaveBeenCalled();

      const profileId = randomUUID();
      const stored = { profile_id: profileId, profile_name: 'Robin' };
      mockStartedAtPage([createMockHistoryRow(stored), createMockHistoryRow(stored)]);
      mockDb.select.mockReturnValue(
        queryChain(vi.fn, [
          { id: profileId, name: 'Robbie', thumbUrl: null, isPrimary: false, removedAt: null },
        ])
      );
      const response = await app.inject({ method: 'GET', url: '/sessions/history' });

      expect(mockDb.select).toHaveBeenCalledTimes(1);
      const shown = {
        profileName: 'Robbie',
        nonMainProfile: { name: 'Robbie', thumbUrl: null, removed: false },
      };
      expect(response.json().data).toEqual([
        expect.objectContaining(shown),
        expect.objectContaining(shown),
      ]);
    });
  });

  describe('GET /sessions/history/aggregates', () => {
    it('returns listen time as the track share of the same sum as watch time', async () => {
      app = await buildTestApp(createOwnerUser());
      mockDb.execute.mockResolvedValueOnce({
        rows: [
          {
            play_count: 3,
            total_watch_time_ms: '5400000',
            listen_time_ms: '1800000',
            unique_users: 1,
            unique_content: 2,
          },
        ],
      });

      const response = await app.inject({ method: 'GET', url: '/sessions/history/aggregates' });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        totalWatchTimeMs: 5400000,
        listenTimeMs: 1800000,
        playCount: 3,
        uniqueUsers: 1,
        uniqueContent: 2,
      });
      const { sql: query } = renderSql(mockDb.execute.mock.calls[0][0] as SQL);
      expect(query).toContain("SUM(duration_ms) FILTER (WHERE media_type = 'track')");
      expect(query).toContain("s.media_type <> 'trailer'");
    });

    it('sorts by play for several servers only', async () => {
      app = await buildTestApp(createOwnerUser());
      const totals = {
        play_count: 0,
        total_watch_time_ms: '0',
        listen_time_ms: '0',
        unique_users: 0,
        unique_content: 0,
      };
      mockDb.execute.mockResolvedValue({ rows: [totals] });

      const one = `serverIds=${randomUUID()}`;
      for (const query of [one, `${one}&serverIds=${randomUUID()}`, '']) {
        await app.inject({ method: 'GET', url: `/sessions/history/aggregates?${query}` });
      }

      const sorted = mockDb.execute.mock.calls.map((call: unknown[]) =>
        renderSql(call[0] as SQL).sql.includes('ORDER BY play_id')
      );
      expect(sorted).toEqual([false, true, true]);
    });

    it('serves a second visit within the same minute from the cache', async () => {
      const store = new Map<string, string>();
      app = await buildTestApp(createOwnerUser(), {
        get: vi.fn(async (key: string) => store.get(key) ?? null),
        setex: vi.fn(async (key: string, _ttl: number, value: string) => {
          store.set(key, value);
        }),
      });
      mockDb.execute.mockResolvedValueOnce({
        rows: [
          {
            play_count: 3,
            total_watch_time_ms: '5400000',
            listen_time_ms: '0',
            unique_users: 1,
            unique_content: 2,
          },
        ],
      });

      const bodies = [];
      for (const startDate of ['2026-09-24T01:45:05.120Z', '2026-09-24T01:45:41.903Z']) {
        const response = await app.inject({
          method: 'GET',
          url: `/sessions/history/aggregates?startDate=${startDate}`,
        });
        bodies.push(JSON.parse(response.body));
      }

      expect(mockDb.execute).toHaveBeenCalledTimes(1);
      expect(bodies[1]).toEqual(bodies[0]);
    });

    it('shares one cache entry between two owners asking the same question', async () => {
      const store = new Map<string, string>();
      const redisMock = {
        get: vi.fn(async (key: string) => store.get(key) ?? null),
        setex: vi.fn(async (key: string, _ttl: number, value: string) => {
          store.set(key, value);
        }),
      };
      mockDb.execute.mockResolvedValueOnce({
        rows: [
          {
            play_count: 3,
            total_watch_time_ms: '5400000',
            listen_time_ms: '0',
            unique_users: 1,
            unique_content: 2,
          },
        ],
      });

      for (const user of [createOwnerUser(), createOwnerUser()]) {
        app = await buildTestApp(user, redisMock);
        await app.inject({ method: 'GET', url: '/sessions/history/aggregates' });
        await app.close();
      }

      expect(mockDb.execute).toHaveBeenCalledTimes(1);
      expect(redisMock.setex).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /sessions/filter-options', () => {
    it('shares one cache entry between visits whose window starts within the same minute', async () => {
      const ownerUser = createOwnerUser();
      app = await buildTestApp(ownerUser);
      mockGetFilterOptions.mockResolvedValue('{}');

      for (const startDate of ['2026-09-24T01:45:05.120Z', '2026-09-24T01:45:41.903Z']) {
        await app.inject({ method: 'GET', url: `/sessions/filter-options?startDate=${startDate}` });
      }

      const [first, second] = mockGetFilterOptions.mock.calls;
      expect(first).toEqual([ownerUser.userId, expect.any(String)]);
      expect(second).toEqual(first);
    });

    it.each([
      ['History', '', ['platform', 'geo_country']],
      ['the rules builder', '?includeAllCountries=true', ['geo_country']],
    ])('counts plays only for the lists %s shows', async (_screen, query, counted) => {
      mockGetFilterOptions.mockResolvedValue(null);
      mockDb.execute.mockResolvedValue({ rows: [] });
      mockDb.select.mockImplementation(() => queryChain(vi.fn, []));
      app = await buildTestApp(createOwnerUser());

      const response = await app.inject({ method: 'GET', url: `/sessions/filter-options${query}` });

      expect(response.json()).toMatchObject({ products: [], devices: [], cities: [] });
      const text = mockDb.execute.mock.calls
        .map((call: unknown[]) => renderSql(call[0] as SQL).sql)
        .join('\n');
      const read = ['platform', 'product', 'device', 'geo_country', 'geo_city'].filter((column) =>
        new RegExp(`\\b${column}\\b`).test(text)
      );
      expect(read).toEqual(counted);
    });

    it('reads profiles only when a selected server has profiles', async () => {
      const plex = { id: randomUUID(), name: 'Plex', type: 'plex' };
      const tofa = { id: randomUUID(), name: 'tofa', type: 'tofa' };
      mockGetFilterOptions.mockResolvedValue(null);
      mockDb.execute.mockResolvedValue({ rows: [] });
      mockDb.select.mockImplementation(() => queryChain(vi.fn, [plex, tofa]));
      app = await buildTestApp(createOwnerUser([plex.id, tofa.id]));

      await app.inject({ method: 'GET', url: `/sessions/filter-options?serverIds=${plex.id}` });
      expect(mockDb.select).toHaveBeenCalledTimes(1);

      await app.inject({ method: 'GET', url: `/sessions/filter-options?serverIds=${tofa.id}` });
      expect(mockDb.select).toHaveBeenCalledTimes(3);
    });
  });
});
