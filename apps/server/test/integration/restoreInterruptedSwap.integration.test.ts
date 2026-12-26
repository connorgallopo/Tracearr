/**
 * A restore cut off before every change from the swap to its end, then started again. The commit
 * of the swap is the only moment the data changes.
 */

import { rm } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const backupDir = vi.hoisted(() => {
  process.env.BACKUP_DIR = `${process.env.TMPDIR ?? '/tmp/'}tracearr-interrupted-${process.pid}`;
  return process.env.BACKUP_DIR;
});

// Its files are machine-wide under /tmp, outside this suite's reach
vi.mock('../../src/services/backup.js', async (original) => ({
  ...(await original<typeof import('../../src/services/backup.js')>()),
  cleanupTailscaleState: vi.fn(),
}));

import { swapIn } from '../../src/services/restoreDatabase.js';
import {
  copyLoaded,
  killBeforeEachStatement,
  LOOP_TIMEOUT,
  setUpSources,
  start,
  tearDownSources,
} from './restoreKillHarness.js';
import { HOOK_TIMEOUT } from './restoreFixtures.js';

beforeAll(setUpSources, HOOK_TIMEOUT);

afterAll(async () => {
  await tearDownSources();
  await rm(backupDir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

it(
  'has the old data up to the swap and the restored data after it',
  async () => {
    let loaded: Awaited<ReturnType<typeof copyLoaded>>;
    const outcomes = await killBeforeEachStatement(
      async () => (loaded = await copyLoaded()),
      async () => {
        await swapIn(loaded);
        await start();
      }
    );

    expect(outcomes).toMatch(/^(old ){5,}(restored ?){5,}$/);
  },
  LOOP_TIMEOUT
);
