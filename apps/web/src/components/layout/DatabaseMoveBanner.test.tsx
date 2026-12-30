import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { initI18n } from '@tracearr/translations';
import type { DatabaseMove, DatabaseMoveNotice } from '@tracearr/shared';
import { DatabaseMoveBanner } from './DatabaseMoveBanner';

const api = vi.hoisted(() => ({
  getDatabaseMove: vi.fn<() => Promise<DatabaseMoveNotice>>(),
  dismissDatabaseMove: vi.fn<() => Promise<void>>(),
}));
vi.mock('@/lib/api', () => ({ api: { settings: api } }));

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const GB = 1024 ** 3;
const noSpace: DatabaseMove = {
  state: 'stayed',
  reason: 'space',
  neededBytes: 4.25 * GB,
  freeBytes: 1.1 * GB,
};

function renderBanner() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <DatabaseMoveBanner />
    </QueryClientProvider>
  );
  return { ...view, client };
}

describe('DatabaseMoveBanner', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('says how much space is needed and free, and when it tries again', async () => {
    api.getDatabaseMove.mockResolvedValue({ move: noSpace, dismissed: false });
    renderBanner();

    expect(
      await screen.findByText(
        'Tracearr could not move its database to PostgreSQL 18. It needs 4.25 GB of free space and 1.1 GB is free. Everything keeps working. It tries again at the next start.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says where the reason is after a failure and links the docs', async () => {
    api.getDatabaseMove.mockResolvedValue({
      move: { state: 'stayed', reason: 'failed' },
      dismissed: false,
    });
    renderBanner();

    expect(
      await screen.findByText(
        "Tracearr could not move its database to PostgreSQL 18. The reason is in the container's log. Everything keeps working."
      )
    ).toBeInTheDocument();
    const docs = screen.getByRole('link', { name: 'Docs' });
    expect(docs).toHaveAttribute(
      'href',
      'https://docs.tracearr.com/getting-started/installation/supervised#the-move-to-postgresql-18'
    );
    expect(docs).toHaveAttribute('target', '_blank');
  });

  it.each<[string, DatabaseMoveNotice]>([
    ['there was no move', { move: null, dismissed: false }],
    ['the move worked', { move: { state: 'done' }, dismissed: false }],
    ['it was dismissed', { move: noSpace, dismissed: true }],
  ])('shows nothing when %s', async (_, notice) => {
    api.getDatabaseMove.mockResolvedValue(notice);
    const { container, client } = renderBanner();

    await waitFor(() => expect(client.getQueryState(['database-move'])?.status).toBe('success'));
    expect(container).toBeEmptyDOMElement();
  });

  it('goes away when it is dismissed', async () => {
    api.getDatabaseMove.mockResolvedValue({ move: noSpace, dismissed: false });
    api.dismissDatabaseMove.mockResolvedValue(undefined);
    const { container } = renderBanner();

    await userEvent.click(
      await screen.findByRole('button', { name: 'Hide until Tracearr restarts' })
    );

    expect(api.dismissDatabaseMove).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
