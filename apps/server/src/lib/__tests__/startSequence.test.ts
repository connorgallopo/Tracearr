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
vi.mock('../../db/client.js', () => ({ checkDatabaseConnection: vi.fn() }));
vi.mock('../../services/restoreOrchestrator.js', () => ({
  confirmRestore: vi.fn(),
  handleFailedStart: vi.fn(),
}));

import { checkDatabaseConnection } from '../../db/client.js';
import {
  getServerMode,
  setRedisHealthy,
  setRestoring,
  setServerMode,
  setServicesInitialized,
} from '../../serverState.js';
import { confirmRestore, handleFailedStart } from '../../services/restoreOrchestrator.js';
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
  vi.mocked(checkDatabaseConnection).mockResolvedValue(true);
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
    expect(checkDatabaseConnection).not.toHaveBeenCalled();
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
    vi.mocked(checkDatabaseConnection).mockResolvedValue(false);
    startRecoveryLoop(log, steps);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(steps.initializeServices).not.toHaveBeenCalled();
    expect(handleFailedStart).not.toHaveBeenCalled();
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
