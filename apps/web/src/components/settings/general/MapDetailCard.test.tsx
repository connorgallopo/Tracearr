import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MapDetail, MapDetailStatus } from '@tracearr/shared';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      [key, ...Object.values(values ?? {})].join(' '),
  }),
}));
vi.mock('@/lib/api', () => ({
  api: { settings: { get: vi.fn(), update: vi.fn(), getMapDetail: vi.fn(), retryMap: vi.fn() } },
}));

import { api } from '@/lib/api';
import { MapDetailCard } from './MapDetailCard';

const idle: MapDetailStatus = {
  inUse: 'standard',
  sizes: { standard: 191_232_673, full: 566_255_628 },
  downloading: false,
  receivedBytes: 0,
  error: null,
  nextAttemptAt: null,
  dailyLimitReached: false,
};

function show(mapDetail: MapDetail, status: Partial<MapDetailStatus> = {}) {
  vi.mocked(api.settings.get).mockResolvedValue({ mapDetail } as never);
  vi.mocked(api.settings.getMapDetail).mockResolvedValue({ ...idle, ...status });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MapDetailCard />
    </QueryClientProvider>
  );
}

const radio = (name: MapDetail) =>
  screen.findByRole('radio', { name: new RegExp(`^general.mapDetail.${name}`) });

describe('MapDetailCard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows both choices with their sizes and which one is in use', async () => {
    show('full', { inUse: 'full' });
    await waitFor(async () => expect(await radio('full')).toBeChecked());
    expect(await screen.findByText('182 MB')).toBeInTheDocument();
    expect(screen.getByText('540 MB')).toBeInTheDocument();
    expect(await radio('full')).toHaveAccessibleName(/inUse/);
    expect(await radio('standard')).not.toHaveAccessibleName(/inUse/);
  });

  it('saves the other choice', async () => {
    vi.mocked(api.settings.update).mockResolvedValue({ mapDetail: 'full' } as never);
    show('standard');
    await screen.findByText('182 MB');
    await userEvent.click(await radio('full'));
    await waitFor(() => expect(api.settings.update).toHaveBeenCalledWith({ mapDetail: 'full' }));
  });

  it.each<[string, Partial<MapDetailStatus>]>([
    ['the full map', { inUse: 'full' }],
    ['part of it', { receivedBytes: 1000 }],
    ['a download that has just begun', { downloading: true }],
  ])('asks before it deletes %s', async (_what, status) => {
    vi.mocked(api.settings.update).mockResolvedValue({ mapDetail: 'standard' } as never);
    show('full', status);
    await waitFor(async () => expect(await radio('full')).toBeChecked());

    await userEvent.click(await radio('standard'));
    await userEvent.click(await screen.findByRole('button', { name: 'common:actions.cancel' }));
    expect(await radio('full')).toBeChecked();
    expect(api.settings.update).not.toHaveBeenCalled();

    await userEvent.click(await radio('standard'));
    await userEvent.click(await screen.findByRole('button', { name: 'common:actions.delete' }));
    await waitFor(() =>
      expect(api.settings.update).toHaveBeenCalledWith({ mapDetail: 'standard' })
    );
  });

  it('goes back to standard without a question when there is nothing to delete', async () => {
    vi.mocked(api.settings.update).mockResolvedValue({ mapDetail: 'standard' } as never);
    show('full', { error: { code: 'unreachable' } });
    await waitFor(async () => expect(await radio('full')).toBeChecked());
    await userEvent.click(await radio('standard'));
    await waitFor(() =>
      expect(api.settings.update).toHaveBeenCalledWith({ mapDetail: 'standard' })
    );
  });

  it.each<MapDetail>(['standard', 'full'])(
    'moves with the arrow keys from %s without choosing',
    async (from) => {
      const to = from === 'full' ? 'standard' : 'full';
      show(from, { inUse: from });
      await waitFor(async () => expect(await radio(from)).toBeChecked());
      (await radio(from)).focus();
      // Held, because the focus moves a moment after the key goes down
      await userEvent.keyboard('{ArrowDown>}');
      await waitFor(async () => expect(await radio(to)).toHaveFocus());
      await userEvent.keyboard('{/ArrowDown}');
      expect(await radio(from)).toBeChecked();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

      vi.mocked(api.settings.update).mockResolvedValue({ mapDetail: to } as never);
      await userEvent.keyboard(' ');
      if (to === 'standard') await screen.findByRole('alertdialog');
      else await waitFor(() => expect(api.settings.update).toHaveBeenCalledTimes(1));
    }
  );

  it.each<[MapDetail, MapDetail]>([
    ['standard', 'full'],
    ['full', 'standard'],
  ])(
    'sends a choice that fails to save once, from %s to %s, and offers a retry',
    async (from, to) => {
      vi.mocked(api.settings.update).mockRejectedValue(new Error('server said no'));
      show(from, { inUse: from });
      await waitFor(async () => expect(await radio(from)).toBeChecked());
      await userEvent.click(await radio(to));
      if (to === 'standard') {
        await userEvent.click(await screen.findByRole('button', { name: 'common:actions.delete' }));
      }
      expect(await screen.findByRole('alert')).toHaveTextContent('server said no');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(api.settings.update).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('alert')).toHaveTextContent('server said no');

      await userEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
      await waitFor(() => expect(api.settings.update).toHaveBeenCalledTimes(2));
      expect(api.settings.update).toHaveBeenLastCalledWith({ mapDetail: to });

      await userEvent.click(await screen.findByRole('button', { name: 'common:actions.reset' }));
      expect(await radio(from)).toBeChecked();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
  );

  it('says when the daily limit holds the download back', async () => {
    show('full', {
      error: { code: 'interrupted' },
      nextAttemptAt: new Date(Date.now() + 7_200_000).toISOString(),
      dailyLimitReached: true,
    });
    expect(await screen.findByText(/general.mapDetail.dailyLimit .*hours/)).toBeInTheDocument();
    expect(screen.getByText('general.mapDetail.error.interrupted')).toBeInTheDocument();
    expect(screen.queryByText(/nextTry/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common:actions.retry' })).toBeEnabled();
  });

  it('shows how far the download is', async () => {
    show('full', { downloading: true, receivedBytes: 283_127_814 });
    const bar = await screen.findByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByText('general.mapDetail.progress 270 MB 540 MB')).toBeInTheDocument();
  });

  it('says why a download failed and tries again when asked', async () => {
    vi.mocked(api.settings.retryMap).mockResolvedValue(undefined);
    show('full', {
      error: { code: 'refused', httpStatus: 404 },
      nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(await screen.findByText('general.mapDetail.error.refused 404')).toBeInTheDocument();
    expect(screen.getByText(/general.mapDetail.nextTry .*hour/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'common:actions.retry' }));
    expect(api.settings.retryMap).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('progressbar')).toBeInTheDocument();
  });

  it('leaves no choice while a map file of the owner is in use', async () => {
    show('full', { inUse: 'custom' });
    expect(await screen.findByText('general.mapDetail.custom')).toBeInTheDocument();
    expect(await radio('standard')).toBeDisabled();
    expect(await radio('full')).toBeDisabled();
  });
});
