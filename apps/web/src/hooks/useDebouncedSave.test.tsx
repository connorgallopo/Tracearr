import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/api', () => ({ api: { settings: { get: vi.fn(), update: vi.fn() } } }));

import { api } from '@/lib/api';
import { useSettings } from './queries';
import { useDebouncedSave } from './useDebouncedSave';

const DELAY = 20;
const settle = (ms = 200) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

let stored: number;
let failing: boolean;
const sent = () => vi.mocked(api.settings.update).mock.calls.map(([body]) => body.pollerIntervalMs);

async function setup(options: { delay?: number; transform?: (ms: number) => number } = {}) {
  const client = new QueryClient();
  const view = renderHook(
    () =>
      useDebouncedSave('pollerIntervalMs', useSettings().data?.pollerIntervalMs, {
        delay: DELAY,
        ...options,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  await waitFor(() => expect(view.result.current.value).toBe(stored));
  return view;
}

type Pair = 'pollerEnabled' | 'usePlexGeoip';

/** Two switches of one page, with a server that takes `answerMs` for each and fails the listed ones. */
async function setupPair() {
  const server = {
    stored: { pollerEnabled: true, usePlexGeoip: false } as Record<Pair, boolean>,
    failing: new Set<string>(),
    answerMs: {} as Partial<Record<Pair, number>>,
    sent: [] as string[],
  };
  vi.mocked(api.settings.get).mockImplementation(async () => ({ ...server.stored }) as never);
  vi.mocked(api.settings.update).mockImplementation(async (body) => {
    const [[key, value]] = Object.entries(body) as [[Pair, boolean]];
    server.sent.push(`${key}=${value}`);
    const fails = server.failing.has(key);
    await new Promise((resolve) => setTimeout(resolve, server.answerMs[key] ?? 60));
    if (fails) throw new Error('server said no');
    server.stored[key] = value;
    return { ...server.stored } as never;
  });
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const { result } = renderHook(
    () => {
      const settings = useSettings().data;
      const options = { delay: DELAY };
      return {
        pollerEnabled: useDebouncedSave('pollerEnabled', settings?.pollerEnabled, options),
        usePlexGeoip: useDebouncedSave('usePlexGeoip', settings?.usePlexGeoip, options),
      };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  await waitFor(() => expect(result.current.pollerEnabled.value).toBe(true));
  return { server, result };
}

describe('two settings saved at the same time', () => {
  beforeEach(() => vi.clearAllMocks());

  const orders: [Pair, Pair][] = [
    ['pollerEnabled', 'usePlexGeoip'],
    ['usePlexGeoip', 'pollerEnabled'],
  ];
  const typed = { pollerEnabled: false, usePlexGeoip: true };
  const original = { pollerEnabled: true, usePlexGeoip: false };

  async function change(result: Awaited<ReturnType<typeof setupPair>>['result'], keys: Pair[]) {
    for (const key of keys) {
      act(() => result.current[key].setValue(typed[key]));
      await settle(10);
    }
  }

  it.each(orders)('both fail, %s first: retry sends each of them', async (first, second) => {
    const { server, result } = await setupPair();
    server.failing = new Set([first, second]);
    await change(result, [first, second]);
    await settle();
    for (const key of [first, second]) {
      expect(result.current[key]).toMatchObject({ value: typed[key], status: 'error' });
    }

    server.failing.clear();
    for (const key of [first, second]) {
      act(() => result.current[key].retry());
      await settle();
      expect(result.current[key]).toMatchObject({ value: typed[key], status: 'saved' });
      expect(server.stored[key]).toBe(typed[key]);
    }
    expect(server.sent).toHaveLength(4);
  });

  it.each(orders)('both fail, %s first: reset shows what is stored', async (first, second) => {
    const { server, result } = await setupPair();
    server.failing = new Set([first, second]);
    await change(result, [first, second]);
    await settle();
    for (const key of [first, second]) {
      act(() => result.current[key].reset());
      await settle();
      expect(result.current[key]).toMatchObject({ value: original[key], status: 'idle' });
    }
    expect(server.stored).toEqual(original);
    expect(server.sent).toHaveLength(2);
  });

  it.each([
    ['fails before the other is saved', 60, 200],
    ['fails after the other is saved', 200, 60],
  ])('one that %s leaves the other alone', async (_when, failMs, saveMs) => {
    const { server, result } = await setupPair();
    server.failing.add('pollerEnabled');
    server.answerMs = { pollerEnabled: failMs, usePlexGeoip: saveMs };
    await change(result, ['pollerEnabled', 'usePlexGeoip']);
    await settle(400);
    expect(result.current.pollerEnabled).toMatchObject({ value: false, status: 'error' });
    expect(result.current.usePlexGeoip).toMatchObject({ value: true, status: 'saved' });
    expect(server.stored).toEqual({ pollerEnabled: true, usePlexGeoip: true });
  });
});

describe('useDebouncedSave', () => {
  afterEach(() => vi.useRealTimers());

  beforeEach(() => {
    vi.clearAllMocks();
    stored = 1000;
    failing = false;
    vi.mocked(api.settings.get).mockImplementation(
      async () => ({ pollerIntervalMs: stored }) as never
    );
    vi.mocked(api.settings.update).mockImplementation(async (body) => {
      if (failing) throw new Error('server said no');
      stored = body.pollerIntervalMs!;
      return { pollerIntervalMs: stored } as never;
    });
  });

  it.each([0, DELAY])(
    'sends a value that fails once (delay %i) and keeps the error',
    async (delay) => {
      failing = true;
      const { result } = await setup({ delay });
      act(() => result.current.setValue(2000));
      await settle();
      expect(sent()).toEqual([2000]);
      expect(result.current).toMatchObject({
        value: 2000,
        status: 'error',
        errorMessage: 'server said no',
      });
    }
  );

  it('sends again after a change', async () => {
    failing = true;
    const { result } = await setup();
    act(() => result.current.setValue(2000));
    await settle();
    failing = false;
    act(() => result.current.setValue(3000));
    await settle();
    expect(sent()).toEqual([2000, 3000]);
    expect(result.current).toMatchObject({ value: 3000, status: 'saved', errorMessage: null });
  });

  it('sends again on retry, with the value the first try sent', async () => {
    failing = true;
    const { result } = await setup({ transform: (ms) => Math.max(5000, ms) });
    act(() => result.current.setValue(2000));
    await settle();
    expect(result.current.value).toBe(5000);
    failing = false;
    act(() => result.current.retry());
    await settle();
    expect(sent()).toEqual([5000, 5000]);
    expect(result.current).toMatchObject({ value: 5000, status: 'saved', errorMessage: null });
  });

  it('drops the error on the way back to the stored value and sends the failed one again after', async () => {
    failing = true;
    const { result } = await setup();
    act(() => result.current.setValue(2000));
    await settle();
    act(() => result.current.setValue(1000));
    await settle();
    expect(sent()).toEqual([2000]);
    expect(result.current).toMatchObject({ value: 1000, status: 'idle', errorMessage: null });
    act(() => result.current.setValue(2000));
    await settle();
    expect(sent()).toEqual([2000, 2000]);
  });

  it('goes back to the stored value on reset', async () => {
    failing = true;
    const { result } = await setup();
    act(() => result.current.setValue(2000));
    await settle();
    act(() => result.current.reset());
    await settle();
    expect(result.current).toMatchObject({ value: 1000, status: 'idle', errorMessage: null });
    expect(sent()).toEqual([2000]);
  });

  it.each(['saves', 'fails'])(
    'keeps a newer value when the answer to the one before %s late',
    async (outcome) => {
      let answer = () => undefined as void;
      vi.mocked(api.settings.update).mockImplementationOnce(
        (body) =>
          new Promise((resolve, reject) => {
            answer = () => {
              if (outcome === 'fails') return reject(new Error('server said no'));
              stored = body.pollerIntervalMs!;
              resolve({ pollerIntervalMs: stored } as never);
            };
          })
      );
      const { result } = await setup();
      act(() => result.current.setValue(2000));
      await settle(DELAY * 3);
      act(() => result.current.setValue(3000));
      await settle(DELAY * 5);
      expect(sent()).toEqual([2000]);

      act(() => answer());
      await act(async () => undefined);
      expect(result.current.value).toBe(3000);
      await settle();
      expect(sent()).toEqual([2000, 3000]);
      expect(stored).toBe(3000);
      expect(result.current).toMatchObject({ value: 3000, status: 'saved', errorMessage: null });
    }
  );

  it('saves a newer value even when the page is left while the one before is on its way', async () => {
    const answers: (() => void)[] = [];
    vi.mocked(api.settings.update).mockImplementation(
      (body) =>
        new Promise((resolve) => {
          answers.push(() => {
            stored = body.pollerIntervalMs!;
            resolve({ pollerIntervalMs: stored } as never);
          });
        })
    );
    const { result, unmount } = await setup();
    act(() => result.current.setValue(2000));
    await settle(DELAY * 3);
    act(() => result.current.setValue(3000));
    await settle(DELAY * 3);
    unmount();
    expect(sent()).toEqual([2000]);
    answers[0]!();
    await waitFor(() => expect(sent()).toEqual([2000, 3000]));
    answers[1]!();
    await waitFor(() => expect(stored).toBe(3000));
  });

  it('gives up on a save without an answer, and lets a late one win', async () => {
    let answer = () => undefined as void;
    const { result } = await setup();
    vi.useFakeTimers();
    vi.mocked(api.settings.update).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => {
            stored = 2000;
            resolve({ pollerIntervalMs: stored } as never);
          };
        })
    );
    act(() => result.current.setValue(2000));
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(result.current.status).toBe('saving');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(result.current).toMatchObject({
      value: 2000,
      status: 'error',
      errorMessage: 'common:errors.connectionFailed',
    });

    answer();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(result.current).toMatchObject({ value: 2000, status: 'idle', errorMessage: null });
    act(() => result.current.retry());
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(sent()).toEqual([2000]);
  });

  it('sends a newer value once the save before it is given up', async () => {
    const { result } = await setup();
    vi.useFakeTimers();
    vi.mocked(api.settings.update).mockImplementationOnce(() => new Promise(() => undefined));
    act(() => result.current.setValue(2000));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    act(() => result.current.setValue(3000));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(sent()).toEqual([2000]);
    await act(() => vi.advanceTimersByTimeAsync(14_500));
    expect(sent()).toEqual([2000, 3000]);
    expect(result.current).toMatchObject({ value: 3000, status: 'saved', errorMessage: null });
  });

  it('takes over a value that changed on the server', async () => {
    const { result } = await setup();
    act(() => result.current.setValue(2000));
    vi.mocked(api.settings.update).mockImplementationOnce(async () => {
      stored = 2500;
      return { pollerIntervalMs: stored } as never;
    });
    await settle();
    expect(result.current.value).toBe(2500);
    expect(sent()).toEqual([2000]);
  });
});
