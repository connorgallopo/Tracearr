import { beforeEach, describe, expect, it, vi } from 'vitest';
import { servers } from '../../db/schema.js';

const mockServer = vi.fn<() => { id: string }[]>();
const mockLatest = vi.fn<() => { version: string; firstSeenAt: Date }[]>();
const mockInsert = vi.fn();
const mockLock = vi.fn();

const tx = {
  select: () => ({
    from: (table: unknown) => ({
      where: () =>
        table === servers
          ? {
              for: async (strength: string) => {
                mockLock(strength);
                return mockServer();
              },
            }
          : { orderBy: () => ({ limit: async () => mockLatest() }) },
    }),
  }),
  insert: () => ({ values: async (row: unknown) => mockInsert(row) }),
};
vi.mock('../../db/client.js', () => ({
  db: { transaction: (work: (handle: typeof tx) => Promise<boolean>) => work(tx) },
}));

import { recordServerVersion } from '../serverVersionHistory.js';

const at = new Date('2026-12-30T08:00:00Z');

describe('recordServerVersion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockServer.mockReturnValue([{ id: 's1' }]);
    mockLatest.mockReturnValue([
      { version: '1.43.5', firstSeenAt: new Date('2026-12-30T02:00:00Z') },
    ]);
  });

  it('adds a row for the first version and for a different one', async () => {
    expect(await recordServerVersion('s1', '1.43.6', at)).toBe(true);
    mockLatest.mockReturnValue([]);
    expect(await recordServerVersion('s1', '1.43.6', at)).toBe(true);

    expect(mockInsert).toHaveBeenCalledTimes(2);
    expect(mockInsert).toHaveBeenCalledWith({
      serverId: 's1',
      version: '1.43.6',
      firstSeenAt: at,
    });
  });

  it('adds nothing for the version already on record', async () => {
    expect(await recordServerVersion('s1', '1.43.5', at)).toBe(false);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('adds nothing for a read that began before the newest version was seen', async () => {
    mockLatest.mockReturnValue([
      { version: '1.43.6', firstSeenAt: new Date('2026-12-30T08:00:01Z') },
    ]);

    expect(await recordServerVersion('s1', '1.43.5', at)).toBe(false);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('adds nothing for a server that is gone', async () => {
    mockServer.mockReturnValue([]);

    expect(await recordServerVersion('s1', '1.43.6', at)).toBe(false);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('holds the server row with a lock that new sessions of the server pass', async () => {
    await recordServerVersion('s1', '1.43.6', at);
    expect(mockLock).toHaveBeenCalledWith('no key update');
  });
});
