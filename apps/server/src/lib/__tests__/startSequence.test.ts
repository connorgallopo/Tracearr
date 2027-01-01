import type { FastifyBaseLogger } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisAnswers = vi.hoisted(() => ({ connect: (): Promise<void> => Promise.resolve() }));

vi.mock('ioredis', () => ({
  Redis: class {
    on = vi.fn();
    connect = () => redisAnswers.connect();
    ping = vi.fn().mockResolvedValue('PONG');
    disconnect = vi.fn();
  },
}));
vi.mock('../../db/client.js', () => ({
  canStartOnDatabase: vi.fn(),
  checkDatabaseConnection: vi.fn(),
}));
vi.mock('../../db/extensionUpdate.js', () => ({
  canUpdateTimescale: vi.fn(),
  pendingTimescaleUpdate: vi.fn(),
}));
vi.mock('../../services/databaseDump.js', () => ({ whileNoJobRuns: vi.fn() }));
vi.mock('../../services/settings.js', () => ({ getSetting: vi.fn() }));
vi.mock('../../services/restoreOrchestrator.js', () => ({
  confirmRestore: vi.fn(),
  handleFailedStart: vi.fn(),
  isRestorePending: vi.fn(),
}));

import { canStartOnDatabase, checkDatabaseConnection } from '../../db/client.js';
import { canUpdateTimescale, pendingTimescaleUpdate } from '../../db/extensionUpdate.js';
import {
  getServerMode,
  setRedisHealthy,
  setRestoring,
  setServerMode,
  setServicesInitialized,
} from '../../serverState.js';
import { whileNoJobRuns } from '../../services/databaseDump.js';
import {
  confirmRestore,
  handleFailedStart,
  isRestorePending,
} from '../../services/restoreOrchestrator.js';
import {
  handleRedisReady,
  runDatabaseHealthCheck,
  runStart,
  startRecoveryLoop,
  stopRecoveryLoop,
} from '../startSequence.js';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const order: string[] = [];
const steps = {
  initializeServices: vi.fn(),
  initializePostListen: vi.fn(),
};
const refresh = { found: vi.fn(), lost: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  order.length = 0;
  steps.initializeServices.mockImplementation(async () => void order.push('services'));
  steps.initializePostListen.mockImplementation(async () => void order.push('post-listen'));
  vi.mocked(confirmRestore).mockImplementation(async () => void order.push('confirm'));
  vi.mocked(handleFailedStart).mockResolvedValue(null);
  vi.mocked(canStartOnDatabase).mockResolvedValue(true);
  vi.mocked(checkDatabaseConnection).mockResolvedValue(true);
  vi.mocked(pendingTimescaleUpdate).mockResolvedValue(null);
  vi.mocked(whileNoJobRuns).mockImplementation((_, run) => run());
  setServerMode('maintenance');
  setServicesInitialized(false);
  setRestoring(false);
});

afterEach(() => {
  stopRecoveryLoop();
  vi.useRealTimers();
});

describe('runStart', () => {
  it('gives up the data from before a restore only after a whole start', async () => {
    await runStart(log, steps);

    expect(order).toEqual(['services', 'post-listen', 'confirm']);
  });

  it.each(['initializeServices', 'initializePostListen'] as const)(
    'never confirms a restore when %s fails, and tries again a minute later',
    async (step) => {
      const failure = new Error('damaged row');
      steps[step].mockRejectedValueOnce(failure);

      await runStart(log, steps);

      expect(confirmRestore).not.toHaveBeenCalled();
      expect(handleFailedStart).toHaveBeenCalledWith(log, failure);
      expect(getServerMode()).toBe('maintenance');
      await vi.advanceTimersByTimeAsync(59_000);
      expect(confirmRestore).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(confirmRestore).toHaveBeenCalledTimes(1);
    }
  );

  it('tries again as soon as the restore asks for it', async () => {
    steps.initializeServices.mockRejectedValueOnce(new Error('lock timeout'));
    vi.mocked(handleFailedStart).mockResolvedValue(20_000);

    await runStart(log, steps);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(confirmRestore).toHaveBeenCalledTimes(1);
  });

  it('is in maintenance before a failed start is handled, so services are down by then', async () => {
    steps.initializePostListen.mockImplementationOnce(() => {
      setServerMode('ready');
      return Promise.reject(new Error('damaged row'));
    });
    vi.mocked(handleFailedStart).mockImplementation(() => {
      order.push(getServerMode());
      return Promise.resolve(null);
    });

    await runStart(log, steps);

    expect(order).toEqual(['services', 'maintenance']);
  });
});

