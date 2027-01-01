import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, {
  type FastifyInstance,
  type FastifyPluginCallback,
  type FastifyReply,
} from 'fastify';
import type { FastifyMultipartOptions } from '@fastify/multipart';
import sensible from '@fastify/sensible';
import type { BackupMetadata, LastRestore } from '@tracearr/shared';

const backupDir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  return fs.mkdtempSync(`${os.tmpdir()}/tracearr-backup-routes-`);
});

vi.mock('../../db/client.js', () => ({ db: { execute: vi.fn(), update: vi.fn() } }));
// The real plugin with a limit that a test can go over
vi.mock('@fastify/multipart', async (original) => {
  const { default: multipart } = await original<typeof import('@fastify/multipart')>();
  const small: FastifyPluginCallback<FastifyMultipartOptions> = (app, options, done) => {
    const limited = { ...options, limits: { fileSize: 8 } } as FastifyMultipartOptions;
    (multipart as unknown as typeof small)(app, limited, done);
  };
  return { default: Object.assign(small, { [Symbol.for('skip-override')]: true }) };
});
vi.mock('../../services/backup.js', async (original) => ({
  BACKUP_DIR: backupDir,
  reserveBackupFile: (await original<typeof import('../../services/backup.js')>())
    .reserveBackupFile,
  createBackup: vi.fn(),
  validateBackup: vi.fn(),
  listBackups: vi.fn(),
  listLeftoverRestorePoints: vi.fn(),
}));
vi.mock('../../services/restoreDatabase.js', () => ({
  availableTimescaleVersions: vi.fn(),
  checkRestore: vi.fn(),
  isSuperuser: vi.fn(),
  postgresVersion: vi.fn(() => Promise.resolve('18.4')),
  SUPERUSER_NEEDED: 'needs a superuser',
}));
vi.mock('../../services/restoreOrchestrator.js', () => ({
  isRestorePending: vi.fn(),
  orchestrateRestore: vi.fn(),
}));
vi.mock('../../serverState.js', () => ({ isRestoring: vi.fn() }));
vi.mock('../../jobs/backupQueue.js', () => ({ scheduleBackupJob: vi.fn() }));
vi.mock('../../services/settings.js', () => ({
  getBackupScheduleSettings: vi.fn(),
  getSetting: vi.fn(),
  resetSettingsCache: vi.fn(),
  setSettings: vi.fn(),
}));

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../../db/client.js';
import { listLeftoverRestorePoints, validateBackup } from '../../services/backup.js';
import {
  availableTimescaleVersions,
  checkRestore,
  isSuperuser,
} from '../../services/restoreDatabase.js';
import { isRestorePending, orchestrateRestore } from '../../services/restoreOrchestrator.js';
import { getSetting } from '../../services/settings.js';
import { isRestoring } from '../../serverState.js';
import { backupRoutes } from '../backup.js';

const filename = 'tracearr-backup-20261226-120000.zip';
const metadata = { database: { timescaleVersion: '2.28.5' } } as BackupMetadata;

const lastRestore: LastRestore = {
  at: '2026-12-26T12:00:00.000Z',
  backupCreatedAt: '2026-12-25T12:00:00.000Z',
  backupVersion: 'v3.4.0',
  outcome: 'failed',
  reason: 'pg_restore failed',
  keptDatabase: null,
};

const refusal = (why: { intact: boolean; errors: string[] }) => ({
  valid: false,
  metadata: null,
  ...why,
});

async function buildApp(isOwner = true): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('requireOwner', async (_request: unknown, reply: FastifyReply) => {
    if (!isOwner) await reply.forbidden('Owner access required');
  });
  await app.register(backupRoutes, { prefix: '/backup' });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  writeFileSync(join(backupDir, filename), '');
  vi.mocked(db.execute).mockResolvedValue({
    rows: [{ size: '10' }],
  } as never);
  vi.mocked(isSuperuser).mockResolvedValue(true);
  vi.mocked(isRestoring).mockReturnValue(false);
  vi.mocked(isRestorePending).mockReturnValue(false);
  vi.mocked(validateBackup).mockResolvedValue({
    valid: true,
    intact: true,
    metadata,
    errors: [],
  });
});

