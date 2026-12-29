import type { ComponentProps } from 'react';
import { beforeAll, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { initI18n } from '@tracearr/translations';
import type { HistoryFilterOptions, ProfileFilterOption } from '@tracearr/shared';
import { HistoryFiltersBar } from './HistoryFilters';
import { DEFAULT_COLUMN_VISIBILITY } from './historyColumns';
import type { HistoryFilters } from '@/hooks/queries/useHistory';

beforeAll(async () => {
  await initI18n({ lng: 'en' });
});

const mergedPerson = {
  id: 'su-representative',
  username: 'alice_plex',
  thumbUrl: null,
  serverId: 'server-1',
  identityName: 'Alice',
  serverUserIds: ['su-representative', 'su-secondary'],
};

const soloPerson = {
  id: 'su-bob',
  username: 'bob',
  thumbUrl: null,
  serverId: 'server-1',
  identityName: null,
  serverUserIds: ['su-bob'],
};

const filterOptions: HistoryFilterOptions = {
  platforms: [],
  products: [],
  devices: [],
  countries: [],
  cities: [],
  users: [mergedPerson, soloPerson],
  profiles: [],
};

const alicesMain: ProfileFilterOption = {
  id: 'p-morgan',
  name: 'Morgan',
  serverUserId: 'su-secondary',
  accountUsername: 'alice_tofa',
  serverName: 'Den',
  main: true,
  removed: false,
};

const bobsMain: ProfileFilterOption = {
  ...alicesMain,
  id: 'p-casey',
  name: 'Casey',
  serverUserId: 'su-solo',
  accountUsername: 'bob_tofa',
};

const withProfiles: HistoryFilterOptions = {
  ...filterOptions,
  profiles: [
    bobsMain,
    alicesMain,
    { ...alicesMain, id: 'p-robin', name: 'Robin', main: false },
    { ...alicesMain, id: 'p-sam', name: 'Sam', main: false, removed: true },
  ],
};

function renderBar(
  filters: HistoryFilters,
  overrides: Partial<HistoryFilters> = {},
  bar: {
    isFetching?: boolean;
    options?: HistoryFilterOptions;
    firstPlay?: ComponentProps<typeof HistoryFiltersBar>['firstPlay'];
  } = {}
) {
  const onFiltersChange = vi.fn();
  const view = render(
    <HistoryFiltersBar
      filters={{ ...filters, ...overrides }}
      onFiltersChange={onFiltersChange}
      timeRange={{ period: 'month' }}
      onTimeRangeChange={vi.fn()}
      filterOptions={bar.options ?? filterOptions}
      columnVisibility={DEFAULT_COLUMN_VISIBILITY}
      onColumnToggle={vi.fn()}
      isFetching={bar.isFetching}
      firstPlay={bar.firstPlay}
    />
  );
  return { onFiltersChange, container: view.container };
}

describe('HistoryFiltersBar', () => {
  it('shows one chip for a merged person even though both of their account ids are selected', () => {
    renderBar({ serverUserIds: ['su-representative', 'su-secondary'] });

    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument();
  });

  it('toggling the merged person on adds both of their account ids to the filter', async () => {
    const { onFiltersChange } = renderBar({});

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await waitFor(() => expect(screen.getByText('Users')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Users'));
    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Alice'));

    expect(onFiltersChange).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUserIds: expect.arrayContaining(['su-representative', 'su-secondary']),
      })
    );
    const calls = onFiltersChange.mock.calls;
    const lastCall = calls[calls.length - 1]?.[0] as HistoryFilters;
    expect(lastCall.serverUserIds).toHaveLength(2);
  });

  it('toggling an already-selected merged person off removes both of their account ids', async () => {
    const { onFiltersChange } = renderBar({
      serverUserIds: ['su-representative', 'su-secondary', 'su-bob'],
    });

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await waitFor(() => expect(screen.getByText('Users')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Users'));
    await waitFor(() => expect(screen.getByText('Alice')).toBeInTheDocument());
    await userEvent.click(screen.getByText('Alice'));

    expect(onFiltersChange).toHaveBeenCalledWith(
      expect.objectContaining({ serverUserIds: ['su-bob'] })
    );
  });

  it('shows the refresh indicator while a background fetch is in flight', () => {
    const { container } = renderBar({}, {}, { isFetching: true });

    expect(container.querySelector('.animate-spin')).toBeInTheDocument();
  });

  it('hides the refresh indicator once no fetch is in flight', () => {
    const { container } = renderBar({}, {}, { isFetching: false });

    expect(container.querySelector('.animate-spin')).not.toBeInTheDocument();
  });

  it('sets the network filter from the menu', async () => {
    const { onFiltersChange } = renderBar({});

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await waitFor(() => expect(screen.getByText('Network')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Local' }));

    expect(onFiltersChange).toHaveBeenLastCalledWith(expect.objectContaining({ network: 'local' }));
  });

  it('clears the network filter when the selected option is clicked again', async () => {
    const { onFiltersChange } = renderBar({ network: 'local' });

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await waitFor(() => expect(screen.getByText('Network')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Local' }));

    const calls = onFiltersChange.mock.calls;
    const lastCall = calls[calls.length - 1]?.[0] as HistoryFilters;
    expect(lastCall.network).toBeUndefined();
  });

  it('lets the user pick trailers', async () => {
    const { onFiltersChange } = renderBar({});

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await waitFor(() => expect(screen.getByText('Network')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Trailers' }));

    expect(onFiltersChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaTypes: ['trailer'] })
    );
  });

  it('lists an account with a non-main profile, its main one as the account, and filters to the one picked', async () => {
    const { onFiltersChange } = renderBar({}, {}, { options: withProfiles });

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await userEvent.click(await screen.findByText('Profiles'));
    const account = await screen.findByRole('group', { name: 'alice_tofa' });
    expect(within(account).getByRole('menuitemcheckbox', { name: 'alice_tofa' })).toBeVisible();
    expect(within(account).getByRole('menuitemcheckbox', { name: 'Sam (removed)' })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'bob_tofa' })).not.toBeInTheDocument();
    await userEvent.click(within(account).getByRole('menuitemcheckbox', { name: 'Robin' }));

    expect(onFiltersChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ profileIds: ['p-robin'] })
    );
  });

  it('heads the profiles by account only when more than one account is listed', async () => {
    const openProfiles = async () => {
      await userEvent.click(screen.getByRole('button', { name: /filters/i }));
      await userEvent.click(await screen.findByText('Profiles'));
      return screen.findByRole('group', { name: 'alice_tofa' });
    };

    renderBar({}, {}, { options: withProfiles });
    expect(within(await openProfiles()).getAllByText('alice_tofa')).toHaveLength(1);
    cleanup();

    const bobsKids = { ...bobsMain, id: 'p-kids', name: 'Kids', main: false };
    renderBar(
      {},
      {},
      { options: { ...withProfiles, profiles: [...withProfiles.profiles, bobsKids] } }
    );
    expect(within(await openProfiles()).getAllByText('alice_tofa')).toHaveLength(2);
  });

  it('has no Profiles filter when every account has only its main profile', async () => {
    renderBar({}, {}, { options: { ...filterOptions, profiles: [alicesMain, bobsMain] } });

    await userEvent.click(screen.getByRole('button', { name: /filters/i }));

    expect(await screen.findByText('Users')).toBeInTheDocument();
    expect(screen.queryByText('Profiles')).not.toBeInTheDocument();
  });

  const renderMemberBar = (columnVisibility = DEFAULT_COLUMN_VISIBILITY) =>
    render(
      <HistoryFiltersBar
        filters={{}}
        onFiltersChange={vi.fn()}
        timeRange={{ period: 'month' }}
        onTimeRangeChange={vi.fn()}
        filterOptions={withProfiles}
        columnVisibility={columnVisibility}
        onColumnToggle={vi.fn()}
        isMember
      />
    );

  it('has no Users or Profiles filter for a member', async () => {
    renderMemberBar();

    await userEvent.click(screen.getByRole('button', { name: /Filters/ }));

    expect(screen.queryByText('Users')).not.toBeInTheDocument();
    expect(screen.queryByText('Profiles')).not.toBeInTheDocument();
    expect(screen.getByText('Platforms')).toBeInTheDocument();
  });

  it('counts the checked columns the menu lists on the Columns badge, leaving out Server on one server', async () => {
    renderBar({});
    const columns = screen.getByRole('button', { name: /Columns/ });

    await userEvent.click(columns);
    const items = screen.getAllByRole('menuitemcheckbox');
    const checked = items.filter((item) => item.getAttribute('aria-checked') === 'true');

    expect(items.map((item) => item.textContent)).not.toContain('Server');
    expect(columns).toHaveTextContent(new RegExp(`Columns${checked.length}$`));
  });

  it('shows no Columns badge for a member with every listed column on', () => {
    renderMemberBar({ ...DEFAULT_COLUMN_VISIBILITY, ip: true, user: false });

    expect(screen.getByRole('button', { name: /Columns/ })).toHaveTextContent(/^Columns$/);
  });

  it('has no User column toggle for a member', async () => {
    renderMemberBar();

    await userEvent.click(screen.getByRole('button', { name: /Columns/ }));

    expect(screen.queryByRole('menuitemcheckbox', { name: 'User' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Date' })).toBeInTheDocument();
  });
  it('shows the city and region as chips and removes only the one clicked', async () => {
    const { onFiltersChange } = renderBar({
      geoCountries: ['US'],
      geoCity: 'Ogden',
      geoRegion: 'Utah',
    });

    const cityChip = screen.getByText('Ogden').closest('[data-slot="badge"]');
    expect(screen.getByText('Utah')).toBeInTheDocument();
    if (!(cityChip instanceof HTMLElement)) throw new Error('no city chip');
    await userEvent.click(within(cityChip).getByRole('button'));

    expect(onFiltersChange).toHaveBeenCalledWith({ geoCountries: ['US'], geoRegion: 'Utah' });
  });

  it('shows a missing city and region as Unknown chips', async () => {
    const { onFiltersChange } = renderBar({ geoCityMissing: true, geoRegionMissing: true });

    const chips = screen.getAllByText('Unknown');
    expect(chips).toHaveLength(2);
    const regionChip = chips[1]?.closest('[data-slot="badge"]');
    if (!(regionChip instanceof HTMLElement)) throw new Error('no region chip');
    await userEvent.click(within(regionChip).getByRole('button'));

    expect(onFiltersChange).toHaveBeenCalledWith({ geoCityMissing: true });
  });

  const chip = (value: string) => {
    const badge = screen.getByText(value).closest('[data-slot="badge"]');
    if (!(badge instanceof HTMLElement)) throw new Error(`no chip with ${value}`);
    return badge;
  };

  it('shows a chip for the device, the format and the short plays, and removes the one clicked', async () => {
    const filters: HistoryFilters = {
      deviceKeys: ['den'],
      videoCodecs: ['HEVC'],
      excludeShortSessions: true,
    };
    const { onFiltersChange } = renderBar(
      filters,
      {},
      { firstPlay: { playerName: 'Den', product: 'Plex for Roku' } }
    );

    expect(chip('Den')).toHaveTextContent('Device:Den');
    expect(chip('HEVC')).toHaveTextContent('Format:HEVC');
    expect(chip('Hidden')).toHaveTextContent('Short plays:Hidden');
    await userEvent.click(within(chip('Den')).getByRole('button'));

    const { deviceKeys: _, ...others } = filters;
    expect(onFiltersChange).toHaveBeenCalledWith(others);
  });

  it.each([
    ['its app when it has no name', { playerName: '', product: 'Infuse' }, ['den'], 'Infuse'],
    ['a count when no play is listed', undefined, ['den'], '1 selected'],
    [
      'a count for several',
      { playerName: 'Den', product: 'Infuse' },
      ['den', 'attic'],
      '2 selected',
    ],
  ])('names a device by %s', (_, firstPlay, deviceKeys, name) => {
    renderBar({ deviceKeys }, {}, { firstPlay });

    expect(chip(name)).toHaveTextContent(`Device:${name}`);
  });
});
