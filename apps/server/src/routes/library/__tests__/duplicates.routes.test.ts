/**
 * Library duplicates route tests
 *
 * db.execute is mocked (this suite's convention, see catalog.routes.test.ts).
 * duplicatesGrouping.integration.test.ts proves which items make a group
 * against a real database, duplicateGroups.test.ts how a group is judged; this
 * suite covers page assembly, mirror flag attachment and caching.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import type { AuthUser, DuplicatesResponse } from '@tracearr/shared';
import { createMockRedis } from '@tracearr/test-utils/mocks';

vi.mock('../../../db/client.js', () => ({
  db: {
    execute: vi.fn(),
  },
}));

import { db } from '../../../db/client.js';
import { libraryDuplicatesRoute } from '../duplicates.js';
import { permissionGuard } from '../../../lib/scope.js';

async function buildTestApp(authUser: AuthUser): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('authenticate', async (request: { user: AuthUser }) => {
    request.user = authUser;
  });
  app.decorate('requirePermission', permissionGuard(app));
  app.decorate('redis', createMockRedis());
  await app.register(libraryDuplicatesRoute, { prefix: '/library' });
  return app;
}

function createOwnerUser(): AuthUser {
  return { userId: randomUUID(), username: 'owner', role: 'owner', serverIds: [] };
}

const SERVER_A = randomUUID();

interface GroupInput {
  groupKey: string;
  itemIds: string[];
  totalBytes?: number;
  savingsBytes?: number;
}

/** The rows the route's group query gives for two files that every item lists */
function groupRows({ groupKey, itemIds, totalBytes = 160, savingsBytes = 60 }: GroupInput) {
  return itemIds.flatMap((id) =>
    [totalBytes - savingsBytes, savingsBytes].map((size) => ({
      group_key: groupKey,
      match_by: 'id',
      id,
      media_type: 'movie',
      title: 'Some Movie',
      grandparent_title: null,
      parent_title: null,
      parent_index: null,
      item_index: null,
      size: String(size),
      res_rank: 4,
      seconds: null,
      file_path: '/movies/a.mkv',
      edition_title: null,
      title_rank: 1,
    }))
  );
}

function itemRow(
  id: string,
  fileSize: number | null = 160,
  overrides: Record<string, unknown> = {}
) {
  return {
    id,
    server_id: SERVER_A,
    server_name: 'Server',
    library_id: 'lib-1',
    library_name: 'Movies',
    title: 'Some Movie',
    year: 2023,
    media_type: 'movie',
    grandparent_title: null,
    parent_index: null,
    item_index: null,
    file_size: fileSize != null ? String(fileSize) : null,
    video_resolution: '4k',
    ...overrides,
  };
}

function versionRow(itemId: string, fileSize: number, resolution = '4k', path = '/a.mkv') {
  return {
    library_item_id: itemId,
    video_resolution: resolution,
    video_codec: 'hevc',
    file_size: String(fileSize),
    file_path: path,
  };
}

/** Queue the route's db.execute calls: films without ids, groups, then details when rows exist */
function mockQueries(opts: { groups?: unknown[]; items?: unknown[]; versions?: unknown[] }) {
  const execute = vi.mocked(db.execute);
  execute.mockResolvedValueOnce({ rows: [] } as never);
  execute.mockResolvedValueOnce({ rows: opts.groups ?? [] } as never);
  if ((opts.groups?.length ?? 0) > 0) {
    execute.mockResolvedValueOnce({ rows: opts.items ?? [] } as never);
    execute.mockResolvedValueOnce({ rows: opts.versions ?? [] } as never);
  }
}

async function requestDuplicates(app: FastifyInstance, extra = ''): Promise<DuplicatesResponse> {
  const response = await app.inject({
    method: 'GET',
    url: `/library/duplicates${extra}`,
  });
  expect(response.statusCode).toBe(200);
  return response.json<DuplicatesResponse>();
}

