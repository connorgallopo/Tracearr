import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SettingsResponse } from '@tracearr/shared';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({ api: { settings: { get: vi.fn(), update: vi.fn() } } }));

import { toast } from 'sonner';
import { api, type SettingsUpdate } from '@/lib/api';
import { useSettings, useUpdateSettings } from './useSettings';

let stored: SettingsResponse;
/** Settles the oldest save that is still on its way. */
let answers: ((ok: boolean) => void)[];

const loginMethods = { local: true, plex: true, oidc: true, tofa: true, member: false };

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const { result } = renderHook(
    () => ({
      settings: useSettings().data,
      one: useUpdateSettings(),
      two: useUpdateSettings({ silent: true }),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  await waitFor(() => expect(result.current.settings).toBeDefined());
  const save = async (by: 'one' | 'two', update: SettingsUpdate) => {
    act(() => result.current[by].mutate(update));
    await waitFor(() => expect(result.current[by].isPending).toBe(true));
  };
  const answer = async (index: number, ok: boolean) => {
    await act(async () => answers[index]!(ok));
    await waitFor(() =>
      expect(result.current.one.isPending && result.current.two.isPending).toBe(false)
    );
  };
  return { result, save, answer };
}

describe('useUpdateSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answers = [];
    stored = {
      tautulliUrl: null,
      tautulliApiKey: null,
      unitSystem: 'metric',
      loginMethods,
    } as never;
    vi.mocked(api.settings.get).mockImplementation(async () => structuredClone(stored));
    vi.mocked(api.settings.update).mockImplementation(
      (update) =>
        new Promise((resolve, reject) => {
          answers.push((ok) => {
            if (!ok) return reject(new Error('server said no'));
            stored = {
              ...stored,
              ...update,
              loginMethods: { ...stored.loginMethods, ...update.loginMethods },
            };
            resolve(structuredClone(stored));
          });
        })
    );
  });

  it('shows what is being saved and undoes every setting of a call that fails', async () => {
    const { result, save, answer } = await setup();
    await save('one', { tautulliUrl: 'http://tautulli', tautulliApiKey: 'key' });
    await save('two', { unitSystem: 'imperial' });
    expect(result.current.settings).toMatchObject({
      tautulliUrl: 'http://tautulli',
      tautulliApiKey: 'key',
      unitSystem: 'imperial',
    });

    await answer(0, false);
    expect(result.current.settings).toMatchObject({
      tautulliUrl: null,
      tautulliApiKey: null,
      unitSystem: 'imperial',
    });
    expect(toast.error).toHaveBeenCalledTimes(1);

    await answer(1, true);
    await waitFor(() => expect(result.current.two.isSuccess).toBe(true));
    expect(result.current.settings).toEqual(stored);
  });

  it.each([
    [0, 1],
    [1, 0],
  ])('undoes one sign-in switch and keeps the other (answers %i, %i)', async (first, second) => {
    const { result, save, answer } = await setup();
    await save('one', { loginMethods: { plex: false } });
    await save('two', { loginMethods: { tofa: false } });
    await answer(first, first === 1);
    await answer(second, second === 1);
    await waitFor(() => expect(result.current.two.isSuccess).toBe(true));
    expect(result.current.settings?.loginMethods).toEqual({ ...loginMethods, tofa: false });
    expect(stored.loginMethods.tofa).toBe(false);
  });
});