describe('the recovery loop', () => {
  it('starts nothing while a restore runs', async () => {
    setRestoring(true);
    startRecoveryLoop(log, steps);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(canStartOnDatabase).not.toHaveBeenCalled();
    expect(steps.initializeServices).not.toHaveBeenCalled();

    setRestoring(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(steps.initializeServices).toHaveBeenCalledTimes(1);
  });

  it('asks Redis again when an answer never came', async () => {
    const answers = [new Promise<void>(() => undefined), Promise.resolve()];
    vi.spyOn(redisAnswers, 'connect').mockImplementation(() => answers.shift()!);
    startRecoveryLoop(log, steps);

    await vi.advanceTimersByTimeAsync(40_000);

    expect(order).toEqual(['services', 'post-listen', 'confirm']);
  });

  it('counts nothing as a start while the database is away', async () => {
    vi.mocked(canStartOnDatabase).mockResolvedValue(false);
    startRecoveryLoop(log, steps);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(steps.initializeServices).not.toHaveBeenCalled();
    expect(handleFailedStart).not.toHaveBeenCalled();
  });
});

describe('the health check of a running server', () => {
  beforeEach(() => {
    setServicesInitialized(true);
    setRedisHealthy(true);
    setServerMode('ready');
  });

  it('starts again when the database server got a newer TimescaleDB, and stays down until then', async () => {
    vi.mocked(pendingTimescaleUpdate).mockResolvedValue('changed');

    await runDatabaseHealthCheck(log, refresh);

    expect(getServerMode()).toBe('maintenance');
    expect(refresh.found).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be done yet', false, false, 1],
    ['waits for a restore that is being finished', true, true, 0],
  ])('serves on when an update %s', async (_, possible, restoring, tries) => {
    vi.mocked(pendingTimescaleUpdate).mockResolvedValue('retry');
    vi.mocked(canUpdateTimescale).mockResolvedValue(possible);
    vi.mocked(isRestorePending).mockReturnValue(restoring);

    await runDatabaseHealthCheck(log, refresh);

    expect(canUpdateTimescale).toHaveBeenCalledTimes(tries);
    expect(getServerMode()).toBe('ready');
    expect(refresh.found).toHaveBeenCalledTimes(1);
  });

  it('goes on when the version cannot be read', async () => {
    vi.mocked(pendingTimescaleUpdate).mockRejectedValue(new Error('canceled'));

    await runDatabaseHealthCheck(log, refresh);

    expect(getServerMode()).toBe('ready');
    expect(refresh.found).toHaveBeenCalledTimes(1);
  });
});

describe('a connection check that is still running when a restore begins', () => {
  beforeEach(() => {
    setServicesInitialized(true);
    setRedisHealthy(true);
    vi.mocked(checkDatabaseConnection).mockImplementation(() => {
      setServicesInitialized(false);
      setServerMode('maintenance');
      return Promise.resolve(true);
    });
  });

  it('does not end maintenance when Redis reconnected', async () => {
    await handleRedisReady(log);

    expect(checkDatabaseConnection).toHaveBeenCalledTimes(1);
    expect(getServerMode()).toBe('maintenance');
  });

  it('does not end maintenance when the health check found the database', async () => {
    setServerMode('ready');

    await runDatabaseHealthCheck(log, refresh);

    expect(checkDatabaseConnection).toHaveBeenCalledTimes(1);
    expect(getServerMode()).toBe('maintenance');
    expect(refresh.found).not.toHaveBeenCalled();
  });
});
