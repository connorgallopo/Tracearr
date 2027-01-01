import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { serverScopeFromIds, serverScopeKey } from '@tracearr/shared';

const auth = vi.hoisted(() => ({
  loading: false,
  unreachable: false,
  user: null as {
    userId?: string;
    role: string;
    serverIds: string[];
    impersonatedBy?: string;
  } | null,
}));
vi.mock('./useAuth', () => ({
  useAuth: () => ({
    user: auth.user,
    isLoading: auth.loading,
    isAuthenticated: !!auth.user,
    isSignedOut: !auth.user && !auth.loading && !auth.unreachable,
  }),
}));

vi.mock('@/lib/api', () => ({
  api: { servers: { list: vi.fn() } },
}));

import { api } from '@/lib/api';
import { ServerProvider, useServer } from './useServer';

const KEY = 'tracearr_server_scope';
const OLD_KEY = 'tracearr_selected_servers';
const OLD_USER_KEY = 'tracearr_selected_servers_user';
const OWNERS_PICK = JSON.stringify({
  picked: ['s1', 's2'],
  leftOut: ['s3'],
  lastIds: ['s1', 's2'],
  userId: 'owner-1',
});

/** s1 is the oldest server and s5 the newest. */
const server = (id: string) => ({
  id,
  name: id,
  type: 'plex',
  createdAt: `2026-01-0${id.slice(1)}T00:00:00.000Z`,
});
const servers = ['s1', 's2', 's3'].map(server);

const saved = () => JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;

function wrapper(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <ServerProvider>{children}</ServerProvider>
      </QueryClientProvider>
    );
  };
}

describe('ServerProvider selection storage', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(KEY, OWNERS_PICK);
    auth.loading = false;
    auth.unreachable = false;
    vi.mocked(api.servers.list).mockResolvedValue(servers as never);
  });

  it('stores a pick made by the owner', async () => {
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: ['s1', 's2', 's3'] };
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => result.current.deselectAllExcept('s2'));

    expect(saved()).toEqual({
      picked: ['s2'],
      leftOut: ['s1', 's3'],
      lastIds: ['s2'],
      userId: 'owner-1',
    });
  });

  it('keeps the owner pick intact while viewing as a member, in memory or on disk', async () => {
    auth.user = { role: 'member', serverIds: ['s1'], impersonatedBy: 'owner-1' };
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.selectedServerIds).toEqual(['s1']));

    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);

    act(() => result.current.selectAllServers());
    act(() => result.current.deselectAllExcept('s1'));
    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);
  });

  it('does not clear the stored pick when the preview ends and the session goes away', async () => {
    auth.user = { role: 'member', serverIds: ['s1'], impersonatedBy: 'owner-1' };
    const { result, rerender } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    auth.user = null;
    rerender();

    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);
  });

  it('still clears the pick on a normal sign-out', async () => {
    auth.user = { role: 'owner', serverIds: [] };
    const { result, rerender } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    auth.user = null;
    rerender();

    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('keeps the stored pick while /me loads and the same owner comes back', async () => {
    auth.loading = true;
    auth.user = null;
    const { result, rerender } = renderHook(() => useServer(), { wrapper: wrapper() });
    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);

    auth.loading = false;
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: [] };
    rerender();
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);
    expect(result.current.selectedServerIds).toEqual(['s1', 's2']);
  });

  it('keeps the stored pick when /me cannot be reached on load', async () => {
    auth.user = null;
    auth.unreachable = true;
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(localStorage.getItem(KEY)).toBe(OWNERS_PICK);
  });

  it('does not hand the owner pick to a different account', async () => {
    auth.user = { userId: 'member-2', role: 'member', serverIds: ['s1', 's2', 's3'] };
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.servers).toHaveLength(3));

    expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3']);
    expect(saved()).toEqual({
      picked: [],
      leftOut: [],
      lastIds: ['s1', 's2', 's3'],
      userId: 'member-2',
    });
  });
});

