import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { initI18n } from '@tracearr/translations';
import type { LastRestore } from '@tracearr/shared';
import { RestoreBanner } from './RestoreBanner';

const api = vi.hoisted(() => ({
  backup: { getLastRestore: vi.fn(), dismissLastRestore: vi.fn() },
  destinations: { list: vi.fn() },
  requestServices: { list: vi.fn() },
}));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/api', () => ({ api, ApiError: class extends Error {} }));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

beforeEach(() => {
  vi.clearAllMocks();
  api.destinations.list.mockResolvedValue([]);
  api.requestServices.list.mockResolvedValue([]);
});

const restored: LastRestore = {
  at: '2026-12-26T12:00:00.000Z',
  backupCreatedAt: '2026-12-24T12:00:00.000Z',
  backupVersion: 'v3.4.0',
  outcome: 'restored',
  reason: null,
  keptDatabase: null,
};
const failed: LastRestore = { ...restored, outcome: 'failed', reason: 'could not read block 7' };

function renderBanner(lastRestore: LastRestore | null) {
  api.backup.getLastRestore.mockResolvedValue({ lastRestore });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <RestoreBanner />
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { ...view, client };
}

describe('RestoreBanner', () => {
  it.each([
    ['nothing was ever restored', null],
    ['the owner closed it, in this browser or another', { ...restored, dismissed: true }],
  ])('stays away and asks for nothing more when %s', async (_, lastRestore) => {
    const { container, client } = renderBanner(lastRestore);

    await waitFor(() => expect(client.getQueryState(['last-restore'])?.status).toBe('success'));
    expect(container).toBeEmptyDOMElement();
    expect(api.destinations.list).not.toHaveBeenCalled();
    expect(api.requestServices.list).not.toHaveBeenCalled();
  });

  it('says which backup was restored', async () => {
    renderBanner(restored);

    expect(await screen.findByRole('alert')).toHaveTextContent(/backup from Dec 24.* restored/);
    expect(screen.getByRole('alert')).toHaveTextContent('Tracearr 3.4.0');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says why a restore failed, and that the data is as it was', async () => {
    renderBanner(failed);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Your data was not changed');
    expect(alert).toHaveTextContent('could not read block 7');
    expect(api.destinations.list).not.toHaveBeenCalled();
  });

  it('links everything that needs its password or key again, and nothing else', async () => {
    api.destinations.list.mockResolvedValue([
      { id: '1', name: 'Family Discord', configStatus: 'reencrypt' },
      { id: '2', name: 'Push', configStatus: 'ok' },
    ]);
    api.requestServices.list.mockResolvedValue([
      { id: '3', name: 'Seerr', configStatus: 'reencrypt' },
      { id: '4', name: 'tofa', configStatus: 'ok' },
    ]);
    renderBanner(restored);

    expect(await screen.findByRole('link', { name: 'Family Discord' })).toHaveAttribute(
      'href',
      '/settings/notifications/destinations'
    );
    expect(await screen.findByRole('link', { name: 'Seerr' })).toHaveAttribute(
      'href',
      '/settings/servers/connections'
    );
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it.each([
    ['email', true],
    ['discord', false],
  ])(
    'says what happens to old newsletters when a %s destination lost its secret: %s',
    async (type, said) => {
      api.destinations.list.mockResolvedValue([
        { id: '1', name: 'Mine', type, configStatus: 'reencrypt' },
      ]);
      renderBanner(restored);

      await screen.findByRole('link', { name: 'Mine' });
      expect(screen.queryAllByText(/Unsubscribe links in newsletters/)).toHaveLength(said ? 1 : 0);
    }
  );

  it('names the old database when it was kept', async () => {
    renderBanner({ ...restored, keptDatabase: 'tracearr_kept_20261226120000' });

    expect(await screen.findByText('tracearr_kept_20261226120000')).toBeInTheDocument();
  });

  it('names what earlier restores kept as well', async () => {
    renderBanner({
      ...restored,
      keptDatabase: 'tracearr_kept_20261226130000',
      alsoKept: ['tracearr_kept_20261225120000', 'tracearr_kept_20261226120000'],
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Earlier restores also kept: tracearr_kept_20261225120000, tracearr_kept_20261226120000'
    );
  });

  it.each([
    [41200, '16,351 of the 57,551 plays this backup lists are missing from it.'],
    [57550, '1 of the 57,551 plays this backup lists is missing from it.'],
  ])('says what is missing when a backup holds %i plays, and what to do', async (plays, text) => {
    renderBanner({
      ...restored,
      keptDatabase: 'tracearr_kept_20261226120000',
      incomplete: { plays, listed: 57551 },
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveTextContent('make a new backup there and restore that one');
    expect(alert).toHaveTextContent(
      'was kept as tracearr_kept_20261226120000. If this is the install the backup came from, the missing plays can still be in it.'
    );
    expect(alert).not.toHaveTextContent("not Tracearr's");
    expect(alert).not.toHaveTextContent('Drop it');
    expect(alert).toHaveAttribute('data-variant', 'warning');
  });

  it('stays and says so when closing it fails', async () => {
    api.backup.dismissLastRestore.mockRejectedValue(new Error('Service Unavailable'));
    renderBanner(failed);

    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('The notice could not be closed', {
        description: 'Service Unavailable',
      })
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('closes for good', async () => {
    api.backup.dismissLastRestore.mockResolvedValue(undefined);
    const { container } = renderBanner(failed);

    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));

    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(api.backup.dismissLastRestore).toHaveBeenCalledWith(failed.at);
  });
});