describe('POST /backup/restore', () => {
  const restore = async () =>
    (await buildApp()).inject({ method: 'POST', url: '/backup/restore', payload: { filename } });

  it('answers 400 with the reason and starts nothing when the server cannot load the backup', async () => {
    vi.mocked(checkRestore).mockResolvedValue({ ok: false, message: 'Update the database image.' });

    const response = await restore();

    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toBe('Update the database image.');
    expect(orchestrateRestore).not.toHaveBeenCalled();
  });

  it('answers 403 when the database user is no superuser', async () => {
    vi.mocked(isSuperuser).mockResolvedValue(false);

    const response = await restore();

    expect(response.statusCode).toBe(403);
    expect(response.json<{ message: string }>().message).toBe('needs a superuser');
    expect(orchestrateRestore).not.toHaveBeenCalled();
  });

  it('starts the restore at the version the check picked', async () => {
    vi.mocked(checkRestore).mockResolvedValue({ ok: true, loadAt: '2.28.3' });

    expect((await restore()).statusCode).toBe(200);

    expect(orchestrateRestore).toHaveBeenCalledWith(
      join(backupDir, filename),
      expect.anything(),
      metadata,
      '2.28.3'
    );
  });
});

describe('GET /backup/info', () => {
  it('reports how the last restore ended and what older versions left behind', async () => {
    vi.mocked(getSetting).mockResolvedValue(lastRestore);
    vi.mocked(availableTimescaleVersions).mockResolvedValue(['2.29.1', '2.28.3']);
    vi.mocked(listLeftoverRestorePoints).mockResolvedValue(['restore-point-20260711-120000.dump']);

    const response = await (await buildApp()).inject({ method: 'GET', url: '/backup/info' });

    expect(response.json()).toMatchObject({
      timescaleVersion: '2.29.1',
      timescaleVersions: ['2.29.1', '2.28.3'],
      lastRestore,
      leftoverRestorePoints: ['restore-point-20260711-120000.dump'],
    });
  });
});

describe('GET /backup/last-restore', () => {
  const read = async (isOwner?: boolean) =>
    (await buildApp(isOwner)).inject({ method: 'GET', url: '/backup/last-restore' });

  it('reports the last restore to the owner only', async () => {
    vi.mocked(getSetting).mockResolvedValue(lastRestore);

    expect((await read()).json()).toEqual({ lastRestore });
    expect((await read(false)).statusCode).toBe(403);
  });

  it.each([
    ['runs, whose record says failed until it ends', isRestoring],
    ['has put its data live and is not finished', isRestorePending],
  ])('reports nothing while a restore %s', async (_, underWay) => {
    vi.mocked(getSetting).mockResolvedValue(lastRestore);
    vi.mocked(underWay).mockReturnValue(true);

    expect((await read()).json()).toEqual({ lastRestore: null });
  });
});

describe('POST /backup/last-restore/dismiss', () => {
  const dismiss = async (payload: object, isOwner?: boolean) =>
    (await buildApp(isOwner)).inject({
      method: 'POST',
      url: '/backup/last-restore/dismiss',
      payload,
    });

  it('is for the owner only', async () => {
    expect((await dismiss({ at: lastRestore.at }, false)).statusCode).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses a call that does not say which restore', async () => {
    expect((await dismiss({})).statusCode).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses while a restore runs, whose record would carry it over to its end', async () => {
    vi.mocked(isRestoring).mockReturnValue(true);

    expect((await dismiss({ at: lastRestore.at })).statusCode).toBe(409);
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('POST /backup/upload', () => {
  const upload = async (content: string) =>
    (await buildApp()).inject({
      method: 'POST',
      url: '/backup/upload',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
      payload:
        '--b\r\nContent-Disposition: form-data; name="file"; filename="a.zip"\r\n' +
        `Content-Type: application/zip\r\n\r\n${content}\r\n--b--\r\n`,
    });
  const message = (response: { json: <T>() => T }) => response.json<{ message: string }>().message;

  it('leaves a backup from the same second alone, also when the upload is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 26, 12, 0, 0) });
    writeFileSync(join(backupDir, filename), 'the earlier one');
    vi.mocked(validateBackup).mockResolvedValue(refusal({ intact: false, errors: ['no'] }));

    const response = await upload('zip');
    vi.useRealTimers();

    expect(response.statusCode).toBe(400);
    expect(readdirSync(backupDir)).toEqual([filename]);
    expect(readFileSync(join(backupDir, filename), 'utf8')).toBe('the earlier one');
  });

  it.each([
    [
      { intact: false, errors: ['File is not a valid zip archive'] },
      'Invalid backup: File is not a valid zip archive',
    ],
    [{ intact: true, errors: ['Too new.', 'Update first.'] }, 'Too new. Update first.'],
  ])('calls only a damaged backup invalid: %j', async (result, expected) => {
    vi.mocked(validateBackup).mockResolvedValue(refusal(result));

    expect(message(await upload('zip'))).toBe(expected);
  });

  it('says that a file is too large, and what works, instead of calling it damaged', async () => {
    const response = await upload('longer than the limit of this test');

    expect(response.statusCode).toBe(413);
    expect(message(response)).toMatch(/larger than 500 MB.*docker cp/);
    expect(validateBackup).not.toHaveBeenCalled();
    expect(readdirSync(backupDir)).toEqual([filename]);
  });
});
