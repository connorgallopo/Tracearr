import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db/client.js', () => ({ db: {} }));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  existsSync: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readdir: vi.fn(),
  mkdir: vi.fn(),
  mkdtemp: vi.fn(() => Promise.resolve('/backups/tmp/tracearr-restore-a')),
  utimes: vi.fn(),
}));
vi.mock('unzipper', () => ({ Open: { file: () => new Promise(() => undefined) } }));

import { existsSync } from 'node:fs';
import { readdir, utimes } from 'node:fs/promises';
import { extractDump, removeLeftoverFolders } from '../backup.js';

describe('removing leftover folders', () => {
  beforeEach(() => void vi.clearAllMocks());

  it('is done where no backup or restore was ever made', async () => {
    vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    await expect(removeLeftoverFolders()).resolves.toBeUndefined();
  });

  it('asks a folder that does not answer once, and never holds up the process for it', async () => {
    vi.mocked(readdir).mockReturnValue(new Promise(() => undefined));

    void removeLeftoverFolders();
    await removeLeftoverFolders();

    expect(readdir).toHaveBeenCalledTimes(1);
    expect(existsSync).not.toHaveBeenCalled();
  });
});

describe('a folder in use', () => {
  it('is touched every minute, but not again while a touch gets no answer', async () => {
    vi.useFakeTimers();
    vi.mocked(utimes).mockResolvedValueOnce(undefined);
    vi.mocked(utimes).mockReturnValue(new Promise(() => undefined));
    void extractDump('/backups/a.zip');

    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(utimes).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
