/**
 * A restore cut off while it loads, while it is swapped back, and between the steps that follow a
 * swap. The next start has the data from before or the restored data, and nothing left over.
 */

import { rm } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-interrupted-${process.pid}`;
  return process.env.BACKUP_DIR;
});

const steps = vi.hoisted(() => ({ onStep: (_step: string): void => undefined }));

vi.mock('../../src/services/backup.js', async (original) => {
  const actual = await original<typeof import('../../src/services/backup.js')>();
  return {
    ...actual,
    // Its files are machine-wide under /tmp, outside this suite's reach
    cleanupTailscaleState: vi.fn(),
    purgeRedisKeys: async () => {
      steps.onStep('purging Redis');
      return actual.purgeRedisKeys();
    },
  };
});
vi.mock('../../src/db/migrationRunner.js', async (original) => {
  const actual = await original<typeof import('../../src/db/migrationRunner.js')>();
  return {
    ...actual,
    runMigrationsGuarded: async (folder: string) => {
      steps.onStep('migrations');
      return actual.runMigrationsGuarded(folder);
    },
  };
});
vi.mock('../../src/plugins/auth.js', () => ({
  loadJwtRevokeSettings: () => {
    steps.onStep('reading the revocation time');
    return Promise.resolve();
  },
}));
vi.mock('../../src/db/timescale.js', async (original) => {
  const actual = await original<typeof import('../../src/db/timescale.js')>();
  return {
    ...actual,
    initTimescaleDB: async () => {
      steps.onStep('TimescaleDB setup');
      return actual.initTimescaleDB();
    },
  };
});

import { markRestore, swapBack, swapIn } from '../../src/services/restoreDatabase.js';
import { resumeRestore } from '../../src/services/restoreOrchestrator.js';
import { contents, fakeApp, HOOK_TIMEOUT } from './restoreFixtures.js';
import {
  BACKUP_PLAYS,
  copyLoaded,
  dataAfterNextStart,
  killBeforeEachStatement,
  killer,
  live,
  LIVE_PLAYS,
  LOOP_TIMEOUT,
  load,
  resetLive,
  setUpSources,
  tearDownSources,
} from './restoreKillHarness.js';

beforeAll(setUpSources, HOOK_TIMEOUT);

afterEach(() => {
  killer.revive();
  steps.onStep = () => undefined;
});

afterAll(async () => {
  await tearDownSources();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

describe('a restore cut off at any moment', () => {
  it.each(['purging Redis', 'migrations', 'reading the revocation time', 'TimescaleDB setup'])(
    'has the restored data when it was cut off before %s',
    async (step) => {
      await resetLive();
      await swapIn(await copyLoaded());
      steps.onStep = (reached) => {
        if (reached === step) killer.kill(step);
      };

      await expect(resumeRestore(fakeApp().log)).rejects.toThrow();
      steps.onStep = () => undefined;

      expect(await dataAfterNextStart()).toBe('restored');
    },
    60_000
  );

  it('sees that a swap went through when only the answer to it was lost', async () => {
    await resetLive();
    const loaded = await copyLoaded();
    const original = pg.Client.prototype.query as unknown as (
      this: pg.Client,
      ...args: unknown[]
    ) => Promise<unknown>;
    let lost = false;
    pg.Client.prototype.query = async function (this: pg.Client, ...args: unknown[]) {
      const answer = await original.apply(this, args);
      if (args[0] === 'COMMIT' && !lost) {
        lost = true;
        throw new Error('Connection terminated unexpectedly');
      }
      return answer;
    } as unknown as typeof pg.Client.prototype.query;
    try {
      await swapIn(loaded);
    } finally {
      pg.Client.prototype.query = original as unknown as typeof pg.Client.prototype.query;
    }

    expect(lost).toBe(true);
    expect((await contents(live)).plays).toBe(BACKUP_PLAYS);
    expect((await contents(`${live}_before_restore`)).plays).toBe(LIVE_PLAYS);
  }, 60_000);

  it(
    'has the old data when it was still loading',
    async () => {
      const outcomes = await killBeforeEachStatement(() => Promise.resolve(), load);

      expect(outcomes).toMatch(/^(old ?){8,}$/);
    },
    LOOP_TIMEOUT
  );

  it(
    'has the old data from the moment the restored data is given up',
    async () => {
      let id: string;
      const outcomes = await killBeforeEachStatement(
        async () => {
          id = await swapIn(await copyLoaded());
        },
        async () => {
          await markRestore(id, { verdict: 'undo', reason: 'damaged row' });
          await swapBack(id, 'damaged row');
        }
      );

      expect(outcomes).toMatch(/^restored (old ?){6,}$/);
    },
    LOOP_TIMEOUT
  );
});
