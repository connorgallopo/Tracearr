import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderSql } from '../../../test/helpers.js';
import type { MediaScope } from '../../library/mediaDetailService.js';
import type { SQL } from 'drizzle-orm';

const { mockDb, watched, profiles } = vi.hoisted(() => ({
  mockDb: { execute: vi.fn() },
  watched: { resolveWatchedStates: vi.fn(), fetchEpisodeCounts: vi.fn() },
  profiles: { readCurrentProfiles: vi.fn() },
}));

vi.mock('../../../db/client.js', () => ({ db: mockDb }));
vi.mock('../../library/mediaWatchedService.js', () => watched);
vi.mock('../../settings.js', () => ({ getSetting: vi.fn(async () => null) }));
vi.mock('../../profiles.js', () => profiles);

import { buildPosterUrl } from '../../imageProxy.js';
import { listMediaRequests, listUserRequests } from '../reads.js';

const SHOW_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const SERVER_ID = '33333333-3333-4333-8333-333333333333';
const SERVER_USER_ID = '44444444-4444-4444-8444-444444444444';
const SERVICE_ID = '55555555-5555-4555-8555-555555555555';

function showScope(): MediaScope {
  return { kind: 'show', aliases: [SHOW_ID], seasonNumber: null, showAliases: [] };
}

function seasonScope(): MediaScope {
  return { kind: 'season', aliases: [], seasonNumber: 2, showAliases: [SHOW_ID] };
}

function mediaRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    server_id: SERVER_ID,
    media_id: SHOW_ID,
    media_type: 'show',
    status: 'completed',
    requested_at: '2026-01-01 00:00:00+00',
    available_at: '2026-01-01 00:00:05+00',
    deleted_at: null,
    seasons: [{ seasonNumber: 2, status: 'completed' }],
    is_4k: false,
    is_auto_request: false,
    remote_username: 'remote-person',
    server_user_id: SERVER_USER_ID,
    lens_user_id: USER_ID,
    user_server_id: SERVER_ID,
    username: 'matched-person',
    identity_name: 'Matched Person',
    thumb: 'https://example.com/a.png',
    ...overrides,
  };
}

function lastSql(index = 0): string {
  const call = mockDb.execute.mock.calls[index];
  if (!call) throw new Error(`execute was not called ${index + 1} time(s)`);
  return renderSql(call[0] as SQL)
    .sql.replace(/\s+/g, ' ')
    .trim();
}

