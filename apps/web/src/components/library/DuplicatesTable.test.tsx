import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  formatMediaTech,
  type DuplicateGroup,
  type DuplicateItem,
  type DuplicateItemVersion,
  type DuplicateKind,
  type DuplicatesResponse,
} from '@tracearr/shared';
import { makeServers } from '@/test/servers';
import { DuplicatesTable } from './DuplicatesTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
    i18n: { language: 'en-US' },
  }),
}));

const useDuplicateFiles = vi.fn();
const useLibraryDuplicates = vi.fn();
vi.mock('@/hooks/queries/useLibrary', () => ({
  DUPLICATES_PAGE_SIZE: 10,
  useDuplicateFiles: (itemIds: string[]) => useDuplicateFiles(itemIds),
  useLibraryDuplicates: (...args: unknown[]) => useLibraryDuplicates(...args),
}));

const GB = 1024 ** 3;
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const FOLDER = '/data/movies/Blade Runner 2049 (2017)';

function file(overrides: Partial<DuplicateItemVersion> = {}): DuplicateItemVersion {
  return {
    serverVersionKey: '42858',
    resolution: '1080p',
    videoCodec: 'HEVC',
    audioCodec: 'EAC3',
    audioChannels: 6,
    durationSeconds: 9840,
    editionTitle: null,
    fileSize: 12 * GB,
    filePath: `${FOLDER}/BR2049.BluRay.mkv`,
    ...overrides,
  };
}

const TWO_FILES = [
  file(),
  file({ serverVersionKey: '42859', fileSize: 4 * GB, filePath: `${FOLDER}/BR2049.WEB.mkv` }),
];

function item(overrides: Partial<DuplicateItem> = {}): DuplicateItem {
  return {
    id: ITEM_ID,
    serverId: 'srv-1',
    serverName: 'Plex',
    libraryId: '1',
    libraryName: 'Movies',
    title: 'Blade Runner 2049',
    year: 2017,
    mediaType: 'movie',
    grandparentTitle: null,
    parentTitle: null,
    seasonNumber: null,
    episodeNumber: null,
    fileSize: 16 * GB,
    resolution: '1080p',
    versions: TWO_FILES,
    ...overrides,
  };
}

function group(overrides: Partial<DuplicateGroup> = {}): DuplicateGroup {
  return {
    matchKey: 'imdb:movie:tt0000001',
    kind: 'duplicate',
    doubt: null,
    totalStorageBytes: 16 * GB,
    countedFiles: 2,
    countedBytes: 16 * GB,
    potentialSavingsBytes: 4 * GB,
    uhd: null,
    items: [item()],
    ...overrides,
  };
}

function response(
  duplicates: DuplicateGroup[],
  groupsByKind: Partial<Record<DuplicateKind, number>> = {},
  total = duplicates.length
): DuplicatesResponse {
  return {
    duplicates,
    summary: {
      groupsByKind: { duplicate: 1, possible: 0, version: 0, ...groupsByKind },
      totalGroups: 1,
      totalPotentialSavingsBytes: 4 * GB,
    },
    pagination: { page: 1, pageSize: 10, total },
  };
}

/** Answers each kind with its response; the hook asks for duplicates when no kind is given. */
function answer(byKind: Partial<Record<DuplicateKind, DuplicatesResponse>>) {
  useLibraryDuplicates.mockImplementation((_ids: string[], kind: DuplicateKind = 'duplicate') => ({
    data: byKind[kind],
    isLoading: !byKind[kind],
    isError: false,
  }));
}

function renderTable(serverCount = 1) {
  const servers = makeServers(serverCount);
  return render(
    <DuplicatesTable
      serverIds={servers.map((server) => server.id)}
      isMultiServer={serverCount > 1}
      selectedServers={servers}
    />
  );
}

const lastQuery = () => useLibraryDuplicates.mock.lastCall?.slice(1);
const openTab = (name: RegExp) => userEvent.click(screen.getByRole('tab', { name }));
const openRow = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.clearAllMocks();
  useDuplicateFiles.mockReturnValue({ data: undefined });
  answer({ duplicate: response([group()]) });
});

