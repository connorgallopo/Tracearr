import type { ComponentType } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SettingsResponse } from '@tracearr/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { role: 'owner' } }) }));
vi.mock('@/lib/api', () => {
  const known: Record<string, Record<string, unknown>> = {
    settings: { get: vi.fn(), update: vi.fn() },
    servers: { list: async () => [{ id: 's1', name: 'Home', type: 'plex', url: 'http://home' }] },
  };
  const pending = () => new Promise(() => undefined);
  const group = (calls: Record<string, unknown> = {}) =>
    new Proxy(calls, { get: (target, name: string) => target[name] ?? pending });
  return {
    API_BASE_URL: '/api/v1',
    api: new Proxy({}, { get: (_target, name: string) => group(known[name]) }),
  };
});

import { api } from '@/lib/api';
import { MemberLogin } from './access/MemberLogin';
import { RemoteAccess } from './access/RemoteAccess';
import { Api } from './data/Api';
import { Behavior } from './general/Behavior';
import { Locale } from './general/Locale';
import { Posters } from './servers/Posters';

for (const name of ['hasPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const) {
  Element.prototype[name] ??= () => false;
}

const settings = {
  loginMethods: { local: true, plex: true, oidc: true, tofa: true, member: true },
  unitSystem: 'metric',
  pollerEnabled: true,
  pollerIntervalMs: 15_000,
  usePlexGeoip: false,
  externalUrl: 'https://tracearr.example.com',
  pluginUpdateCheckEnabled: true,
  serverUpdateCheckEnabled: true,
  watchedThresholdMovie: 85,
  watchedThresholdTv: 85,
  watchedThresholdMusic: 85,
  publicApiRateLimitPerMinute: 240,
  imagePrecacheEnabled: true,
  preferredPosterServerId: 's1',
  memberServerActivity: false,
} as SettingsResponse;

const toggle = async (field: HTMLElement) => userEvent.click(field);
const type = async (field: HTMLElement) => userEvent.type(field, '1');
const pick = async (field: HTMLElement) => {
  await userEvent.click(field);
  const options = await screen.findAllByRole('option');
  await userEvent.click(options.find((o) => o.getAttribute('aria-selected') !== 'true')!);
};

/** Every setting that saves by itself; the map choice has the same test beside its card. */
const FIELDS: [keyof SettingsResponse, ComponentType, (field: HTMLElement) => Promise<void>][] = [
  ['pollerEnabled', Behavior, toggle],
  ['pollerIntervalMs', Behavior, type],
  ['usePlexGeoip', Behavior, toggle],
  ['pluginUpdateCheckEnabled', Behavior, toggle],
  ['serverUpdateCheckEnabled', Behavior, toggle],
  ['unitSystem', Locale, pick],
  ['externalUrl', RemoteAccess, type],
  ['memberServerActivity', MemberLogin, toggle],
  ['watchedThresholdMovie', Api, type],
  ['watchedThresholdTv', Api, type],
  ['watchedThresholdMusic', Api, type],
  ['publicApiRateLimitPerMinute', Api, type],
  ['preferredPosterServerId', Posters, pick],
  ['imagePrecacheEnabled', Posters, toggle],
];

describe('a setting that fails to save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.settings.get).mockResolvedValue(settings);
    vi.mocked(api.settings.update).mockRejectedValue(new Error('server said no'));
  });

  it.each(FIELDS)('%s says so and offers a retry', async (key, Page, change) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Page />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const field = await waitFor(() => {
      const found = document.getElementById(key);
      expect(found).not.toBeNull();
      return found!;
    });
    await waitFor(() => expect(api.settings.get).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    await change(field);

    const alert = await screen.findByText('server said no', {}, { timeout: 3000 });
    expect(alert).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.settings.update).toHaveBeenCalledTimes(2));
    const [first, second] = vi.mocked(api.settings.update).mock.calls;
    expect(Object.keys(first![0])).toEqual([key]);
    expect(second).toEqual(first);
    expect(await screen.findByText('server said no')).toBeInTheDocument();
  });
});