describe('GET /library/duplicates', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp(createOwnerUser());
    // Every mock shares one store
    await app.redis.flushall();
  });

  it('assembles page groups and flags mirrored listings (issue #958 shape)', async () => {
    const itemX = randomUUID();
    const itemY = randomUUID();
    mockQueries({
      groups: [
        ...groupRows({
          groupKey: 'imdb:movie:tt0000001',
          itemIds: [itemX, itemY],
          totalBytes: 160,
          savingsBytes: 60,
        }),
      ],
      items: [itemRow(itemX), itemRow(itemY)],
      versions: [
        versionRow(itemX, 100, '4k', '/movies/a-4k.mkv'),
        versionRow(itemX, 60, '1080p', '/movies/a-1080.mkv'),
        versionRow(itemY, 100, '4k', '/movies4k/a-4k.mkv'),
        versionRow(itemY, 60, '1080p', '/movies4k/a-1080.mkv'),
      ],
    });

    const body = await requestDuplicates(app);

    expect(body.summary.totalGroups).toBe(1);
    expect(body.summary.totalPotentialSavingsBytes).toBe(60);
    const group = body.duplicates[0]!;
    expect(group.matchKey).toBe('imdb:movie:tt0000001');
    // Two physical files, however many items list them
    expect(group.countedFiles).toBe(2);
    expect(group.totalStorageBytes).toBe(160);
    expect(group.potentialSavingsBytes).toBe(60);
    // Every file still listed; the second listing of each physical file is a mirror
    const allVersions = group.items.flatMap((item) => item.versions);
    expect(allVersions).toHaveLength(4);
    expect(allVersions.filter((v) => v.isMirror)).toHaveLength(2);
    expect(allVersions.filter((v) => !v.isMirror)).toHaveLength(2);
  });

  it('says of every file whether it counts or repeats another, also without version rows', async () => {
    // Items come in the order of their ids
    const [first, second, copy] = [randomUUID(), randomUUID(), randomUUID()].sort() as [
      string,
      string,
      string,
    ];
    mockQueries({
      groups: groupRows({ groupKey: 'imdb:movie:tt0000001', itemIds: [first, second, copy] }),
      items: [itemRow(first, 100), itemRow(second), itemRow(copy, 100)],
      versions: [versionRow(second, 60), versionRow(second, 500)],
    });

    const { items } = (await requestDuplicates(app)).duplicates[0]!;

    const itemOf = (id: string) => items.find((item) => item.id === id)!;
    const flagsOf = (id: string) =>
      itemOf(id).versions.map((v) => [v.fileSize, v.isCounted, v.isMirror ?? false]);
    expect(flagsOf(first)).toEqual([[100, true, false]]);
    expect(flagsOf(second)).toEqual([
      [60, true, false],
      [500, false, false],
    ]);
    expect(flagsOf(copy)).toEqual([[100, true, true]]);
  });

  it('shows the edition of the path in place of a release tag from the server', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const tagged = (id: string, size: number, path: string) => ({
      ...versionRow(id, size, '4k', path),
      edition_title: '[Remux-2160p][DTS-HD MA 5.1][HEVC]-ABC',
    });
    mockQueries({
      groups: groupRows({ groupKey: 'imdb:movie:tt0000001', itemIds: [first, second] }),
      items: [itemRow(first), itemRow(second)],
      versions: [tagged(first, 100, '/a {edition-Fan Cut}.mkv'), tagged(second, 60, '/a.mkv')],
    });

    const { items } = (await requestDuplicates(app)).duplicates[0]!;

    const editionOf = (id: string) =>
      items.find((item) => item.id === id)!.versions[0]!.editionTitle;
    expect([editionOf(first), editionOf(second)]).toEqual(['Fan Cut', null]);
  });

  it('returns an honest zero when the gate leaves nothing', async () => {
    mockQueries({ groups: [] });

    const body = await requestDuplicates(app);

    expect(body.summary.totalGroups).toBe(0);
    expect(body.summary.totalPotentialSavingsBytes).toBe(0);
    expect(body.duplicates).toHaveLength(0);
    // No detail queries when there is no page to hydrate
    expect(vi.mocked(db.execute)).toHaveBeenCalledTimes(2);
  });

  it('serves the cached response without touching the database', async () => {
    mockQueries({ groups: [] });
    await requestDuplicates(app);
    expect(vi.mocked(db.execute)).toHaveBeenCalledTimes(2);

    const again = await requestDuplicates(app);
    expect(again.summary.totalGroups).toBe(0);
    expect(vi.mocked(db.execute)).toHaveBeenCalledTimes(2);
  });

  it('reads only the items of a later page, not the groups again', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    // The first page has the group that frees the most
    const groups = [
      ...groupRows({ groupKey: 'imdb:movie:tt1', itemIds: [first], totalBytes: 200 }),
      ...groupRows({ groupKey: 'imdb:movie:tt2', itemIds: [second], savingsBytes: 50 }),
    ];
    mockQueries({ groups, items: [itemRow(first)] });
    await requestDuplicates(app, '?pageSize=1');
    vi.mocked(db.execute).mockClear();
    vi.mocked(db.execute)
      .mockResolvedValueOnce({ rows: [itemRow(second)] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    const body = await requestDuplicates(app, '?pageSize=1&page=2');

    expect(body.duplicates[0]!.items[0]!.id).toBe(second);
    expect(body.pagination).toEqual({ page: 2, pageSize: 1, total: 2 });
    expect(vi.mocked(db.execute)).toHaveBeenCalledTimes(2);
  });

  it('puts groups without a play count last in both directions', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    // The last item holds the 4K file and the lower one, so nobody knows which was played
    const groups = ids.flatMap((id, n) =>
      groupRows({ groupKey: `imdb:movie:tt${n}`, itemIds: [id, randomUUID()] }).map(
        (row, index) => ({
          ...row,
          title_rank: n,
          res_rank: index % 2 === 0 ? 6 : 4,
        })
      )
    );
    const apart = groups.filter((row, index) => index >= 8 || index % 4 === 0 || index % 4 === 3);
    vi.mocked(db.execute)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: apart } as never)
      .mockResolvedValueOnce({ rows: [{ id: ids[1], plays: 3 }] } as never)
      .mockResolvedValue({ rows: [] } as never);

    const keysBy = async (sortOrder: string) =>
      (
        await requestDuplicates(app, `?kind=version&sortBy=plays&sortOrder=${sortOrder}`)
      ).duplicates.map((group) => group.matchKey.at(-1));

    expect(await keysBy('desc')).toEqual(['1', '0', '2']);
    expect(await keysBy('asc')).toEqual(['0', '1', '2']);
  });

  it('runs one query for two requests at a time, and a new one after a failure', async () => {
    const url = '/library/duplicates';
    vi.mocked(db.execute).mockRejectedValueOnce(new Error('connection lost'));
    const failed = await Promise.all([app.inject({ url }), app.inject({ url })]);
    expect(failed.map((res) => res.statusCode)).toEqual([500, 500]);
    expect(vi.mocked(db.execute)).toHaveBeenCalledTimes(1);

    mockQueries({ groups: [] });
    expect((await app.inject({ url })).statusCode).toBe(200);
  });

  it('never answers one set of servers with the list of another', async () => {
    const admin = (serverId: string): AuthUser => ({
      userId: randomUUID(),
      username: 'admin',
      role: 'admin',
      serverIds: [serverId],
    });
    mockQueries({ groups: groupRows({ groupKey: 'imdb:movie:tt1', itemIds: [randomUUID()] }) });
    await requestDuplicates(await buildTestApp(admin(SERVER_A)));

    mockQueries({ groups: [] });
    const other = await requestDuplicates(await buildTestApp(admin(randomUUID())));

    expect(other.summary.totalGroups).toBe(0);
  });

  it('does not save a list that a sync made outdated', async () => {
    mockQueries({ groups: [] });
    // The sync has cleared the key that says the list is being made
    vi.spyOn(app.redis, 'get').mockResolvedValue(null);
    const setex = vi.spyOn(app.redis, 'setex');

    await requestDuplicates(app);

    const saved = setex.mock.calls.filter(([key]) => !String(key).endsWith(':started'));
    expect(saved).toHaveLength(0);
  });
});