describe('listMediaRequests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watched.fetchEpisodeCounts.mockResolvedValue(new Map());
    watched.resolveWatchedStates.mockResolvedValue(new Map());
    profiles.readCurrentProfiles.mockResolvedValue(new Map());
  });

  it('narrows a season scope to requests covering that season number', async () => {
    mockDb.execute.mockResolvedValue({ rows: [] });

    await listMediaRequests({ scope: seasonScope(), serverIds: undefined, rowScope: 'all' });

    const text = lastSql();
    expect(text).toContain('jsonb_array_elements');
    expect(text).toContain(`'seasonNumber'`);
    expect(text).toContain(SHOW_ID);
  });

  it('matches a show scope on the media id alone', async () => {
    mockDb.execute.mockResolvedValue({ rows: [] });

    await listMediaRequests({ scope: showScope(), serverIds: undefined, rowScope: 'all' });

    const text = lastSql();
    expect(text).not.toContain('jsonb_array_elements');
    expect(text).toContain('mr.media_id = ANY');
  });

  it('scopes to the servers the viewer can see', async () => {
    mockDb.execute.mockResolvedValue({ rows: [] });

    await listMediaRequests({ scope: showScope(), serverIds: [SERVER_ID], rowScope: 'all' });

    expect(renderSql(mockDb.execute.mock.calls[0]![0] as SQL).params).toContain(SERVER_ID);
  });

  it('still reports the anyone grain for an unmatched requester, but never a requester grain', async () => {
    mockDb.execute.mockResolvedValue({
      rows: [
        mediaRow({
          id: 'req-unmatched',
          server_user_id: null,
          lens_user_id: null,
          user_server_id: null,
          username: null,
          identity_name: null,
          thumb: null,
          thumb_server_id: null,
        }),
      ],
    });

    watched.resolveWatchedStates.mockResolvedValue(new Map([[SHOW_ID, 'watched']]));

    const entries = await listMediaRequests({
      scope: showScope(),
      serverIds: undefined,
      rowScope: 'all',
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.watchedState).toBe('watched');
    expect(entries[0]?.watchedStateRequester).toBe('unwatched');
    expect(entries[0]?.requester).toEqual({
      serverUserId: null,
      userId: null,
      serverId: SERVER_ID,
      username: 'remote-person',
      identityName: null,
      thumb: null,
      thumbServerId: null,
    });
    expect(watched.resolveWatchedStates).toHaveBeenCalledTimes(1);
    expect(watched.resolveWatchedStates).toHaveBeenCalledWith(
      expect.objectContaining({ lensUserId: null })
    );
  });

  it('asks for the episode denominator once for every requester', async () => {
    const otherShowId = 'bbbbbbbb-1111-4111-8111-111111111111';
    mockDb.execute.mockResolvedValue({
      rows: [
        mediaRow(),
        mediaRow({
          id: 'req-2',
          media_id: otherShowId,
          server_user_id: '99999999-9999-4999-8999-999999999999',
          lens_user_id: '88888888-8888-4888-8888-888888888888',
        }),
      ],
    });

    await listMediaRequests({ scope: showScope(), serverIds: [SERVER_ID], rowScope: 'all' });

    expect(watched.fetchEpisodeCounts).toHaveBeenCalledTimes(1);
    expect(watched.fetchEpisodeCounts).toHaveBeenCalledWith(
      [SHOW_ID, otherShowId],
      [SERVER_ID],
      [2],
      'all'
    );
    expect(watched.resolveWatchedStates).toHaveBeenCalledTimes(3);
  });

  it('never shares a probe between requests that asked for different seasons', async () => {
    mockDb.execute.mockResolvedValue({
      rows: [
        mediaRow(),
        mediaRow({ id: 'req-s5', seasons: [{ seasonNumber: 5, status: 'completed' }] }),
      ],
    });

    await listMediaRequests({ scope: showScope(), serverIds: [SERVER_ID], rowScope: 'all' });

    expect(watched.fetchEpisodeCounts).toHaveBeenCalledTimes(2);
    expect(watched.fetchEpisodeCounts).toHaveBeenCalledWith([SHOW_ID], [SERVER_ID], [2], 'all');
    expect(watched.fetchEpisodeCounts).toHaveBeenCalledWith([SHOW_ID], [SERVER_ID], [5], 'all');
    expect(watched.resolveWatchedStates).toHaveBeenCalledWith(
      expect.objectContaining({ seasons: [5] })
    );
  });

  it('lenses a matched requester and computes the wait', async () => {
    mockDb.execute.mockResolvedValue({ rows: [mediaRow()] });
    watched.resolveWatchedStates.mockResolvedValue(new Map([[SHOW_ID, 'watched']]));

    const entries = await listMediaRequests({
      scope: showScope(),
      serverIds: undefined,
      rowScope: 'all',
    });

    expect(entries[0]?.waitMs).toBe(5000);
    expect(entries[0]?.watchedState).toBe('watched');
    expect(entries[0]?.requester).toEqual({
      serverUserId: SERVER_USER_ID,
      userId: USER_ID,
      serverId: SERVER_ID,
      username: 'matched-person',
      identityName: 'Matched Person',
      thumb: 'https://example.com/a.png',
    });
    expect(watched.resolveWatchedStates).toHaveBeenCalledWith(
      expect.objectContaining({ lensUserId: USER_ID, showIds: [SHOW_ID], movieIds: [] })
    );
  });

  it('reports a null wait while nothing is available yet', async () => {
    mockDb.execute.mockResolvedValue({ rows: [mediaRow({ available_at: null })] });

    const entries = await listMediaRequests({
      scope: showScope(),
      serverIds: undefined,
      rowScope: 'all',
    });

    expect(entries[0]?.waitMs).toBeNull();
  });

  it("returns the profile that asked when it is not the account's main one", async () => {
    mockDb.execute.mockResolvedValue({
      rows: [mediaRow({ profile_id: 'sp-kid' }), mediaRow({ id: 'req-2', profile_id: 'sp-main' })],
    });
    profiles.readCurrentProfiles.mockResolvedValue(
      new Map([
        [
          'sp-kid',
          { name: 'Kid', nonMainProfile: { name: 'Kid', thumbUrl: null, removed: false } },
        ],
        ['sp-main', { name: 'Ana' }],
      ])
    );

    const entries = await listMediaRequests({
      scope: showScope(),
      serverIds: undefined,
      rowScope: 'all',
    });

    expect(profiles.readCurrentProfiles).toHaveBeenCalledTimes(1);
    expect(profiles.readCurrentProfiles).toHaveBeenCalledWith(mockDb, ['sp-kid', 'sp-main']);
    expect(lastSql()).toContain('mr.profile_id');
    expect(entries[0]?.nonMainProfile).toEqual({ name: 'Kid', thumbUrl: null, removed: false });
    expect(entries[1]?.nonMainProfile).toBeUndefined();
  });
});

