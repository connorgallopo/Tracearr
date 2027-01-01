import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissDatabaseMove, getDatabaseMove, readDatabaseMove } from '../databaseMove.js';

const AT = { at: '2026-12-31T08:00:00Z', image: '3.6.0' };

function deps(readFile: () => Promise<string>) {
  return { readFile, isDirectory: async (path: string) => path === '/data/postgres' };
}

function file(content: unknown) {
  return deps(async () => (typeof content === 'string' ? content : JSON.stringify(content)));
}

describe('database move', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('says how much space the move needed and how much there was', async () => {
    const space = { state: 'stayed', reason: 'space', neededBytes: 4_509_715_661, freeBytes: 0 };
    expect(await readDatabaseMove(file({ ...space, ...AT }))).toEqual(space);
  });

  it.each([{ state: 'stayed', reason: 'failed' }, { state: 'done' }])('reads %j', async (move) => {
    expect(await readDatabaseMove(file({ ...move, ...AT }))).toEqual(move);
  });

  it('is nothing without the file, and says nothing about it', async () => {
    const missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    expect(await readDatabaseMove(deps(() => Promise.reject(missing)))).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['cut off', '{"state":"stayed","reason":"spa'],
    ['of an unknown state', { state: 'moving', ...AT }],
    [
      'with numbers that are none',
      { state: 'stayed', reason: 'space', neededBytes: '4 GB', freeBytes: -1, ...AT },
    ],
  ])('is nothing when the file is %s', async (_, content) => {
    expect(await readDatabaseMove(file(content))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is nothing when the file cannot be read', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    expect(await readDatabaseMove(deps(() => Promise.reject(denied)))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is nothing outside the all-in-one image, whatever file came along', async () => {
    const taken = file({ state: 'stayed', reason: 'failed', ...AT });
    expect(await readDatabaseMove({ ...taken, isDirectory: async () => false })).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays dismissed until the next start', async () => {
    const read = file({ state: 'stayed', reason: 'failed', ...AT });
    expect((await getDatabaseMove(read)).dismissed).toBe(false);
    dismissDatabaseMove();
    expect(await getDatabaseMove(read)).toEqual({
      move: { state: 'stayed', reason: 'failed' },
      dismissed: true,
    });

    vi.resetModules();
    const restarted = await import('../databaseMove.js');
    expect((await restarted.getDatabaseMove(read)).dismissed).toBe(false);
  });
});
