import { createWriteStream } from 'node:fs';
import { chmod, lchown, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { ZipArchive } from 'archiver';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupMetadata } from '@tracearr/shared';

const backupDir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  process.env.BACKUP_DIR = fs.mkdtempSync(`${os.tmpdir()}/tracearr-backup-files-`);
  return process.env.BACKUP_DIR;
});

vi.mock('../../db/client.js', () => ({ db: {} }));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  lchown: vi.fn(() => Promise.resolve()),
}));

import {
  actAsBackupOwner,
  extractDump,
  listBackups,
  removeTempDir,
  reserveBackupFile,
  validateBackup,
} from '../backup.js';

const tmp = join(backupDir, 'tmp');

async function writeBackup(name: string, metadata: object): Promise<string> {
  const path = join(backupDir, name);
  await new Promise<void>((done, failed) => {
    const archive = new ZipArchive();
    archive.on('error', failed);
    archive.pipe(createWriteStream(path).on('close', () => done()));
    archive.append(JSON.stringify(metadata), { name: 'metadata.json' });
    archive.append('dump', { name: 'database.dump' });
    void archive.finalize();
  });
  return path;
}

beforeEach(async () => {
  vi.mocked(lchown).mockClear();
  await chmod(tmp, 0o755).catch(() => undefined);
  await rm(tmp, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(() => rm(backupDir, { recursive: true, force: true }));

describe('the folder a backup is made in', () => {
  it('is made again when what is there belongs to somebody else', async () => {
    const zip = await writeBackup('a.zip', {});
    await mkdir(tmp);
    await chmod(tmp, 0o555);

    const { tempDir } = await extractDump(zip);

    await removeTempDir(tempDir);
  });

  it('is named, with what to do, when it cannot be made again', async () => {
    const zip = await writeBackup('a.zip', {});
    await mkdir(join(tmp, 'left'), { recursive: true });
    await chmod(tmp, 0o555);

    await expect(extractDump(zip)).rejects.toThrow(
      `Tracearr cannot write to "${tmp}". Give that folder the same owner as "${backupDir}".`
    );
  });
});

describe('the backup command run by root', () => {
  function asRoot() {
    const calls: string[] = [];
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(process, 'setgroups').mockImplementation(() => void calls.push('groups'));
    vi.spyOn(process, 'setgid').mockImplementation((gid) => void calls.push(`gid ${gid}`));
    vi.spyOn(process, 'setuid').mockImplementation((uid) => void calls.push(`uid ${uid}`));
    return calls;
  }

  it('goes on as the owner of the backup folder, and gives that one the folder root once left', async () => {
    vi.stubEnv('HOME', '/root');
    await mkdir(tmp);
    const calls = asRoot();

    await actAsBackupOwner();

    const { uid, gid } = await stat(backupDir);
    expect(lchown).toHaveBeenCalledWith(tmp, uid, gid);
    expect(calls).toEqual(['groups', `gid ${gid}`, `uid ${uid}`]);
    expect(process.env.HOME).toBeUndefined();
  });

  it('gives away nothing through a link', async () => {
    await symlink('/etc', tmp);
    asRoot();

    await actAsBackupOwner();

    expect(lchown).not.toHaveBeenCalled();
  });

  it('stays root in a container without capabilities', async () => {
    const calls = asRoot();
    vi.mocked(process.setgroups!).mockImplementation(() => {
      throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    });

    await actAsBackupOwner();

    expect(calls).toEqual([]);
  });

  it('stays who it is without root', async () => {
    const calls = asRoot();
    vi.mocked(process.getuid!).mockReturnValue(501);

    await actAsBackupOwner();

    expect(calls).toEqual([]);
  });
});

describe('the name of a new backup', () => {
  it('is never one that is taken', async () => {
    const at = new Date(2026, 11, 26, 12, 0, 59);

    const [first, second] = await Promise.all([
      reserveBackupFile(backupDir, at),
      reserveBackupFile(backupDir, at),
    ]);

    expect([first.filename, second.filename].sort()).toEqual([
      'tracearr-backup-20261226-120059.zip',
      'tracearr-backup-20261226-120100.zip',
    ]);
    await Promise.all([rm(first.path), rm(second.path)]);
  });
});

describe('listing backups', () => {
  it('puts the newest first', async () => {
    const dates = [
      '2026-12-25T10:00:00.000Z',
      '2026-12-26T10:05:00.000Z',
      '2026-12-26T10:00:00.000Z',
    ];
    for (const [i, createdAt] of dates.entries()) {
      await writeBackup(`tracearr-backup-2026122${i}-100000.zip`, { createdAt });
    }

    const listed = await listBackups();

    expect(listed.map((backup) => backup.createdAt)).toEqual([dates[1], dates[2], dates[0]]);
  });
});

describe('a backup from a newer PostgreSQL', () => {
  it('is refused with where it can be restored', async () => {
    const psql = join(backupDir, 'bin');
    await mkdir(psql);
    await writeFile(join(psql, 'psql'), '#!/bin/sh\necho 15.20\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${psql}${delimiter}${process.env.PATH}`);
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:1/none');
    const metadata = {
      format: 1,
      createdAt: '2026-12-26T10:00:00.000Z',
      app: { version: '0.0.0' },
      database: { pgVersion: '18.4' },
    } as BackupMetadata;

    const { valid, intact, errors } = await validateBackup(await writeBackup('b.zip', metadata));

    expect(valid).toBe(false);
    expect(intact).toBe(true);
    expect(errors.join(' ')).toContain('Restore it on an install that runs PostgreSQL 18 or newer');
  });
});
