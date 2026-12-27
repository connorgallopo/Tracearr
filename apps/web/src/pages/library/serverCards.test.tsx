import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { makeServers } from '@/test/servers';
import { LibraryQuality } from './Quality';
import { LibraryStorage } from './Storage';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const answers = vi.hoisted(() => ({}) as Record<string, (id: string) => Promise<unknown>>);
vi.mock('@/lib/api', async (importOriginal) => {
  const pending = () => new Promise(() => undefined);
  const firstId = (scope: string | string[]) => (Array.isArray(scope) ? scope[0] : scope);
  return {
    ...(await importOriginal<typeof import('@/lib/api')>()),
    api: {
      library: new Proxy(
        {},
        {
          get: (_, name: string) => (scope: string | string[]) =>
            (answers[name] ?? pending)(
              Array.isArray(scope) && scope.length > 1 ? 'every server' : (firstId(scope) ?? '')
            ),
        }
      ),
    },
  };
});
vi.mock('@/hooks/useServer', () => ({
  useServer: () => {
    const selectedServers = makeServers(3);
    return {
      servers: selectedServers,
      selectedServers,
      selectedServerIds: selectedServers.map((server) => server.id),
      isMultiServer: true,
    };
  },
}));
vi.mock('highcharts-react-official', () => ({
  HighchartsReact: ({ containerProps }: { containerProps: { 'aria-label': string } }) => (
    <div role="img" aria-label={containerProps['aria-label']} />
  ),
}));

const QUALITY = { data: [{ day: '2026-12-01', totalItems: 10, counts: { sd: 4 } }] };
const STORAGE = {
  current: { totalSizeBytes: '10', totalItems: 1, lastUpdated: null },
  history: [{ day: '2026-12-01', totalSizeBytes: '10' }],
  growthRate: { bytesPerDay: '0', bytesPerMonth: '0', fitDays: 30 },
  predictions: { day30: null, confidence: null, minDataDays: 7, currentDataDays: 30 },
  libraries: [],
};

describe('library cards of two or three servers', () => {
  let failing: boolean;
  beforeEach(() => {
    failing = true;
    for (const name of Object.keys(answers)) delete answers[name];
  });

  it.each([
    ['Quality', LibraryQuality, 'quality', QUALITY, 'library.quality.failedToLoad'],
    ['Storage', LibraryStorage, 'storage', STORAGE, 'library.storage.failedToLoad'],
  ] as const)(
    'keeps a failure on %s to its card, and focus on that card after a retry by key',
    async (_, Page, endpoint, answer, message) => {
      answers[endpoint] = (id) =>
        id === 'srv-2' && failing ? Promise.reject(new Error('boom')) : Promise.resolve(answer);
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <MemoryRouter>
            <Page />
          </MemoryRouter>
        </QueryClientProvider>
      );

      const card = (await screen.findAllByRole('group', { name: 'Server 2' }))[0] as HTMLElement;
      expect(await within(card).findByText(message)).toBeInTheDocument();
      const other = screen.getAllByRole('group', { name: 'Server 1' })[0] as HTMLElement;
      await waitFor(() => expect(within(other).getAllByRole('img')).toHaveLength(1));

      failing = false;
      within(card).getByRole('button', { name: 'actions.tryAgain' }).focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(within(card).getAllByRole('img')).toHaveLength(1));
      expect(card).toHaveFocus();
    }
  );
});
