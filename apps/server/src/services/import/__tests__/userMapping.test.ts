import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerType } from '@tracearr/shared';
import { queryChain, renderSql } from '../../../test/helpers.js';

vi.mock('../../../db/client.js', () => ({
  db: { select: vi.fn(), transaction: vi.fn(), execute: vi.fn() },
}));
vi.mock('../../sync.js', () => ({ syncServer: vi.fn() }));
vi.mock('../../userService.js', () => ({
  getServerUserByExternalId: vi.fn(),
  recomputeIdentityAggregates: vi.fn(),
}));

import type { SQL } from 'drizzle-orm';
import { db } from '../../../db/client.js';
import { serverUsers, users } from '../../../db/schema.js';
import { getServerUserByExternalId, recomputeIdentityAggregates } from '../../userService.js';
import {
  accountIdSpelling,
  accountsByUsername,
  departedAccounts,
  formatDepartedAccounts,
  formatHeldBackAccounts,
} from '../userMapping.js';

const SERVER_ID = 'server-1';
const NOBODY = new Set<string>();
const PLAYED_AT = new Date('2023-05-01T20:00:00Z');

/** Rows written per table, with the account insert answering `accountRows` */
function captureInserts(accountRows: { id: string }[]) {
  const written = { users: [] as unknown[], serverUsers: [] as unknown[] };
  const deleted: unknown[] = [];
  const tx = {
    insert: (table: unknown) => ({
      values: (row: unknown) => {
        if (table === users) {
          written.users.push(row);
          return { returning: async () => [{ id: 'person-1' }] };
        }
        expect(table).toBe(serverUsers);
        written.serverUsers.push(row);
        return { onConflictDoNothing: () => ({ returning: async () => accountRows }) };
      },
    }),
    delete: (table: unknown) => ({ where: async () => void deleted.push(table) }),
  };
  vi.mocked(db.transaction).mockImplementation((async (run: (t: typeof tx) => unknown) =>
    run(tx)) as never);
  return { written, deleted };
}

function serverOfType(type: ServerType) {
  vi.mocked(db.select).mockReturnValue(queryChain(vi.fn, [{ type }]));
}

beforeEach(() => {
  vi.clearAllMocks();
  serverOfType('jellyfin');
});