describe('DuplicatesTable', () => {
  it('shows each file by its path and only checks a group once it is expanded', async () => {
    renderTable();

    expect(useDuplicateFiles).not.toHaveBeenCalled();
    expect(screen.queryByText(`${FOLDER}/BR2049.WEB.mkv`)).not.toBeInTheDocument();

    const opener = screen.getByRole('button', { name: /Blade Runner 2049/ });
    opener.focus();
    await userEvent.keyboard('{Enter}');

    expect(opener).toHaveAttribute('aria-expanded', 'true');
    expect(useDuplicateFiles).toHaveBeenLastCalledWith([ITEM_ID]);
    const files = screen.getAllByRole('listitem').map((row) => row.textContent);
    expect(files).toEqual([
      `1080p12 GB2h 44mEAC3 5.1Movies${FOLDER}/BR2049.BluRay.mkv`,
      `1080p4 GB2h 44mEAC3 5.1Movies${FOLDER}/BR2049.WEB.mkv`,
    ]);
  });

  it('flags only the version the server reported as gone', async () => {
    useDuplicateFiles.mockReturnValue({
      data: {
        checked: true,
        files: [
          { itemId: ITEM_ID, serverVersionKey: '42858', exists: true },
          { itemId: ITEM_ID, serverVersionKey: '42859', exists: false },
        ],
      },
    });
    renderTable();

    await openRow(/Blade Runner 2049/);

    const missing = screen.getByText('library.storage.missingOnServer');
    expect(missing.closest('li')?.textContent).toContain('BR2049.WEB.mkv');
  });

  it('heads a movie group with its title, year and Movie badge', () => {
    renderTable();

    expect(screen.getByText('Blade Runner 2049')).toBeInTheDocument();
    expect(screen.getByText('(2017)')).toBeInTheDocument();
    expect(screen.getByText('media.movie')).toBeInTheDocument();
  });

  it('heads an episode group with the series title over the episode', () => {
    const episode = item({
      title: 'Grilled',
      mediaType: 'episode',
      grandparentTitle: 'Breaking Bad',
      seasonNumber: 2,
      episodeNumber: 2,
      year: 2009,
    });
    answer({ duplicate: response([group({ items: [episode] })]) });
    renderTable();

    expect(screen.getByText('Breaking Bad')).toBeInTheDocument();
    expect(screen.getByText('S02E02 Grilled')).toBeInTheDocument();
    expect(screen.queryByText('(2009)')).not.toBeInTheDocument();
    expect(screen.getByText('media.tv')).toBeInTheDocument();
  });

  it('heads a music group with the artist and album and names its files by audio codec', async () => {
    const track = item({
      title: 'Redbone',
      mediaType: 'track',
      grandparentTitle: 'Childish Gambino',
      parentTitle: 'Awaken, My Love!',
      year: null,
      versions: [file({ resolution: null, audioCodec: 'flac', audioChannels: 2 })],
    });
    answer({ duplicate: response([group({ items: [track] })]) });
    renderTable();

    expect(screen.getByText('Childish Gambino · Awaken, My Love!')).toBeInTheDocument();
    expect(screen.getByText('media.music')).toBeInTheDocument();
    await openRow(/Redbone/);
    expect(screen.getByText(formatMediaTech('flac'))).toBeInTheDocument();
    expect(screen.getByText('Stereo')).toBeInTheDocument();
  });

  it('draws what can be freed as a part of the counted files and says it in words', () => {
    const three = group({
      totalStorageBytes: 100 * GB,
      countedFiles: 3,
      countedBytes: 40 * GB,
      potentialSavingsBytes: 10 * GB,
    });
    const smaller = group({ matchKey: 'other' });
    answer({ duplicate: response([three, smaller]) });
    const { container } = renderTable();

    const [, first, second] = screen.getAllByRole('row');
    expect(within(first!).getByRole('cell', { name: '3' })).toBeInTheDocument();
    expect(first).toHaveTextContent('library.storage.sizeOfTotal:{"size":"10 GB","total":"40 GB"}');
    expect(first).toHaveTextContent('25%');
    const parts = [...container.querySelectorAll<HTMLElement>('[data-slot="size-part"]')];
    expect(parts.slice(0, 2).map((part) => part.style.width)).toEqual(['75%', '25%']);
    expect(second!.querySelector<HTMLElement>('.flex.h-full')?.style.width).toBe('40%');
  });

  it('lists the files that do not count after the copies and calls them versions', async () => {
    const uhd = file({ serverVersionKey: '1', resolution: '4k', isCounted: false });
    const versions = [uhd, { ...TWO_FILES[0]!, isCounted: true }, TWO_FILES[1]!];
    answer({ duplicate: response([group({ items: [item({ versions })] })]) });
    renderTable();

    await openRow(/Blade Runner 2049/);

    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.firstChild?.textContent)).toEqual(['1080p', '1080p', '4K']);
    expect(rows.map((row) => !!within(row).queryByText('common:labels.version'))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('shows the edition of a file, and marks nothing in a list where nothing is counted', async () => {
    const versions = TWO_FILES.map((entry) => ({ ...entry, isCounted: false }));
    versions[1]!.editionTitle = 'Extended';
    const editions = group({ kind: 'version', items: [item({ versions })] });
    answer({
      duplicate: response([group()], { version: 1 }),
      version: response([editions], { version: 1 }),
    });
    renderTable();

    await openTab(/duplicateTabs\.versions/);
    await openRow(/Blade Runner 2049/);

    expect(screen.getByText('Extended').closest('li')?.textContent).toContain('BR2049.WEB.mkv');
    expect(screen.queryByText('common:labels.version')).not.toBeInTheDocument();
  });

  it('names the server of each file with several servers and marks a mirror', async () => {
    const mirror = item({
      id: 'other',
      serverId: 'srv-2',
      versions: [file({ isMirror: true })],
    });
    answer({ duplicate: response([group({ items: [item({ serverId: 'srv-1' }), mirror] })]) });
    renderTable(2);

    await openRow(/Blade Runner 2049/);

    const [first, second] = makeServers(2);
    const rows = screen.getAllByRole('listitem');
    expect(rows.filter((row) => within(row).queryByText(first!.name))).toHaveLength(2);
    const marked = screen.getByText('library.storage.mirror').closest('li');
    expect(within(marked!).getByText(second!.name)).toBeInTheDocument();
  });

  it('has no tabs while there are only duplicates', () => {
    renderTable();

    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
  });

  it('says what speaks against a possible group and shows both titles', async () => {
    const possible = group({
      kind: 'possible',
      doubt: 'name',
      potentialSavingsBytes: 0,
      items: [item(), item({ id: 'other', title: 'Blade Runner: 2049' })],
    });
    answer({
      duplicate: response([group()], { possible: 1 }),
      possible: response([possible], { possible: 1 }),
    });
    renderTable();

    await openTab(/duplicateTabs\.possible:\{"count":1\}/);
    expect(screen.getByText('library.storage.duplicateDoubt.name')).toBeInTheDocument();

    await openRow(/Blade Runner 2049/);
    expect(
      within(screen.getAllByRole('list')[0]!).getAllByText(/^Blade Runner:? 2049$/)
    ).toHaveLength(4);
  });

  it('keeps the open tab when its list has become empty', async () => {
    answer({ duplicate: response([group()], { possible: 1 }), possible: response([]) });
    renderTable();

    await openTab(/duplicateTabs\.possible/);

    expect(
      screen.getByRole('tab', { name: 'library.storage.duplicateTabs.possible:{"count":0}' })
    ).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('common:empty.noResults')).toBeInTheDocument();
  });

  it('shows the size and plays of the 4K file, no number where they are not known, and a mirror once', async () => {
    const mirror = item({ id: 'other', versions: [file({ isMirror: true })] });
    const version = (matchKey: string, uhd: DuplicateGroup['uhd']) =>
      group({ matchKey, kind: 'version', potentialSavingsBytes: 0, uhd, items: [item(), mirror] });
    const versions = [
      version('a', { bytes: 60 * GB, plays: 0 }),
      version('b', { bytes: 50 * GB, plays: null }),
      version('c', null),
    ];
    answer({
      duplicate: response([group()], { version: 3 }),
      version: response(versions, { version: 3 }),
    });
    renderTable();

    await openTab(/duplicateTabs\.versions/);

    const cells = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell').slice(1, 3));
    expect(cells.map((row) => row.map((cell) => cell.textContent))).toEqual([
      ['60 GB', '0'],
      ['50 GB', '—'],
      ['—', '—'],
    ]);
    expect(screen.getAllByText('1080p 12 GB, 1080p 4 GB')).toHaveLength(3);
    expect(screen.getByText('library.storage.uhdPlaysNote')).toBeInTheDocument();
  });

  it('sorts and pages on the server, each list by itself', async () => {
    answer({
      duplicate: response([group()], { version: 30 }, 30),
      version: response([group({ kind: 'version' })], { version: 30 }, 30),
    });
    renderTable();

    await openTab(/duplicateTabs\.versions/);
    await userEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(lastQuery()).toEqual(['version', 2, 'size', 'desc']);
    await userEvent.click(screen.getByRole('button', { name: 'library.storage.colUhdPlays' }));
    expect(lastQuery()).toEqual(['version', 1, 'plays', 'asc']);

    await openTab(/duplicateTabs\.duplicates/);
    expect(lastQuery()).toEqual(['duplicate', 1, 'size', 'desc']);
  });

  it('goes back to the last page when fewer pages are left', async () => {
    answer({ duplicate: response([group()], {}, 30) });
    const { rerender } = renderTable();
    await userEvent.click(screen.getByRole('button', { name: /next/i }));

    answer({ duplicate: response([group()]) });
    rerender(<DuplicatesTable serverIds={['srv-1']} isMultiServer={false} selectedServers={[]} />);

    expect(lastQuery()).toEqual(['duplicate', 1, 'size', 'desc']);
  });

  it('offers a retry when the list failed to load', async () => {
    const refetch = vi.fn();
    useLibraryDuplicates.mockReturnValue({ data: undefined, isError: true, refetch });
    renderTable();

    expect(screen.getByText('library.storage.duplicatesFailed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'actions.tryAgain' }));
    expect(refetch).toHaveBeenCalled();
  });
});
