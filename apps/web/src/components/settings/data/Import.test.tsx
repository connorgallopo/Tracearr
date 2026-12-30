import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { act, configure, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type {
  JellystatBackupSummary,
  LatestImportStatus,
  ServerHistoryImportProgress,
  ServerHistoryImportResult,
} from '@tracearr/shared';
import { Import, ImportSources } from './Import';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts === undefined ? key : [key, ...Object.values(opts)].join(' '),
  }),
}));

vi.mock('@/hooks/queries', () => ({
  useServers: vi.fn(),
  useSettings: vi.fn(() => ({
    data: { tautulliUrl: 'http://tautulli:8181', tautulliApiKey: 'key' },
    isLoading: false,
  })),
  useUpdateSettings: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
}));

const socketState = vi.hoisted(() => ({ socket: null as unknown }));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => socketState }));

// Import.tsx's mount effects reach into api.import.tautulli/jellystat/playbackReporting,
// not flat api.import.* names; a missing nested key throws when they call it, not at import time.
vi.mock('@/lib/api', async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import('@/lib/api')>()).ApiError,
  api: {
    import: {
      tautulli: {
        test: vi.fn(),
        start: vi.fn(),
        getActive: vi.fn().mockResolvedValue({ active: false, latest: null }),
      },
      jellystat: {
        upload: vi.fn(),
        getUpload: vi.fn(),
        deleteUpload: vi.fn().mockResolvedValue(undefined),
        start: vi.fn(),
        getActive: vi.fn().mockResolvedValue({ active: false, latest: null }),
      },
      playbackReporting: {
        test: vi.fn(),
        start: vi.fn(),
        getActive: vi.fn().mockResolvedValue({ active: false, latest: null }),
      },
      serverHistory: {
        start: vi.fn(),
        getActive: vi.fn().mockResolvedValue({ active: false, latest: null }),
      },
    },
  },
}));

import { api, ApiError } from '@/lib/api';
import { useServers, useSettings } from '@/hooks/queries';

