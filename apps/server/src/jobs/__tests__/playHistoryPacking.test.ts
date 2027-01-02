/**
 * When the work on packed plays goes on, steps back and gives up. What it does to the plays is in
 * test/integration/playHistoryPacking.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/sessionPacking.js', () => ({
  knowsPackedChunks: vi.fn(async () => true),
  analyzePackedSessionChunks: vi.fn(async () => undefined),
  packedSessionChunks: vi.fn(),
  shrinkPackedSessionChunks: vi.fn(async () => undefined),
  unpackSessionChunk: vi.fn(),
  packSessionChunk: vi.fn(),
}));
vi.mock('../../db/timescale.js', () => ({
  getTimescaleStatus: vi.fn(async () => ({ sessionsIsHypertable: true })),
}));
vi.mock('../../db/connection.js', () => ({
  liveDatabaseName: () => 'tracearr',
  withDatabase: vi.fn((_db: string, _name: string, run: () => unknown) => run()),
}));
vi.mock('../../services/restoreDatabase.js', () => ({ freeBytesOnServer: vi.fn() }));
vi.mock('../../services/databaseDump.js', () => ({
  whileNoJobRuns: vi.fn((_description: string, run: () => Promise<void>) => run()),
}));
vi.mock('../../services/accountFolding.js', () => ({
  nextFold: vi.fn(async () => null),
  foldNextChunk: vi.fn(),
  finishFold: vi.fn(),
  whenAccountFolds: vi.fn(),
}));
vi.mock('../heavyOpsLock.js', () => ({ isImportWaiting: vi.fn() }));
vi.mock('../librarySyncQueue.js', () => ({ isLibrarySyncRunning: vi.fn() }));

import {
  analyzePackedSessionChunks,
  packSessionChunk,
  packedSessionChunks,
  unpackSessionChunk,
} from '../../db/sessionPacking.js';
import { finishFold, foldNextChunk, nextFold } from '../../services/accountFolding.js';
import { whileNoJobRuns } from '../../services/databaseDump.js';
import { freeBytesOnServer } from '../../services/restoreDatabase.js';
import { isImportWaiting } from '../heavyOpsLock.js';
import { isLibrarySyncRunning } from '../librarySyncQueue.js';

const GB = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;

/** A process that has just started */
async function start() {
  vi.resetModules();
  return import('../playHistoryPacking.js');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.mocked(packedSessionChunks).mockResolvedValue({
    toRepack: ['a', 'b', 'c'],
    total: 4,
    largestBytes: 1024,
  });
  vi.mocked(unpackSessionChunk).mockResolvedValue(undefined);
  vi.mocked(packSessionChunk).mockResolvedValue(undefined);
  vi.mocked(freeBytesOnServer).mockResolvedValue(10 * GB);
  vi.mocked(isImportWaiting).mockResolvedValue(false);
  vi.mocked(isLibrarySyncRunning).mockResolvedValue(false);
});

describe('packing the play history again', () => {
  it('takes one chunk at a time and shows how far it is', async () => {
    const { playHistoryPackingTask, workStretch } = await start();

    expect(await workStretch()).toBeLessThan(HOUR_MS);

    expect(vi.mocked(unpackSessionChunk).mock.calls).toEqual([['a'], ['b'], ['c']]);
    expect(vi.mocked(packSessionChunk).mock.calls).toEqual([['a'], ['b'], ['c']]);
    expect(playHistoryPackingTask()).toMatchObject({ status: 'running', progress: 100 });
  });

  it.each([
    ['an import waits', isImportWaiting],
    ['a library sync runs', isLibrarySyncRunning],
  ])('stops before the next chunk when %s', async (_name, busy) => {
    vi.mocked(busy).mockResolvedValueOnce(false).mockResolvedValue(true);
    const { workStretch } = await start();

    expect(await workStretch()).toBeLessThan(HOUR_MS);

    expect(vi.mocked(packSessionChunk).mock.calls).toEqual([['a']]);
  });

  it('touches nothing when the disk is nearly full, and looks again the next day', async () => {
    vi.mocked(freeBytesOnServer).mockResolvedValue(GB / 4);
    const { playHistoryPackingTask, workStretch } = await start();

    expect(await workStretch()).toBe(24 * HOUR_MS);

    expect(whileNoJobRuns).not.toHaveBeenCalled();
    expect(playHistoryPackingTask()).toBeNull();
  });

  it('packs a chunk first that somebody was reading when it came to that', async () => {
    vi.mocked(packSessionChunk).mockRejectedValueOnce({ cause: { code: '55P03' } });
    vi.mocked(isImportWaiting).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { workStretch } = await start();
    await workStretch();
    vi.mocked(packedSessionChunks).mockResolvedValue({
      toRepack: ['b', 'c'],
      total: 3,
      largestBytes: 1024,
    });

    await workStretch();

    expect(vi.mocked(packSessionChunk).mock.calls).toEqual([['a'], ['a'], ['b'], ['c']]);
    expect(vi.mocked(unpackSessionChunk).mock.calls).toEqual([['a'], ['b'], ['c']]);
  });

  it('leaves a chunk that cannot be read as it is', async () => {
    vi.mocked(unpackSessionChunk).mockRejectedValueOnce({ cause: { code: 'XX001' } });
    const { workStretch } = await start();
    await workStretch();
    vi.mocked(packedSessionChunks).mockResolvedValue({
      toRepack: ['a'],
      total: 4,
      largestBytes: 1024,
    });

    expect(await workStretch()).toBe(HOUR_MS);

    expect(vi.mocked(packSessionChunk).mock.calls).toEqual([['b'], ['c']]);
  });

  it.each([
    ['the database goes down', { cause: { code: '57P01' } }],
    ['there is no connection', { cause: { code: 'ECONNREFUSED' } }],
    ['the connection breaks', { cause: new Error('Connection terminated unexpectedly') }],
  ])('holds nothing against a chunk when %s', async (_name, error) => {
    vi.mocked(unpackSessionChunk).mockRejectedValueOnce(error);
    const { workStretch } = await start();
    await expect(workStretch()).rejects.toBe(error);

    await workStretch();

    expect(vi.mocked(packSessionChunk).mock.calls).toEqual([['a'], ['b'], ['c']]);
  });

  it('goes on when somebody has a chunk that is to be analyzed', async () => {
    vi.mocked(analyzePackedSessionChunks).mockRejectedValueOnce({ cause: { code: '55P03' } });
    const { workStretch } = await start();

    expect(await workStretch()).toBeLessThan(HOUR_MS);
  });
});

it('moves the plays of a combined account first, and ends with the account', async () => {
  const fold = { sourceId: 'source', serverId: 'server' };
  vi.mocked(nextFold).mockResolvedValueOnce(fold);
  vi.mocked(foldNextChunk).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const { workStretch } = await start();

  await workStretch();

  expect(finishFold).toHaveBeenCalledExactlyOnceWith(fold);
  expect(packedSessionChunks).not.toHaveBeenCalled();
});
