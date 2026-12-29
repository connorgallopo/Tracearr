/**
 * Who may read the Devices page's numbers, and of which servers
 *
 * The read is mocked: these assert the staff gate and the servers the query is given.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { AuthUser, DeviceFormatPlays } from '@tracearr/shared';

vi.mock('../../../db/client.js', () => ({ db: { execute: vi.fn() } }));

vi.mock('../../../services/stats/deviceStats.js', () => ({
  queryDeviceFormats: vi.fn(),
  queryFormatDevices: vi.fn(),
  queryPlaybackHours: vi.fn(),
  queryTranscodingDevices: vi.fn(),
}));

import { queryDeviceFormats } from '../../../services/stats/deviceStats.js';
import { devicesRoutes } from '../devices.js';
import { permissionGuard } from '../../../lib/scope.js';

const mockFormats = vi.mocked(queryDeviceFormats);

const roku: DeviceFormatPlays = {
  platform: 'Roku',
  codec: 'hevc',
  plays: 10,
  videoTranscoded: 2,
  audioOnly: 1,
};

const user = (role: AuthUser['role'], serverIds: string[] = []): AuthUser => ({
  userId: randomUUID(),
  username: role,
  role,
  serverIds,
});

/** The server condition the read was given. */
function serverFilter() {
  const { sql, params } = new PgDialect().sqlToQuery(mockFormats.mock.calls[0]![0].serverFilter);
  return { sql: sql.trim(), params };
}

describe('GET /stats/devices/formats', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFormats.mockResolvedValue([roku]);
  });

  afterEach(async () => {
    await app.close();
  });

  async function getFormats(authUser: AuthUser, query = '') {
    app = Fastify({ logger: false });
    await app.register(sensible);
    app.decorate('authenticate', async (request: { user: AuthUser }) => {
      request.user = authUser;
    });
    app.decorate('requirePermission', permissionGuard(app));
    await app.register(devicesRoutes, { prefix: '/stats' });
    return app.inject({ method: 'GET', url: `/stats/devices/formats${query}` });
  }

  it('is behind devices:read', async () => {
    const response = await getFormats(user('member', [randomUUID()]));

    expect(response.statusCode).toBe(404);
    expect(mockFormats).not.toHaveBeenCalled();
  });

  it('reads every server for the owner when none is picked', async () => {
    const response = await getFormats(user('owner'));

    expect(response.json()).toEqual({ data: [roku] });
    expect(serverFilter()).toEqual({ sql: '', params: [] });
  });

  it('reads all picked servers together', async () => {
    const [a, b] = [randomUUID(), randomUUID()];

    const response = await getFormats(user('owner'), `?serverIds=${a}&serverIds=${b}`);

    expect(response.json()).toEqual({ data: [roku] });
    expect(mockFormats).toHaveBeenCalledTimes(1);
    expect(serverFilter().params).toEqual([a, b]);
  });

  it('refuses a serverId the admin cannot open', async () => {
    const response = await getFormats(user('admin', [randomUUID()]), `?serverId=${randomUUID()}`);

    expect(response.statusCode).toBe(403);
    expect(mockFormats).not.toHaveBeenCalled();
  });

  it('keeps an admin to their own servers, whichever are picked', async () => {
    const own = randomUUID();

    await getFormats(user('admin', [own]), `?serverIds=${own}&serverIds=${randomUUID()}`);

    expect(serverFilter().params).toEqual([own]);
  });

  it('keeps an admin to their own servers when none is picked', async () => {
    const own = randomUUID();

    await getFormats(user('admin', [own]));

    expect(serverFilter().params).toEqual([own]);
  });

  it('reads nothing for an admin without servers', async () => {
    await getFormats(user('admin'), `?serverIds=${randomUUID()}`);

    expect(serverFilter()).toEqual({ sql: 'AND false', params: [] });
  });
});