describe('ServerProvider choice', () => {
  const save = (picked: string[], leftOut: string[], lastIds = picked) =>
    localStorage.setItem(KEY, JSON.stringify({ picked, leftOut, lastIds, userId: 'owner-1' }));
  const answer = (ids: string[]) =>
    vi.mocked(api.servers.list).mockResolvedValue(ids.map(server) as never);

  /** Mounts the provider and hands back a way to answer /servers again, as a socket event would. */
  async function mount(ids: string[]) {
    answer(ids);
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: ids };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderHook(() => useServer(), { wrapper: wrapper(client) });
    await waitFor(() => expect(view.result.current.servers).toHaveLength(ids.length));
    const refetch = async (next: string[]) => {
      answer(next);
      await act(() => client.invalidateQueries({ queryKey: ['servers'] }));
      await waitFor(() => expect(view.result.current.servers).toHaveLength(next.length));
    };
    return { ...view, client, refetch };
  }

  beforeEach(() => {
    localStorage.clear();
    auth.loading = false;
    auth.unreachable = false;
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: [] };
  });

  it('follows a server added while everything is selected', async () => {
    const { result, refetch } = await mount(['s1']);

    await refetch(['s1', 's2']);

    expect(result.current.selectedServerIds).toEqual(['s1', 's2']);
    expect(saved()).toMatchObject({ leftOut: [], lastIds: ['s1', 's2'] });
  });

  it('starts a load of all servers with the last known ids', async () => {
    save([], [], ['s1', 's2']);
    answer(['s1', 's2', 's3']);
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    expect(result.current.selectedServerIds).toEqual(['s1', 's2']);

    await waitFor(() => expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3']));
  });

  it('takes the servers of the session on a first visit, and asks for the same ones afterwards', async () => {
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: ['s3', 's1', 's2'] };
    answer(['s1', 's2', 's3']);
    const asked = new Set<string>();
    const { result } = renderHook(
      () => {
        const scope = useServer();
        asked.add(serverScopeKey(serverScopeFromIds(scope.selectedServerIds)));
        return scope;
      },
      { wrapper: wrapper() }
    );
    expect(result.current.selectedServerIds).toEqual(['s3', 's1', 's2']);
    expect(saved()).toBeNull();

    await waitFor(() => expect(result.current.servers).toHaveLength(3));
    expect(asked).toEqual(new Set(['s1,s2,s3']));
  });

  it('goes by the list when it differs from the servers of the session', async () => {
    auth.user = { userId: 'owner-1', role: 'owner', serverIds: ['s1', 's2'] };
    answer(['s2', 's3']);
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.servers).toHaveLength(2));

    expect(result.current.selectedServerIds).toEqual(['s2', 's3']);
  });

  it('keeps the servers of a previewed user out of the stored choice', async () => {
    auth.user = { role: 'member', serverIds: ['s1'], impersonatedBy: 'owner-1' };
    answer(['s1']);
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    expect(result.current.selectedServerIds).toEqual(['s1']);
    await waitFor(() => expect(result.current.servers).toHaveLength(1));

    expect(saved()).toBeNull();
  });

  it('leaves a subset alone when servers come and go', async () => {
    const { result, refetch } = await mount(['s1', 's2', 's3']);
    act(() => result.current.toggleServer('s2'));

    await refetch(['s1', 's2', 's3', 's4']);
    expect(result.current.selectedServerIds).toEqual(['s1', 's3']);

    await refetch(['s1', 's2']);
    expect(result.current.selectedServerIds).toEqual(['s1']);

    await refetch(['s1', 's2', 's3', 's4']);
    expect(result.current.selectedServerIds).toEqual(['s1', 's3']);
    expect(saved()).toMatchObject({ picked: ['s1', 's3'], leftOut: ['s2', 's4'] });
  });

  it('keeps a server out that came after the pick, even when the one left out is deleted', async () => {
    const { result, refetch } = await mount(['s1', 's2', 's3']);
    act(() => result.current.toggleServer('s2'));

    await refetch(['s1', 's2', 's3', 's4']);
    await refetch(['s1', 's3', 's4']);

    expect(result.current.selectedServerIds).toEqual(['s1', 's3']);
  });

  it('follows new servers again once the last one is ticked back on', async () => {
    save(['s1', 's3'], ['s2']);
    const { result, refetch } = await mount(['s1', 's2', 's3']);

    act(() => result.current.toggleServer('s2'));
    expect(saved()).toMatchObject({ leftOut: [] });

    await refetch(['s1', 's2', 's3', 's4']);
    expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3', 's4']);
  });

  it.each([
    ['the server left out is deleted', ['s1', 's3'], ['s1', 's3', 's4']],
    ['every server picked is deleted', ['s2'], ['s2', 's4']],
  ])('follows new servers once %s', async (_name, left, later) => {
    save(['s1', 's3'], ['s2']);
    const { result, refetch } = await mount(['s1', 's2', 's3']);

    await refetch(left);
    expect(result.current.selectedServerIds).toEqual(left);

    await refetch(later);
    expect(result.current.selectedServerIds).toEqual(later);
  });

  it('forgets a left out server the user can no longer open once everything is selected', async () => {
    const { result, refetch, rerender } = await mount(['s1', 's2', 's3']);
    const access = async (ids: string[]) => {
      auth.user = { userId: 'member-2', role: 'member', serverIds: ids };
      rerender();
      await refetch(ids);
    };
    await access(['s1', 's2', 's3']);
    act(() => result.current.toggleServer('s2'));

    await access(['s1', 's3', 's4']);
    act(() => result.current.selectAllServers());
    await access(['s1', 's3', 's4', 's5']);
    await access(['s1', 's2', 's3', 's4', 's5']);

    expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3', 's4', 's5']);
  });

  it('ignores a pick while there is no server list to pick from', async () => {
    vi.mocked(api.servers.list).mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isFetching).toBe(false));

    act(() => result.current.deselectAllExcept('s2'));

    expect(saved()).toBeNull();
  });

  it.each([
    ['covers every server', ['s1', 's2', 's3'], [], ['s1', 's2', 's3']],
    ['is missing one older than a selected one', ['s1', 's3'], ['s2'], ['s1', 's3']],
    ['is missing only newer ones', ['s1'], [], ['s1', 's2', 's3']],
    ['names only servers that are gone', ['s8', 's9'], [], ['s1', 's2', 's3']],
  ])('reads a list saved by an older version that %s', async (_name, ids, leftOut, selected) => {
    localStorage.setItem(OLD_KEY, JSON.stringify(ids));
    const { result } = await mount(['s1', 's2', 's3']);

    expect(result.current.selectedServerIds).toEqual(selected);
    expect(saved()).toMatchObject({ picked: ids, leftOut, lastIds: selected });
    expect(localStorage.getItem(OLD_KEY)).toBeNull();
  });

  it('reads an older list as all when the servers carry no dates', async () => {
    auth.user = { userId: 'member-2', role: 'member', serverIds: ['s1', 's2', 's3'] };
    localStorage.setItem(OLD_KEY, JSON.stringify(['s2', 's3']));
    vi.mocked(api.servers.list).mockResolvedValue(
      servers.map(({ createdAt: _createdAt, ...rest }) => rest) as never
    );
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3']));
  });

  it('keeps the saved choice when the server list cannot be fetched', async () => {
    save(['s2'], ['s1', 's3']);
    vi.mocked(api.servers.list).mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isFetching).toBe(false));

    expect(result.current.selectedServerIds).toEqual(['s2']);
    expect(saved()).toMatchObject({ picked: ['s2'], leftOut: ['s1', 's3'] });
  });

  it('ignores a list written by a tab still running an older version', async () => {
    save(['s1', 's3'], ['s2']);
    localStorage.setItem(OLD_KEY, JSON.stringify(['s1', 's2', 's3']));
    const { result } = await mount(['s1', 's2', 's3']);

    expect(result.current.selectedServerIds).toEqual(['s1', 's3']);
    expect(saved()).toMatchObject({ picked: ['s1', 's3'], leftOut: ['s2'] });
  });

  it('does not hand a list saved by an older version to a different account', async () => {
    localStorage.setItem(OLD_KEY, JSON.stringify(['s1', 's3']));
    localStorage.setItem(OLD_USER_KEY, 'owner-2');
    const { result } = await mount(['s1', 's2', 's3']);

    await waitFor(() => expect(result.current.selectedServerIds).toEqual(['s1', 's2', 's3']));
  });

  it('does not write over a subset picked in another tab when a server is added', async () => {
    const { refetch } = await mount(['s1', 's2', 's3']);
    save(['s1', 's3'], ['s2']);

    await refetch(['s1', 's2', 's3', 's4']);

    expect(saved()).toMatchObject({ picked: ['s1', 's3'], leftOut: ['s2', 's4'] });
  });

  it.each([
    [
      'all servers',
      KEY,
      { picked: [], leftOut: [], lastIds: ['s1', 's2', 's3'], userId: 'owner-1' },
    ],
    ['a list from an older version', OLD_KEY, ['s1', 's2']],
  ])('leaves the owner choice of %s as saved during a preview', async (_name, key, choice) => {
    localStorage.setItem(key, JSON.stringify(choice));
    auth.user = { role: 'member', serverIds: ['s1'], impersonatedBy: 'owner-1' };
    answer(['s1']);
    const { result } = renderHook(() => useServer(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.selectedServerIds).toEqual(['s1']));

    expect(Object.entries(localStorage)).toEqual([[key, JSON.stringify(choice)]]);
  });

  it('leaves queries that do not depend on the servers alone when one is toggled', async () => {
    const { result, client } = await mount(['s1', 's2', 's3']);
    client.setQueryData(['version'], { current: '3.4.1' });

    act(() => result.current.toggleServer('s2'));

    expect(result.current.selectedServerIds).toEqual(['s1', 's3']);
    expect(client.getQueryState(['version'])?.isInvalidated).toBe(false);
  });
});