describe('listUserRequests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watched.fetchEpisodeCounts.mockResolvedValue(new Map());
    watched.resolveWatchedStates.mockResolvedValue(new Map());
    profiles.readCurrentProfiles.mockResolvedValue(new Map());
  });

  function summaryRow(overrides: Record<string, unknown> = {}) {
    return {
      total: 1,
      completed: 0,
      approved_or_completed: 0,
      decided: 0,
      median_wait_ms: null,
      available_this_week: 0,
      ...overrides,
    };
  }

  it('leaves the approval rate null when nothing has been decided', async () => {
    mockDb.execute
      .mockResolvedValueOnce({
        rows: [{ ...mediaRow({ status: 'pending' }), title: 'X', year: 2020 }],
      })
      .mockResolvedValueOnce({ rows: [summaryRow()] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 2,
      pageSize: 5,
    });

    expect(result.summary).toEqual({
      total: 1,
      approvalRate: null,
      completed: 0,
      neverWatched: 0,
      medianWaitMs: null,
      availableThisWeek: 0,
    });
    expect(result.total).toBe(1);
    expect(result.page).toBe(2);
    expect(result.pageSize).toBe(5);
    expect(result.data[0]?.media).toEqual({
      mediaId: SHOW_ID,
      title: 'X',
      year: 2020,
      mediaType: 'show',
      posterUrl: null,
    });
  });

  it("returns the profile that asked when it is not the account's main one", async () => {
    mockDb.execute
      .mockResolvedValueOnce({
        rows: [
          { ...mediaRow({ profile_id: 'sp-kid' }), title: 'X', year: 2020 },
          { ...mediaRow({ id: 'req-2', profile_id: 'sp-main' }), title: 'Y', year: 2021 },
        ],
      })
      .mockResolvedValueOnce({ rows: [summaryRow({ total: 2 })] })
      .mockResolvedValueOnce({ rows: [] });
    profiles.readCurrentProfiles.mockResolvedValue(
      new Map([
        [
          'sp-kid',
          { name: 'Kid', nonMainProfile: { name: 'Kid', thumbUrl: null, removed: false } },
        ],
        ['sp-main', { name: 'Ana' }],
      ])
    );

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });

    expect(profiles.readCurrentProfiles).toHaveBeenCalledWith(mockDb, ['sp-kid', 'sp-main']);
    expect(lastSql()).toContain('mr.profile_id');
    expect(result.data[0]?.nonMainProfile).toEqual({ name: 'Kid', thumbUrl: null, removed: false });
    expect(result.data[1]?.nonMainProfile).toBeUndefined();
  });

  async function posterUrlFor(row: Record<string, unknown>) {
    mockDb.execute
      .mockResolvedValueOnce({ rows: [{ ...mediaRow(), title: 'X', year: 2020, ...row }] })
      .mockResolvedValueOnce({ rows: [summaryRow()] })
      .mockResolvedValueOnce({ rows: [] });
    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });
    return result.data[0]?.media.posterUrl;
  }

  it("shows the request service's poster while the title is in no library", async () => {
    const posterUrl = await posterUrlFor({
      service_id: SERVICE_ID,
      poster_path: '/cache/images/posters/abc.jpg',
      poster_server_id: null,
      poster_thumb_path: null,
    });

    expect(posterUrl).toBe(buildPosterUrl(SERVICE_ID, '/cache/images/posters/abc.jpg'));
  });

  it("prefers the library's poster to the request service's", async () => {
    const posterUrl = await posterUrlFor({
      service_id: SERVICE_ID,
      poster_path: '/cache/images/posters/abc.jpg',
      poster_server_id: SERVER_ID,
      poster_thumb_path: '/library/metadata/1/thumb/2',
    });

    expect(posterUrl).toBe(buildPosterUrl(SERVER_ID, '/library/metadata/1/thumb/2'));
  });

  it('divides approvals by decided requests', async () => {
    mockDb.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          summaryRow({
            total: 10,
            completed: 4,
            approved_or_completed: 6,
            decided: 8,
            median_wait_ms: 1500,
          }),
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });

    expect(result.summary.approvalRate).toBeCloseTo(0.75);
    expect(result.summary.medianWaitMs).toBe(1500);
  });

  it('counts never-watched over every completed request, not just the page', async () => {
    mockDb.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [summaryRow({ total: 3, completed: 3, decided: 3 })] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'c1', media_id: SHOW_ID, media_type: 'show', lens_user_id: USER_ID },
          {
            id: 'c2',
            media_id: 'aaaaaaaa-1111-4111-8111-111111111111',
            media_type: 'movie',
            lens_user_id: USER_ID,
          },
          { id: 'c3', media_id: null, media_type: 'movie', lens_user_id: USER_ID },
        ],
      });
    watched.resolveWatchedStates.mockResolvedValue(new Map([[SHOW_ID, 'watched']]));

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });

    expect(result.summary.neverWatched).toBe(2);
  });

  it('does not count a request the requester has started as never watched', async () => {
    mockDb.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [summaryRow({ total: 1, completed: 1, decided: 1 })] })
      .mockResolvedValueOnce({
        rows: [{ id: 'c1', media_id: SHOW_ID, media_type: 'show', lens_user_id: USER_ID }],
      });
    watched.resolveWatchedStates.mockResolvedValue(new Map([[SHOW_ID, 'partial']]));

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });

    expect(result.summary.neverWatched).toBe(0);
  });

  it('probes watched state through the server scope it was handed', async () => {
    mockDb.execute
      .mockResolvedValueOnce({
        rows: [{ ...mediaRow(), title: 'X', year: 2020 }],
      })
      .mockResolvedValueOnce({ rows: [summaryRow()] })
      .mockResolvedValueOnce({ rows: [] });
    watched.resolveWatchedStates.mockResolvedValue(new Map([[SHOW_ID, 'partial']]));

    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [SERVER_USER_ID],
      rowScope: 'all',
      serverIds: [SERVER_ID],
      page: 1,
      pageSize: 5,
    });

    expect(watched.fetchEpisodeCounts).toHaveBeenCalledWith([SHOW_ID], [SERVER_ID], [2], 'all');
    expect(watched.resolveWatchedStates).toHaveBeenCalledWith(
      expect.objectContaining({ serverIds: [SERVER_ID] })
    );
    expect(result.data[0]?.watchedState).toBe('partial');
  });

  it('returns an empty page without querying when the identity has no accounts', async () => {
    const result = await listUserRequests({
      showOthers: true,
      serverUserIds: [],
      rowScope: 'all',
      serverIds: undefined,
      page: 1,
      pageSize: 5,
    });

    expect(result).toEqual({
      data: [],
      total: 0,
      page: 1,
      pageSize: 5,
      summary: {
        total: 0,
        approvalRate: null,
        completed: 0,
        neverWatched: 0,
        medianWaitMs: null,
        availableThisWeek: 0,
      },
    });
    expect(mockDb.execute).not.toHaveBeenCalled();
  });
});
