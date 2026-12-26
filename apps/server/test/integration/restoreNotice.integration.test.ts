import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import sensible from '@fastify/sensible';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LastRestore } from '@tracearr/shared';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-restore-notice-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
}));

import { closeAuth } from '../../src/lib/auth.js';
import { backupRoutes } from '../../src/routes/backup.js';
import { setServerMode } from '../../src/serverState.js';
import { confirmRestore, orchestrateRestore } from '../../src/services/restoreOrchestrator.js';
import {
  HOOK_TIMEOUT,
  backUpInUse,
  copyDatabase,
  databaseName,
  dropOwnDatabases,
  fakeApp,
  queryIn,
  seedPlays,
  useDatabase,
  useWorkerDatabase,
} from './restoreFixtures.js';

const live = databaseName('live');
let app: FastifyInstance;
let backup: Awaited<ReturnType<typeof backUpInUse>>;

const loadAt = () => backup.metadata.database.timescaleVersion;

async function failedRestore(): Promise<void> {
  await orchestrateRestore(join(backupDir, 'gone.zip'), fakeApp(), backup.metadata, loadAt());
}

async function finishedRestore(): Promise<void> {
  await orchestrateRestore(backup.zip, fakeApp(), backup.metadata, loadAt());
  await confirmRestore(fakeApp().log);
  setServerMode('ready');
}

async function shown(): Promise<LastRestore | null> {
  const response = await app.inject({ method: 'GET', url: '/backup/last-restore' });
  const { lastRestore } = response.json<{ lastRestore: LastRestore | null }>();
  return lastRestore?.dismissed ? null : lastRestore;
}

const dismiss = (at: string) =>
  app.inject({ method: 'POST', url: '/backup/last-restore/dismiss', payload: { at } });

beforeAll(async () => {
  await copyDatabase(live);
  await seedPlays(live, 50);
  await useDatabase(live);
  backup = await backUpInUse();

  app = Fastify({ logger: false });
  await app.register(sensible);
  app.decorate('requireOwner', () => Promise.resolve());
  await app.register(backupRoutes, { prefix: '/backup' });
}, HOOK_TIMEOUT);

afterAll(async () => {
  setServerMode('ready');
  await app.close();
  await closeAuth();
  await useWorkerDatabase();
  await dropOwnDatabases();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await queryIn(live, `DELETE FROM settings WHERE name = 'lastRestore'`);
  await useDatabase(live);
});

describe('dismissing the notice about the last restore', () => {
  it('does nothing when nothing was ever restored', async () => {
    expect((await dismiss(new Date().toISOString())).statusCode).toBe(204);

    expect(await shown()).toBeNull();
    expect(await queryIn(live, `SELECT 1 FROM settings WHERE name = 'lastRestore'`)).toEqual([]);
  });

  it.each([
    ['fails', failedRestore, 'failed'],
    ['finishes', finishedRestore, 'restored'],
  ] as const)(
    'holds until the next restore %s',
    async (_, restoreAgain, outcome) => {
      await failedRestore();
      const first = await shown();
      expect(first).toMatchObject({ outcome: 'failed' });

      expect((await dismiss(first!.at)).statusCode).toBe(204);
      expect(await shown()).toBeNull();

      await restoreAgain();
      expect(await shown()).toMatchObject({ outcome });
    },
    HOOK_TIMEOUT
  );

  it('keeps the notice of a restore that ended after the one being dismissed', async () => {
    await failedRestore();
    const first = await shown();
    await failedRestore();

    expect((await dismiss(first!.at)).statusCode).toBe(204);

    expect((await shown())?.at).not.toBe(first!.at);
    expect(await shown()).toMatchObject({ outcome: 'failed' });
  });
});