// /auth/me and /servers answer separately, and tabs share one session cookie, so a preview or a
// sign-in from another tab can leave this one holding one person's profile and another's list.
describe('ServerProvider when the profile and the server list belong to different people', () => {
  const ALL = ['s1', 's2', 's3', 's4'];
  const owner = { userId: 'owner-1', role: 'owner', serverIds: ALL };
  const member = { userId: 'member-2', role: 'member', serverIds: ['s1', 's2', 's3'] };
  const preview = { ...member, serverIds: ['s1'], impersonatedBy: 'owner-1' };

  const answerOwner = () => vi.mocked(api.servers.list).mockResolvedValue(ALL.map(server) as never);
  const answerMember = (ids: string[]) =>
    vi
      .mocked(api.servers.list)
      .mockResolvedValue(ids.map((id) => ({ id, name: id, type: 'plex' })) as never);

  async function openTab() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderHook(() => useServer(), { wrapper: wrapper(client) });
    await waitFor(() => expect(view.result.current.servers).not.toHaveLength(0));
    return {
      ...view,
      selected: () => view.result.current.selectedServerIds,
      meAnswers: (user: typeof auth.user) => {
        auth.user = user;
        view.rerender();
      },
      serversAnswer: () =>
        act(async () => {
          await client.invalidateQueries({ queryKey: ['servers'] });
          // React Query tells its observers on the next timer tick
          await new Promise((resolve) => setTimeout(resolve, 0));
        }),
    };
  }

  /** What a reload of the page would select. */
  async function afterReload() {
    const tab = await openTab();
    const ids = tab.selected();
    tab.unmount();
    return ids;
  }

  beforeEach(() => {
    localStorage.clear();
    auth.loading = false;
    auth.unreachable = false;
    auth.user = owner;
    answerOwner();
  });

  it.each([
    ['/servers answers first as the preview starts', 'servers'],
    ['/me answers first as the preview ends', 'me'],
  ])('comes back to the owner pick when %s', async (_name, first) => {
    const tab = await openTab();
    act(() => tab.result.current.toggleServer('s3'));
    act(() => tab.result.current.toggleServer('s4'));

    answerMember(['s1']);
    if (first === 'servers') {
      await tab.serversAnswer();
      tab.meAnswers(preview);
      answerOwner();
      await tab.serversAnswer();
      tab.meAnswers(owner);
    } else {
      tab.meAnswers(preview);
      await tab.serversAnswer();
      act(() => tab.result.current.selectAllServers());
      tab.meAnswers(owner);
      answerOwner();
      await tab.serversAnswer();
    }

    expect(tab.selected()).toEqual(['s1', 's2']);
    expect(await afterReload()).toEqual(['s1', 's2']);

    act(() => tab.result.current.toggleServer('s3'));
    expect(await afterReload()).toEqual(['s1', 's2', 's3']);
  });

  it.each([
    ['/servers', 'servers'],
    ['/me', 'me'],
  ])(
    'takes over the pick of an account that signed in elsewhere, %s first',
    async (_name, first) => {
      auth.user = member;
      answerMember(member.serverIds);
      const elsewhere = await openTab();
      act(() => elsewhere.result.current.toggleServer('s2'));
      const theirPick = localStorage.getItem(KEY) ?? '';
      elsewhere.unmount();

      localStorage.clear();
      auth.user = owner;
      answerOwner();
      const tab = await openTab();
      act(() => tab.result.current.toggleServer('s1'));
      localStorage.setItem(KEY, theirPick);

      answerMember(member.serverIds);
      if (first === 'servers') await tab.serversAnswer();
      tab.meAnswers(member);
      if (first === 'me') await tab.serversAnswer();

      expect(tab.selected()).toEqual(['s1', 's3']);
      act(() => tab.result.current.toggleServer('s1'));
      expect(await afterReload()).toEqual(['s3']);
    }
  );

  it.each([
    ['a subset', ['s4'], ['s2', 's3']],
    ['every server', [], ['s2', 's3', 's4']],
  ])('keeps the rest of %s when a click lands on the shorter list', async (_name, off, left) => {
    const tab = await openTab();
    for (const id of off) act(() => tab.result.current.toggleServer(id));

    answerMember(['s1', 's2']);
    await tab.serversAnswer();
    act(() => tab.result.current.toggleServer('s1'));
    answerOwner();
    await tab.serversAnswer();

    expect(tab.selected()).toEqual(expect.arrayContaining(left));
    expect(tab.selected()).toHaveLength(left.length);
  });

  it('does not put its own account on a choice someone else saved', async () => {
    auth.user = member;
    answerMember(['s1', 's2']);
    const elsewhere = await openTab();
    const theirChoice = localStorage.getItem(KEY) ?? '';
    elsewhere.unmount();

    localStorage.clear();
    auth.user = owner;
    answerOwner();
    const tab = await openTab();
    localStorage.setItem(KEY, theirChoice);

    answerMember(member.serverIds);
    await tab.serversAnswer();
    expect(localStorage.getItem(KEY)).toBe(theirChoice);
  });

  it.each([
    ['fewer servers', ['s1']],
    ['the same servers without their dates', ALL],
  ])('waits to read a list from an older version while it holds %s', async (_name, ids) => {
    localStorage.setItem(OLD_KEY, JSON.stringify(['s1', 's3']));
    answerMember(ids);
    const tab = await openTab();
    expect(localStorage.getItem(OLD_KEY)).toBe(JSON.stringify(['s1', 's3']));

    answerOwner();
    await tab.serversAnswer();
    expect(tab.selected()).toEqual(['s1', 's3']);
    expect(await afterReload()).toEqual(['s1', 's3']);
  });
});