function Providers({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

function renderImport() {
  return render(<Import />, { wrapper: Providers });
}

function withServerHistoryImport(
  latest: LatestImportStatus<ServerHistoryImportProgress, ServerHistoryImportResult>
) {
  vi.mocked(useServers).mockReturnValue({
    data: [{ id: 'tofa-1', name: 'Den', type: 'tofa' }],
    isLoading: false,
  } as unknown as ReturnType<typeof useServers>);
  vi.mocked(api.import.serverHistory.getActive).mockResolvedValue({ active: false, latest });
}

function heldImport(percent: number) {
  const waiting = {
    state: 'waitingForLibrarySync' as const,
    librarySync: { state: 'running' as const, progress: percent },
  };
  return { active: true, jobId: 'job-1', state: 'delayed', waiting, latest: waiting };
}

const running = { state: 'running' as const, progress: null };

const version1Backup: JellystatBackupSummary = {
  kind: 'jellystat1',
  plays: 1200,
  sourceServerId: null,
  firstPlayAt: '2023-03-04T12:00:00.000Z',
  lastPlayAt: '2026-10-05T12:00:00.000Z',
  servers: [],
  departedPeople: 0,
  departedPlays: 0,
  pluginPlays: 0,
  playsAfterServerAdded: 0,
  fromAnotherServer: false,
  sameNamePeople: 0,
};

/** An answer that arrives when the test says so */
function heldAnswer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const backupFile = new File(['[]'], 'backup.json', { type: 'application/json' });

async function pickBackup(file = backupFile) {
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!picker) throw new Error('no file picker');
  await userEvent.upload(picker, file);
}

describe('Import', () => {
  // The card's live region repeats its message for screen readers; text queries look at the card
  beforeAll(() => configure({ defaultIgnore: 'script, style, [role="status"]' }));
  afterAll(() => configure({ defaultIgnore: 'script, style' }));

  beforeEach(() => {
    vi.clearAllMocks();
    socketState.socket = null;
    vi.mocked(api.import.tautulli.getActive).mockResolvedValue({ active: false, latest: null });
    vi.mocked(api.import.jellystat.getActive).mockResolvedValue({ active: false, latest: null });
    vi.mocked(api.import.playbackReporting.getActive).mockResolvedValue({
      active: false,
      latest: null,
    });
  });

  it('points a reader with no servers at the connections page', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    renderImport();

    expect(screen.getByText('import.noServers')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'servers.addServer' })).toHaveAttribute(
      'href',
      '/settings/servers/connections'
    );
  });

  it('numbers every step marker, including the third', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [
        { id: 'jf-1', name: 'Jelly', type: 'jellyfin' },
        { id: 'jf-2', name: 'Den', type: 'jellyfin' },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    renderImport();

    // Playback Reporting and Jellystat both render here and both start with
    // steps 1 and 2 on the shared StepBadge, so those numbers appear twice.
    expect(screen.getAllByText('1')).toHaveLength(2);
    expect(screen.getAllByText('2')).toHaveLength(2);
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('targets the only server without asking, so Jellystat has two steps', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    renderImport();

    expect(screen.queryByText('import.selectJellyfinServer')).toBeNull();
    expect(screen.queryByText('3')).toBeNull();
  });

  it('states the skipped-records caveat as a warning notice', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    renderImport();

    // Two matches: PlaybackReportingImportSection (out of scope for this task,
    // untouched) carries its own hardcoded copy of the same caveat text.
    const notices = screen.getAllByText('import.recordsMayBeSkipped');
    const jellystatNotice = notices
      .map((node) => node.closest('[data-slot="alert"]'))
      .find((alert) => alert?.getAttribute('data-variant') === 'warning');
    expect(jellystatNotice).toHaveAttribute('data-variant', 'warning');
  });

  it('accepts the files of both Jellystat versions and says how to make each', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    const { container } = renderImport();

    const input = container.querySelector('input[type="file"][accept]');
    expect(input).toHaveAttribute('accept', '.json,.jsonl,.bac');
    expect(screen.getByText('import.exportFullBackupHint')).toBeInTheDocument();
    expect(screen.getByText('import.exportFullBackupHelp')).toBeInTheDocument();
    expect(screen.getByText('import.exportBackup2Help')).toBeInTheDocument();
  });

  it('offers a tofa server its own history import and no Tautulli or Jellystat', async () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'tofa-1', name: 'Den', type: 'tofa' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import.serverHistory.getActive).mockResolvedValue({
      active: false,
      latest: null,
    });
    vi.mocked(api.import.serverHistory.start).mockResolvedValue({ status: 'queued', message: '' });

    renderImport();

    expect(screen.queryByText('import.noServers')).not.toBeInTheDocument();
    expect(screen.queryByText('import.tautulliUrl')).not.toBeInTheDocument();
    expect(screen.queryByText('import.playbackReporting')).not.toBeInTheDocument();
    // The live region is in place before the first state, so that state is announced
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    await userEvent.click(screen.getByRole('button', { name: 'import.importTofaHistory' }));
    expect(api.import.serverHistory.start).toHaveBeenCalledWith('tofa-1');
    expect(region).toHaveTextContent('import.importing');
  });

  it('offers a Silo server its own history import, without the still-playing note', async () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'silo-1', name: 'Loft', type: 'silo' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import.serverHistory.getActive).mockResolvedValue({
      active: false,
      latest: null,
    });
    vi.mocked(api.import.serverHistory.start).mockResolvedValue({ status: 'queued', message: '' });

    renderImport();

    expect(screen.getByText('import.siloHistory')).toBeInTheDocument();
    expect(screen.getByText('import.skipUserNotFoundSilo')).toBeInTheDocument();
    expect(screen.queryByText('import.skipActiveTofa')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'import.importSiloHistory' }));
    expect(api.import.serverHistory.start).toHaveBeenCalledWith('silo-1');
  });

  it('shows tofa and Silo servers each under their own tab', async () => {
    vi.mocked(useServers).mockReturnValue({
      data: [
        { id: 'tofa-1', name: 'Den', type: 'tofa' },
        { id: 'silo-1', name: 'Loft', type: 'silo' },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import.serverHistory.getActive).mockResolvedValue({
      active: false,
      latest: null,
    });
    vi.mocked(api.import.serverHistory.start).mockResolvedValue({ status: 'queued', message: '' });

    renderImport();

    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'import.tofa',
      'import.silo',
    ]);
    await userEvent.click(screen.getByRole('tab', { name: /import\.silo$/ }));
    expect(screen.getByText('import.siloHistory')).toBeInTheDocument();
    expect(screen.queryByText('import.targetServer')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'import.importSiloHistory' }));
    expect(api.import.serverHistory.start).toHaveBeenCalledExactlyOnceWith('silo-1');
  });

  it.each([
    { source: 'tautulli', server: { id: 'plex-1', name: 'Den', type: 'plex' } },
    { source: 'jellystat', server: { id: 'jf-1', name: 'Jelly', type: 'jellyfin' } },
    { source: 'playbackReporting', server: { id: 'jf-1', name: 'Jelly', type: 'jellyfin' } },
  ] as const)('counts a running $source import as started', async ({ source, server }) => {
    vi.mocked(useServers).mockReturnValue({
      data: [server],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import[source].getActive).mockResolvedValueOnce({
      active: true,
      jobId: 'job-1',
      latest: running,
    });
    const onStarted = vi.fn();

    render(<ImportSources serverType={server.type} onStarted={onStarted} />, {
      wrapper: Providers,
    });

    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(api.import[source].getActive).toHaveBeenCalledTimes(1);
  });

  it.each(['jellystat', 'playbackReporting'] as const)(
    'says a held %s import waits for the library sync, with no Start button for it',
    async (source) => {
      vi.mocked(useServers).mockReturnValue({
        data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
        isLoading: false,
      } as unknown as ReturnType<typeof useServers>);
      vi.mocked(api.import[source].getActive).mockResolvedValueOnce(heldImport(40));

      renderImport();

      expect(await screen.findByText('import.waitingForLibrarySyncPercent 40')).toBeInTheDocument();
      expect(screen.queryByText('import.importInProgressGeneric')).toBeNull();
      expect(screen.queryByRole('button', { name: 'import.importing' })).toBeNull();
      // The other Jellyfin importer keeps its own Start button
      expect(screen.getAllByRole('button', { name: 'import.startImport' })).toHaveLength(1);
    }
  );

  it.each(['jellystat', 'playbackReporting'] as const)(
    'follows a held %s import as the sync moves, and shows it importing once released',
    async (source) => {
      vi.mocked(useServers).mockReturnValue({
        data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
        isLoading: false,
      } as unknown as ReturnType<typeof useServers>);
      const getActive = vi.mocked(api.import[source].getActive);
      getActive.mockResolvedValue(heldImport(40));
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ImportSources serverType="jellyfin" />
          </MemoryRouter>
        </QueryClientProvider>
      );
      expect(await screen.findByText('import.waitingForLibrarySyncPercent 40')).toBeInTheDocument();

      getActive.mockResolvedValue(heldImport(75));
      await queryClient.invalidateQueries({ queryKey: ['import'] });
      expect(await screen.findByText('import.waitingForLibrarySyncPercent 75')).toBeInTheDocument();

      getActive.mockResolvedValue({
        active: true,
        jobId: 'job-1',
        state: 'active',
        waiting: null,
        latest: running,
      });
      await queryClient.invalidateQueries({ queryKey: ['import'] });
      await waitFor(() =>
        expect(screen.queryByText(/import\.waitingForLibrarySync/)).not.toBeInTheDocument()
      );
      expect(screen.getByText('import.importInProgressGeneric')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'import.importing' })).toBeDisabled();
    }
  );

  it.each([
    ['jellystat', 'import:jellystat:progress'],
    ['playbackReporting', 'import:playbackreporting:progress'],
  ] as const)(
    'asks again at once when %s progress arrives while the import shows as waiting',
    async (source, event) => {
      const handlers = new Map<string, (progress: unknown) => void>();
      socketState.socket = {
        on: (name: string, handler: (progress: unknown) => void) => handlers.set(name, handler),
        off: vi.fn(),
      };
      vi.mocked(useServers).mockReturnValue({
        data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
        isLoading: false,
      } as unknown as ReturnType<typeof useServers>);
      const getActive = vi.mocked(api.import[source].getActive);
      getActive.mockResolvedValue(heldImport(40));

      render(<ImportSources serverType="jellyfin" />, { wrapper: Providers });
      expect(await screen.findByText('import.waitingForLibrarySyncPercent 40')).toBeInTheDocument();

      getActive.mockResolvedValue({
        active: true,
        jobId: 'job-1',
        state: 'active',
        waiting: null,
        latest: running,
      });
      act(() =>
        handlers.get(event)?.({
          serverId: 'jf-1',
          status: 'processing',
          message: 'Importing 10 plays',
        })
      );

      expect(await screen.findByText('Importing 10 plays')).toBeInTheDocument();
      expect(screen.queryByText(/import\.waitingForLibrarySync/)).not.toBeInTheDocument();
    }
  );

  it('counts a running tofa import as started and shows its progress', async () => {
    withServerHistoryImport({
      state: 'running',
      progress: {
        serverId: 'tofa-1',
        status: 'processing',
        fetchedRecords: 200,
        processedRecords: 50,
        importedRecords: 40,
        skippedRecords: 10,
        duplicateRecords: 0,
        unknownUserRecords: 10,
        activeRecords: 0,
        errorRecords: 0,
        message: 'Processing: 50 plays',
      },
    });
    const onStarted = vi.fn();

    render(<ImportSources serverType="tofa" onStarted={onStarted} />, { wrapper: Providers });

    expect(await screen.findByText('Processing: 50 plays')).toBeInTheDocument();
    expect(screen.getByText('50 / 200')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'import.importing' })).toBeDisabled();
    expect(onStarted).toHaveBeenCalled();
  });

  it('says a held tofa import waits for the library sync rather than importing', async () => {
    withServerHistoryImport({ state: 'waitingForLibrarySync', librarySync: null });

    renderImport();

    expect(await screen.findByText('import.waitingForLibrarySync')).toBeInTheDocument();
    expect(screen.queryByText('import.importInProgressGeneric')).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.importing' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'import.importTofaHistory' })).toBeNull();
  });

  it('shows a finished tofa import with its result and offers a second import', async () => {
    withServerHistoryImport({
      state: 'complete',
      result: {
        success: true,
        imported: 120,
        skipped: 30,
        duplicates: 25,
        errors: 0,
        departedAccounts: 0,
        message: 'Import complete: 120 imported',
      },
      finishedAt: 1_700_000_000_000,
    });

    renderImport();

    expect(await screen.findByText('Import complete: 120 imported')).toBeInTheDocument();
    expect(screen.getByText('120')).toBeInTheDocument();
    expect(screen.getByText('import.duplicates 25')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'import.importTofaHistory' })).toBeEnabled();
  });

  const sources = [
    {
      source: 'tautulli',
      server: { id: 'plex-1', name: 'Den', type: 'plex' },
      label: 'import.startImport',
    },
    {
      source: 'jellystat',
      server: { id: 'jf-1', name: 'Jelly', type: 'jellyfin' },
      label: 'import.startImport',
    },
    {
      source: 'playbackReporting',
      server: { id: 'jf-1', name: 'Jelly', type: 'jellyfin' },
      label: 'import.startImport',
    },
    {
      source: 'serverHistory',
      server: { id: 'tofa-1', name: 'Den', type: 'tofa' },
      label: 'import.importTofaHistory',
    },
  ] as const;

  function withImport(
    { source, server }: (typeof sources)[number],
    latest: LatestImportStatus<never, never>
  ) {
    vi.mocked(useServers).mockReturnValue({
      data: [server],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import[source].getActive).mockResolvedValue({ active: false, latest });
    render(<ImportSources serverType={server.type} />, { wrapper: Providers });
  }

  // The other Jellyfin importer keeps its own Start button
  const otherStartButtons = (server: { type: string }) => (server.type === 'jellyfin' ? 1 : 0);

  it.each(sources)(
    'says a $source import waiting for the library sync starts on its own, with nothing to start',
    async (entry) => {
      withImport(entry, { state: 'waitingForLibrarySync', librarySync: null });

      expect(await screen.findByText('import.waitingForLibrarySync')).toBeInTheDocument();
      expect(screen.getAllByRole('status').map((region) => region.textContent)).toContain(
        'import.waitingForLibrarySync'
      );
      expect(screen.queryAllByRole('button', { name: entry.label })).toHaveLength(
        otherStartButtons(entry.server)
      );
    }
  );

  it.each(sources)(
    'says a $source import retries with the reason and the attempt to come, with nothing to start',
    async (entry) => {
      withImport(entry, { state: 'retrying', attempt: 1, attempts: 3, reason: 'unreachable' });

      expect(await screen.findByText('import.importRetrying unreachable 2 3')).toBeInTheDocument();
      expect(screen.queryAllByRole('button', { name: entry.label })).toHaveLength(
        otherStartButtons(entry.server)
      );
      expect(screen.queryByRole('button', { name: 'import.startAgain' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'import.importing' })).toBeNull();
    }
  );

  it.each(sources)(
    'says why a $source import failed and starts it again from Start again',
    async (entry) => {
      withImport(entry, { state: 'failed', reason: 'key rejected' });

      expect(await screen.findByText('import.importFailedReason key rejected')).toBeInTheDocument();
      const again = screen.getByRole('button', { name: 'import.startAgain' });
      if (entry.source === 'jellystat') {
        // The backup went with the failed import, so it is asked for again
        expect(again).toBeDisabled();
        vi.mocked(api.import.jellystat.upload).mockResolvedValue({ uploadId: 'upload-1' });
        vi.mocked(api.import.jellystat.getUpload).mockResolvedValue(version1Backup);
        await pickBackup();
        await waitFor(() => expect(again).toBeEnabled());
      }
      await userEvent.click(again);

      const start = {
        tautulli: ['plex-1', false, false, false],
        jellystat: [
          {
            uploadId: 'upload-1',
            serverId: 'jf-1',
            sourceServerId: undefined,
            movedServer: false,
            enrichMedia: true,
            updateStreamDetails: false,
          },
        ],
        playbackReporting: ['jf-1', expect.any(String), true, false],
        serverHistory: ['tofa-1'],
      }[entry.source];
      expect(api.import[entry.source].start).toHaveBeenCalledWith(...start);
    }
  );

  it('announces a run once, then its retry and its failure, as its socket channel says', async () => {
    const handlers = new Map<string, (progress: unknown) => void>();
    socketState.socket = {
      on: (name: string, handler: (progress: unknown) => void) => handlers.set(name, handler),
      off: vi.fn(),
    };
    withServerHistoryImport({ state: 'running', progress: null });

    renderImport();
    expect(await screen.findByText('import.importInProgressGeneric')).toBeInTheDocument();
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('import.importing');

    const emit = (progress: object) =>
      act(() =>
        handlers.get('import:server-history:progress')?.({ serverId: 'tofa-1', ...progress })
      );
    const page = (processed: number) => ({
      status: 'processing',
      message: `Processing: ${processed} plays`,
      fetchedRecords: 200,
      processedRecords: processed,
      importedRecords: processed,
      skippedRecords: 0,
      errorRecords: 0,
    });
    emit(page(50));
    emit(page(100));
    expect(screen.getByText('Processing: 100 plays')).toBeInTheDocument();
    expect(region).toHaveTextContent(/^import\.importing$/);
    emit({
      status: 'retrying',
      message: 'Attempt 1 of 3 failed',
      retry: { attempt: 1, attempts: 3, reason: 'tofa answered 503' },
    });
    expect(screen.getByText('import.importRetrying tofa answered 503 2 3')).toBeInTheDocument();
    expect(region).toHaveTextContent('import.importRetrying tofa answered 503 2 3');
    expect(screen.queryByRole('button', { name: 'import.importTofaHistory' })).toBeNull();

    emit({ status: 'error', message: 'Import failed: tofa answered 503' });
    expect(region).toHaveTextContent('Import failed: tofa answered 503');
    expect(screen.getByRole('button', { name: 'import.startAgain' })).toBeEnabled();
  });

  it('shows a tofa server its own live progress, never that of another server', async () => {
    const handlers = new Map<string, (progress: unknown) => void>();
    socketState.socket = {
      on: (name: string, handler: (progress: unknown) => void) => handlers.set(name, handler),
      off: vi.fn(),
    };
    vi.mocked(useServers).mockReturnValue({
      data: [
        { id: 'tofa-1', name: 'Den', type: 'tofa' },
        { id: 'tofa-2', name: 'Attic', type: 'tofa' },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import.serverHistory.getActive).mockResolvedValue({
      active: false,
      latest: null,
    });
    const onStarted = vi.fn();

    render(<ImportSources serverType="tofa" onStarted={onStarted} />, { wrapper: Providers });
    expect(screen.getByRole('combobox', { name: 'import.targetServer' })).toHaveTextContent('Den');

    act(() =>
      handlers.get('import:server-history:progress')?.({
        serverId: 'tofa-2',
        status: 'processing',
        message: 'Processing: 50 plays',
        fetchedRecords: 200,
        processedRecords: 50,
        importedRecords: 50,
        skippedRecords: 0,
        errorRecords: 0,
      })
    );
    expect(screen.queryByText('Processing: 50 plays')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'import.importTofaHistory' })).toBeEnabled();
    expect(onStarted).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'import.targetServer' }));
    await user.click(await screen.findByRole('option', { name: /Attic/ }));

    expect(screen.getByText('Processing: 50 plays')).toBeInTheDocument();
  });

  it('says a picked file is not a Jellystat backup at the dropzone, and leaves the import unstarted', async () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'jf-1', name: 'Jelly', type: 'jellyfin' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    const { container } = renderImport();
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!picker) throw new Error('no file picker');

    await userEvent
      .setup({ applyAccept: false })
      .upload(picker, new File(['x'], 'notes.txt', { type: 'text/plain' }));

    expect(screen.getByText('import.pleaseSelectBackupFile')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'import.startAgain' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'import.startImport' })).toHaveLength(2);
  });

  describe('a Jellystat backup', () => {
    const { upload, getUpload, deleteUpload, start } = api.import.jellystat;
    // Playback Reporting has the first start button on the page
    const startButton = () => screen.getAllByRole('button', { name: 'import.startImport' })[1];

    beforeEach(() => {
      vi.mocked(useServers).mockReturnValue({
        data: [{ id: 'jf-1', name: 'Attic', type: 'jellyfin' }],
        isLoading: false,
      } as unknown as ReturnType<typeof useServers>);
      vi.mocked(upload).mockResolvedValue({ uploadId: 'upload-1' });
      vi.mocked(getUpload).mockResolvedValue(version1Backup);
      vi.mocked(start).mockResolvedValue({ status: 'queued', message: '' });
    });

    it('uploads at once, shows what is in the file, and starts with that upload', async () => {
      renderImport();
      expect(startButton()).toBeDisabled();

      await pickBackup();

      expect(upload).toHaveBeenCalledWith(backupFile, expect.anything());
      expect(await screen.findByText('Jellystat 1')).toBeInTheDocument();
      expect(screen.getByText('1,200')).toBeInTheDocument();
      expect(getUpload).toHaveBeenCalledExactlyOnceWith('upload-1', {
        serverId: 'jf-1',
        sourceServerId: undefined,
        movedServer: false,
      });
      expect(screen.queryByRole('checkbox', { name: 'import.movedServer.label' })).toBeNull();

      await userEvent.click(startButton()!);
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ uploadId: 'upload-1', serverId: 'jf-1', movedServer: false })
      );
    });

    it('shows how far the upload is and lets the owner cancel it', async () => {
      let signal: AbortSignal | undefined;
      vi.mocked(upload).mockImplementation((_file, options) => {
        signal = options.signal;
        options.onProgress(42);
        return new Promise(() => {});
      });
      renderImport();
      await pickBackup();

      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
      await userEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));

      expect(signal?.aborted).toBe(true);
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.getByRole('button', { name: /dropzone\.dragOrClick/ })).toBeEnabled();
      expect(getUpload).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the server refused it',
        new ApiError('Disk full', 500),
        'import.backup.uploadFailed Disk full',
      ],
      ['a proxy refused its size', new ApiError('', 413), 'import.backup.proxyLimit'],
      ['the connection broke', new TypeError('gone'), 'import.backup.connectionLost'],
    ])('says so when %s, and takes another file', async (_case, error, sentence) => {
      vi.mocked(upload).mockRejectedValue(error);
      renderImport();
      await pickBackup();

      expect(await screen.findByText(sentence)).toBeInTheDocument();
      expect(startButton()).toBeDisabled();
      expect(screen.getByRole('button', { name: /dropzone\.dragOrClick/ })).toBeEnabled();
    });

    it.each(['streamystats', 'notJellystat', 'unreadable'] as const)(
      'names the problem of a %s file and leaves nothing to start',
      async (problem) => {
        vi.mocked(getUpload).mockRejectedValue(new ApiError('', 422, { problem }));
        renderImport();
        await pickBackup();

        expect(await screen.findByText(`import.backup.${problem}`)).toBeInTheDocument();
        expect(startButton()).toBeDisabled();
      }
    );

    it('says a backup has no plays and leaves nothing to start', async () => {
      vi.mocked(getUpload).mockResolvedValue({ ...version1Backup, plays: 0 });
      renderImport();
      await pickBackup();

      expect(await screen.findByText('import.backup.noPlays')).toBeInTheDocument();
      expect(startButton()).toBeDisabled();
    });

    it('asks again for another server of the file, without a new upload', async () => {
      const servers = [
        { id: 'old', name: 'Old box', plays: 900, samePicked: false },
        { id: 'other', name: 'Cabin', plays: 30, samePicked: false },
      ];
      vi.mocked(getUpload).mockImplementation((_id, { sourceServerId }) =>
        Promise.resolve({
          ...version1Backup,
          kind: 'jellystat2',
          servers,
          sourceServerId: sourceServerId ?? null,
          plays: servers.find(({ id }) => id === sourceServerId)?.plays ?? 0,
          fromAnotherServer: sourceServerId !== undefined,
        })
      );
      renderImport();
      await pickBackup();

      expect(
        await screen.findByRole('radiogroup', { name: 'import.backup.whichServer Attic' })
      ).toBeInTheDocument();
      expect(screen.queryByText('import.backup.noPlays')).toBeNull();
      expect(startButton()).toBeDisabled();

      await userEvent.click(screen.getByRole('radio', { name: /Old box/ }));
      await waitFor(() => expect(startButton()).toBeEnabled());
      expect(screen.queryByRole('checkbox', { name: 'import.movedServer.label' })).toBeNull();
      expect(upload).toHaveBeenCalledTimes(1);

      await userEvent.click(startButton()!);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ sourceServerId: 'old' }));
    });

    it('starts a file of another server only once the owner says it is this one', async () => {
      vi.mocked(getUpload).mockImplementation((_id, { movedServer }) =>
        Promise.resolve({
          ...version1Backup,
          fromAnotherServer: true,
          departedPeople: movedServer ? 4 : 0,
          departedPlays: movedServer ? 77 : 0,
        })
      );
      renderImport();
      await pickBackup();

      const moved = await screen.findByRole('checkbox', { name: 'import.movedServer.label' });
      expect(moved).toHaveAccessibleDescription('import.movedServer.noneKnown Attic');
      expect(startButton()).toBeDisabled();

      await userEvent.click(moved);
      expect(await screen.findByText('77')).toBeInTheDocument();
      expect(startButton()).toBeEnabled();
      await userEvent.click(startButton()!);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ movedServer: true }));
    });

    it('asks about people with a known username, and starts without an answer', async () => {
      vi.mocked(getUpload).mockResolvedValue({ ...version1Backup, sameNamePeople: 2 });
      renderImport();
      await pickBackup();

      expect(
        await screen.findByRole('checkbox', { name: 'import.movedServer.label' })
      ).toHaveAccessibleDescription('import.movedServer.sameNames 2 Attic');
      expect(startButton()).toBeEnabled();
    });

    it('asks for the file again when the server no longer has it', async () => {
      vi.mocked(getUpload).mockRejectedValue(new ApiError('Gone', 404));
      renderImport();
      await pickBackup();

      expect(await screen.findByText('import.backup.uploadMissing')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /dropzone\.dragOrClick/ })).toBeEnabled();
      expect(startButton()).toBeDisabled();
    });

    it.each([
      ['is gone', new ApiError('Gone', 404), 'import.backup.uploadMissing', false],
      [
        'cannot be read',
        new ApiError('', 422, { problem: 'unreadable' }),
        'import.backup.unreadable',
        true,
      ],
      ['has to wait for another import', new ApiError('Running', 409), 'Running', true],
    ])('says why a start was refused when the file %s', async (_case, error, reason, keepsFile) => {
      vi.mocked(start).mockRejectedValue(error);
      renderImport();
      await pickBackup();
      await waitFor(() => expect(startButton()).toBeEnabled());
      await userEvent.click(startButton()!);

      expect(await screen.findByText(`import.importFailedReason ${reason}`)).toBeInTheDocument();
      expect(screen.queryAllByText('backup.json')).toHaveLength(keepsFile ? 1 : 0);
    });

    describe('with two servers', () => {
      const pickServer = async (name: RegExp) => {
        await userEvent.click(screen.getAllByRole('combobox').slice(-1)[0]!);
        await userEvent.click(await screen.findByRole('option', { name }));
      };

      beforeEach(() => {
        vi.mocked(useServers).mockReturnValue({
          data: [
            { id: 'jf-1', name: 'Attic', type: 'jellyfin' },
            { id: 'jf-2', name: 'Cabin', type: 'jellyfin' },
          ],
          isLoading: false,
        } as unknown as ReturnType<typeof useServers>);
      });

      it('lets go of a file once its import started, and keeps the next one through its end', async () => {
        const handlers = new Map<string, (progress: unknown) => void>();
        socketState.socket = {
          on: (name: string, handler: (progress: unknown) => void) => handlers.set(name, handler),
          off: vi.fn(),
        };
        renderImport();
        await pickServer(/Attic/);
        await pickBackup();
        await waitFor(() => expect(startButton()).toBeEnabled());
        await userEvent.click(startButton()!);
        await waitFor(() => expect(screen.queryByText('backup.json')).toBeNull());

        await pickServer(/Cabin/);
        expect(getUpload).toHaveBeenCalledTimes(1);
        vi.mocked(upload).mockResolvedValue({ uploadId: 'upload-2' });
        await pickBackup(new File(['[]'], 'second.json', { type: 'application/json' }));
        await pickServer(/Attic/);
        act(() =>
          handlers.get('import:jellystat:progress')?.({
            serverId: 'jf-1',
            status: 'complete',
            message: 'done',
          })
        );

        expect(await screen.findByText('done')).toBeInTheDocument();
        expect(screen.getByText('second.json')).toBeInTheDocument();
        expect(startButton()).toBeEnabled();
      });

      it('forgets the answer about a move for another target server, without a new upload', async () => {
        vi.mocked(getUpload).mockResolvedValue({ ...version1Backup, sameNamePeople: 2 });
        renderImport();
        await pickServer(/Attic/);
        await pickBackup();
        const moved = { name: 'import.movedServer.label' };
        await userEvent.click(await screen.findByRole('checkbox', moved));
        expect(screen.getByRole('checkbox', moved)).toBeChecked();

        await pickServer(/Cabin/);

        expect(await screen.findByRole('checkbox', moved)).not.toBeChecked();
        expect(getUpload).toHaveBeenLastCalledWith('upload-1', {
          serverId: 'jf-2',
          sourceServerId: undefined,
          movedServer: false,
        });
        expect(upload).toHaveBeenCalledTimes(1);
      });
    });

    it('shows a choice at once and holds Start until its numbers are there', async () => {
      const summary = (sourceServerId: string, plays: number): JellystatBackupSummary => ({
        ...version1Backup,
        kind: 'jellystat2',
        servers: [
          { id: 'own', name: 'Attic', plays: 500, samePicked: true },
          { id: 'old', name: 'Old box', plays: 900, samePicked: false },
        ],
        sourceServerId,
        plays,
      });
      const old = heldAnswer<JellystatBackupSummary>();
      vi.mocked(getUpload).mockImplementation((_id, { sourceServerId }) =>
        sourceServerId === 'old' ? old.promise : Promise.resolve(summary('own', 500))
      );
      renderImport();
      await pickBackup();
      await waitFor(() => expect(startButton()).toBeEnabled());

      await userEvent.click(screen.getByRole('radio', { name: /Old box/ }));

      expect(screen.getByRole('radio', { name: /Old box/ })).toBeChecked();
      expect(startButton()).toBeDisabled();

      old.resolve(summary('old', 900));
      await waitFor(() => expect(startButton()).toBeEnabled());
      expect(screen.getByText('900')).toBeInTheDocument();
    });

    it('keeps the questions when the look for another answer fails', async () => {
      vi.mocked(getUpload)
        .mockResolvedValueOnce({ ...version1Backup, sameNamePeople: 2 })
        .mockRejectedValue(new ApiError('Timed out', 500));
      renderImport();
      await pickBackup();
      const moved = { name: 'import.movedServer.label' };
      await userEvent.click(await screen.findByRole('checkbox', moved));

      expect(await screen.findByText('import.backup.readFailed Timed out')).toBeInTheDocument();
      expect(startButton()).toBeDisabled();
      await userEvent.click(screen.getByRole('checkbox', moved));
      expect(screen.queryByText('import.backup.readFailed Timed out')).toBeNull();
      expect(startButton()).toBeEnabled();
    });

    it('says how many people are matched by username once they are', async () => {
      vi.mocked(getUpload).mockResolvedValue({ ...version1Backup, sameNamePeople: 5 });
      renderImport();
      await pickBackup();
      const moved = await screen.findByRole('checkbox', { name: 'import.movedServer.label' });
      expect(screen.queryByText('import.backup.matched')).toBeNull();

      await userEvent.click(moved);

      expect(await screen.findByText('import.backup.matched')).toBeInTheDocument();
      expect(screen.getByText('import.backup.people 5')).toBeInTheDocument();
    });

    it('treats a problem it does not know as an ordinary failure', async () => {
      vi.mocked(getUpload).mockRejectedValue(new ApiError('Refused', 422, { problem: 'new' }));
      renderImport();
      await pickBackup();

      expect(await screen.findByText('import.backup.readFailed Refused')).toBeInTheDocument();
    });

    it('says so when something else answered the upload', async () => {
      vi.mocked(upload).mockResolvedValue(undefined as unknown as { uploadId: string });
      renderImport();
      await pickBackup();

      expect(await screen.findByText('import.backup.foreignAnswer')).toBeInTheDocument();
    });

    it('deletes an upload that was canceled after the server had it', async () => {
      const answer = heldAnswer<{ uploadId: string }>();
      vi.mocked(upload).mockReturnValue(answer.promise);
      renderImport();
      await pickBackup();
      await userEvent.click(screen.getByRole('button', { name: 'common:actions.cancel' }));
      answer.resolve({ uploadId: 'upload-1' });

      await waitFor(() => expect(deleteUpload).toHaveBeenCalledExactlyOnceWith('upload-1'));
    });

    it('announces the question while no server of the file is chosen', async () => {
      vi.mocked(getUpload).mockResolvedValue({
        ...version1Backup,
        kind: 'jellystat2',
        plays: 0,
        servers: [{ id: 'old', name: 'Old box', plays: 900, samePicked: false }],
      });
      renderImport();
      await pickBackup();
      await screen.findByRole('radiogroup');

      const announced = screen.getAllByRole('status').map((region) => region.textContent);
      expect(announced).toContain('import.backup.whichServer Attic');
      expect(announced).not.toContain('import.backup.serverPlays 0');
    });

    it('says it is reading while the look waits for the network', async () => {
      renderImport();
      onlineManager.setOnline(false);
      try {
        await pickBackup();
        expect(await screen.findByText('import.backup.reading')).toBeInTheDocument();
        expect(getUpload).not.toHaveBeenCalled();
      } finally {
        onlineManager.setOnline(true);
      }
    });

    it('announces the plays once the look is done', async () => {
      renderImport();
      await pickBackup();

      await waitFor(() =>
        expect(screen.getAllByRole('status').map((region) => region.textContent)).toContain(
          'import.backup.serverPlays 1200'
        )
      );
    });

    it('deletes the upload when the file is removed', async () => {
      renderImport();
      await pickBackup();
      await screen.findByText('Jellystat 1');

      await userEvent.click(screen.getByRole('button', { name: 'import.dropzone.removeFile' }));

      expect(deleteUpload).toHaveBeenCalledExactlyOnceWith('upload-1');
      expect(screen.queryByText('Jellystat 1')).toBeNull();
      expect(startButton()).toBeDisabled();
    });
  });

  it('asks about a move when Tautulli watches another server, and starts without an answer', async () => {
    vi.mocked(useServers).mockReturnValue({
      data: [{ id: 'plex-1', name: 'Den', type: 'plex' }],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);
    vi.mocked(api.import.tautulli.test).mockResolvedValue({
      success: true,
      message: '',
      sameServer: false,
    });
    renderImport();

    const moved = await screen.findByRole('checkbox', { name: 'import.movedServer.label' });
    expect(moved).toHaveAccessibleDescription('import.movedServer.tautulli Den');
    expect(api.import.tautulli.test).toHaveBeenCalledExactlyOnceWith(
      'http://tautulli:8181',
      'key',
      'plex-1',
      { onlySameServer: true }
    );
    expect(screen.getByRole('button', { name: 'import.startImport' })).toBeEnabled();

    await userEvent.click(moved);
    await userEvent.click(screen.getByRole('button', { name: 'import.startImport' }));
    expect(api.import.tautulli.start).toHaveBeenCalledWith('plex-1', false, false, true);
  });

  describe('the question whether Tautulli watches the server', () => {
    const { test, start } = api.import.tautulli;
    const startButton = () => screen.getByRole('button', { name: 'import.startImport' });
    const moved = { name: 'import.movedServer.label' };

    beforeEach(() => {
      vi.mocked(useServers).mockReturnValue({
        data: [{ id: 'plex-1', name: 'Den', type: 'plex' }],
        isLoading: false,
      } as unknown as ReturnType<typeof useServers>);
    });

    it('is asked again by a connection test, after Tautulli was down when the page opened', async () => {
      vi.mocked(test).mockResolvedValueOnce({ success: false, message: 'down' });
      renderImport();
      await waitFor(() => expect(startButton()).toBeEnabled());
      expect(screen.queryByRole('checkbox', moved)).toBeNull();

      vi.mocked(test).mockResolvedValue({ success: true, message: '', sameServer: false });
      await userEvent.click(screen.getByRole('button', { name: 'common:states.connected' }));

      expect(await screen.findByRole('checkbox', moved)).toBeInTheDocument();
    });

    it('is asked once, not again when the page gets the focus back', async () => {
      vi.mocked(test)
        .mockClear()
        .mockResolvedValue({ success: true, message: '', sameServer: true });
      renderImport();
      await waitFor(() => expect(startButton()).toBeEnabled());

      act(() => focusManager.setFocused(false));
      await act(async () => {
        focusManager.setFocused(true);
        await Promise.resolve();
      });
      focusManager.setFocused(undefined);

      expect(test).toHaveBeenCalledTimes(1);
    });

    it('is open again once another Tautulli is saved', async () => {
      vi.mocked(test).mockResolvedValue({ success: true, message: '', sameServer: false });
      const saved = vi.mocked(useSettings).getMockImplementation()!;
      const { rerender } = render(<ImportSources />, { wrapper: Providers });
      await userEvent.click(await screen.findByRole('checkbox', moved));
      expect(screen.getByRole('checkbox', moved)).toBeChecked();

      vi.mocked(useSettings).mockReturnValue({
        data: { tautulliUrl: 'http://other:8181', tautulliApiKey: 'key' },
        isLoading: false,
      } as unknown as ReturnType<typeof useSettings>);
      try {
        rerender(<ImportSources />);
        expect(await screen.findByRole('checkbox', moved)).not.toBeChecked();
      } finally {
        vi.mocked(useSettings).mockImplementation(saved);
      }
    });

    it('holds Start until the first answer, and says it is testing meanwhile', async () => {
      const answer = heldAnswer<Awaited<ReturnType<typeof test>>>();
      vi.mocked(test).mockReturnValue(answer.promise);
      renderImport();
      expect(startButton()).toBeDisabled();
      expect(screen.getByRole('button', { name: 'import.testing' })).toBeEnabled();

      answer.resolve({ success: true, message: '', sameServer: true });
      await waitFor(() => expect(startButton()).toBeEnabled());
      expect(screen.getByRole('button', { name: 'common:states.connected' })).toBeInTheDocument();
      expect(start).not.toHaveBeenCalled();
    });
  });

  it('shows only the importer for the server type it is given', () => {
    vi.mocked(useServers).mockReturnValue({
      data: [
        { id: 'plex-1', name: 'Den', type: 'plex' },
        { id: 'jf-1', name: 'Jelly', type: 'jellyfin' },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useServers>);

    const { unmount } = render(<ImportSources serverType="plex" />, { wrapper: Providers });
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.getByLabelText('import.tautulliUrl')).toBeInTheDocument();
    expect(screen.queryByText('import.playbackReporting')).not.toBeInTheDocument();
    unmount();

    render(<ImportSources serverType="jellyfin" />, { wrapper: Providers });
    expect(screen.queryByLabelText('import.tautulliUrl')).not.toBeInTheDocument();
    expect(screen.getByText('import.uploadJellystatBackup')).toBeInTheDocument();
  });
});