describe('departedAccounts', () => {
  it('adds a removed account with a person behind it, once', async () => {
    const { written } = captureInserts([{ id: 'account-1' }]);
    const departed = departedAccounts(SERVER_ID, new Map(), { listedIds: NOBODY });

    expect(await departed.idFor('jf-gone', ' Ann\u0000 ', PLAYED_AT)).toBe('account-1');
    expect(await departed.idFor('jf-gone', 'Ann', PLAYED_AT)).toBe('account-1');

    expect(departed.added).toBe(1);
    expect(written.users).toEqual([{ username: 'Ann', lastActivityAt: PLAYED_AT }]);
    expect(written.serverUsers).toEqual([
      {
        userId: 'person-1',
        serverId: SERVER_ID,
        externalId: 'jf-gone',
        plexAccountId: null,
        username: 'Ann',
        removedAt: expect.any(Date),
        lastActivityAt: PLAYED_AT,
      },
    ]);
  });

  it('holds the plex.tv id in both columns on Plex, where user sync looks for it', async () => {
    serverOfType('plex');
    const { written } = captureInserts([{ id: 'account-1' }]);

    await departedAccounts(SERVER_ID, new Map(), { listedIds: NOBODY }).idFor(
      374704766,
      'ann',
      PLAYED_AT
    );

    expect(written.serverUsers).toEqual([
      expect.objectContaining({ externalId: '374704766', plexAccountId: '374704766' }),
    ]);
  });

  it('uses the account the mapping names, an alias of a merged one included', async () => {
    const departed = departedAccounts(SERVER_ID, new Map([['old-id', 'survivor']]), {
      listedIds: NOBODY,
    });

    expect(await departed.idFor('old-id', null, PLAYED_AT)).toBe('survivor');

    expect(db.transaction).not.toHaveBeenCalled();
    expect(departed.added).toBe(0);
  });

  it('takes the account another import added first, and leaves no person behind', async () => {
    const { deleted } = captureInserts([]);
    vi.mocked(getServerUserByExternalId).mockResolvedValue({ id: 'theirs' } as never);
    const departed = departedAccounts(SERVER_ID, new Map(), { listedIds: NOBODY });

    expect(await departed.idFor('jf-gone', 'Ann', PLAYED_AT)).toBe('theirs');

    expect(deleted).toEqual([users]);
    expect(departed.added).toBe(0);
  });

  it.each([
    ['no id', null, 'Ann'],
    ['an empty id', '', 'Ann'],
    ["Tautulli's Local user", 0, 'Local'],
    ['no name', 'jf-gone', null],
    ['a blank name', 'jf-gone', '  '],
  ])('adds nothing for %s', async (_what, externalId, name) => {
    const departed = departedAccounts(SERVER_ID, new Map(), { listedIds: NOBODY });

    expect(await departed.idFor(externalId, name, PLAYED_AT)).toBeNull();

    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('adds nobody from a source that is not the server it is imported into, and counts them', async () => {
    const departed = departedAccounts(SERVER_ID, new Map([['jf-here', 'account-1']]), {
      listedIds: NOBODY,
      sameServer: false,
    });

    expect(departed.canAdd('jf-gone', 'Ann')).toBe(false);
    expect(await departed.idFor('jf-gone', 'Ann', PLAYED_AT)).toBeNull();
    expect(await departed.idFor('jf-nameless', null, PLAYED_AT)).toBeNull();
    expect(await departed.idFor('jf-here', 'Pat', PLAYED_AT)).toBe('account-1');

    expect(db.transaction).not.toHaveBeenCalled();
    expect(departed.heldBack).toBe(1);
  });

  it('takes the account with the same username when it is told of one, whatever the case', async () => {
    const { written } = captureInserts([{ id: 'added-1' }]);
    const userMap = new Map([['known-id', 'by-id']]);
    const departed = departedAccounts(SERVER_ID, userMap, {
      listedIds: NOBODY,
      byUsername: new Map([
        ['pat', 'account-pat'],
        ['known', 'by-name'],
      ]),
      matchUsernames: true,
    });

    expect(await departed.idFor('old-pat', ' PAT ', PLAYED_AT)).toBe('account-pat');
    expect(await departed.idFor('known-id', 'Known', PLAYED_AT)).toBe('by-id');
    expect(await departed.idFor('old-dana', 'Dana', PLAYED_AT)).toBe('added-1');

    expect(userMap.get('old-pat')).toBe('account-pat');
    expect(written.serverUsers).toHaveLength(1);
    expect(departed.added).toBe(1);
  });

  it('holds back a person whose username an account has, unless it may match by username', async () => {
    const departed = departedAccounts(SERVER_ID, new Map(), {
      listedIds: NOBODY,
      byUsername: new Map([['pat', 'account-pat']]),
    });

    expect(departed.canAdd('old-pat', 'PAT')).toBe(false);
    expect(await departed.idFor('old-pat', 'PAT', PLAYED_AT)).toBeNull();
    expect(departed.canAdd('old-dana', 'Dana')).toBe(true);

    expect(db.transaction).not.toHaveBeenCalled();
    expect(departed.heldBack).toBe(1);
  });

  it('never adds an account for an id the server listed, one whose sync failed included', async () => {
    const departed = departedAccounts(SERVER_ID, new Map(), { listedIds: new Set(['jf-failed']) });

    expect(departed.canAdd('jf-failed', 'Fay')).toBe(false);
    expect(await departed.idFor('jf-failed', 'Fay', PLAYED_AT)).toBeNull();

    expect(db.transaction).not.toHaveBeenCalled();
    expect(departed.heldBack).toBe(0);
  });

  it('moves last activity to the newest imported play of removed accounts only, then the people', async () => {
    vi.mocked(db.execute).mockResolvedValue({ rows: [{ user_id: 'person-1' }] } as never);

    await departedAccounts(SERVER_ID, new Map(), { listedIds: NOBODY }).finish();

    const statement = renderSql(vi.mocked(db.execute).mock.calls[0]?.[0] as SQL).sql;
    expect(statement).toContain('removed_at IS NOT NULL');
    expect(statement).toContain('external_session_id IS NOT NULL');
    expect(recomputeIdentityAggregates).toHaveBeenCalledWith(['person-1']);
  });
});

describe('accountIdSpelling', () => {
  const PAT = 'a91468af8ed947e0add77f191736dab5';
  const spelling = accountIdSpelling(['known-ID', PAT]);

  it.each([
    ['an id as the server spells it', PAT, PAT],
    ['a known id with dashes in capitals', 'A91468AF-8ED9-47E0-ADD7-7F191736DAB5', PAT],
    ['a known id that is no GUID', 'KNOWNid', 'known-ID'],
    [
      'an unknown GUID, the way Jellyfin and Emby write them',
      'B91468AF-8ED9-47E0-ADD7-7F191736DAB5',
      'b91468af8ed947e0add77f191736dab5',
    ],
    ['any other id as it is', 'Some-One', 'Some-One'],
  ])('gives %s', (_what, raw, expected) => {
    expect(spelling(raw)).toBe(expected);
  });
});

describe('accountsByUsername', () => {
  it('leaves out a username more than one account of the server has', async () => {
    vi.mocked(db.select).mockReturnValue(
      queryChain(vi.fn, [
        { id: 'pat', username: 'Pat' },
        { id: 'sam', username: 'Sam' },
        { id: 'sam-removed', username: 'sam' },
      ])
    );

    expect(await accountsByUsername(SERVER_ID)).toEqual(new Map([['pat', 'pat']]));
  });
});

describe('formatHeldBackAccounts', () => {
  it('says how many accounts were not added and why, and nothing when none were', () => {
    expect(formatHeldBackAccounts(0, 'of this')).toBeNull();
    expect(formatHeldBackAccounts(1, 'of this')).toBe('1 account was not added because of this');
    expect(formatHeldBackAccounts(2, 'of this')).toBe('2 accounts were not added because of this');
  });
});

describe('formatDepartedAccounts', () => {
  it('says how many accounts were added, and nothing when none were', () => {
    expect(formatDepartedAccounts(0)).toBeNull();
    expect(formatDepartedAccounts(1)).toBe('1 account added for people no longer on the server');
    expect(formatDepartedAccounts(3)).toBe('3 accounts added for people no longer on the server');
  });
});
