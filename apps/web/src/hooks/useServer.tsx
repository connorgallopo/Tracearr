import {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Server } from '@tracearr/shared';
import { api } from '@/lib/api';
import {
  clearServerChoice,
  EVERY_SERVER,
  isListOf,
  pickServers,
  readServerChoice,
  saveServerChoice,
  serversOfChoice,
  updateServerChoice,
} from '@/lib/serverChoice';
import { useAuth } from './useAuth';

interface ServerContextValue {
  servers: Server[];
  selectedServerIds: string[];
  selectedServers: Server[];
  isMultiServer: boolean;
  isAllServersSelected: boolean;
  isLoading: boolean;
  isFetching: boolean;
  toggleServer: (serverId: string) => void;
  selectAllServers: () => void;
  deselectAllExcept: (serverId: string) => void;
  refetch: () => Promise<unknown>;

  /**
   * @deprecated Use `selectedServerIds` and the multi-server query pattern.
   * Returns null when more than one server is selected. Excluded pages
   * (/stats/users, /settings/*) still consume this; everything else
   * should migrate to `selectedServerIds`.
   */
  selectedServerId: string | null;
  /**
   * @deprecated Use `selectedServers`. Returns null when multi-server is active.
   */
  selectedServer: Server | null;
  /**
   * @deprecated Use `toggleServer`/`selectAllServers`/`deselectAllExcept`.
   */
  selectServer: (serverId: string) => void;
}

const ServerContext = createContext<ServerContextValue | null>(null);

export function ServerProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, isSignedOut, user } = useAuth();

  // The stored selection is the owner's own; a preview of someone else must not rewrite it
  const persistSelection = !user?.impersonatedBy;

  const [choice, setChoice] = useState(readServerChoice);

  // Fetch available servers (only when authenticated). Same key as `useServers`,
  // so adding or removing a server refreshes the scope everywhere at once.
  const {
    data: servers,
    isLoading,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: ['servers', 'list'],
    queryFn: () => api.servers.list(),
    enabled: isAuthenticated,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });

  // Filter servers by user's accessible serverIds (non-owners only see assigned servers)
  const accessibleServers = useMemo(() => {
    if (!user || !servers) return [];
    if (user.role === 'owner') return servers;
    return servers.filter((s) => user.serverIds.includes(s.id));
  }, [servers, user]);

  // The stored choice belongs to whoever picked it; another account signing in starts clean. The
  // same goes for this tab's copy, which a preview may have changed.
  const userId = persistSelection ? user?.userId : undefined;
  useEffect(() => {
    if (!userId) return;
    const stored = readServerChoice();
    const isTheirs = !stored.userId || stored.userId === userId;
    if (!isTheirs) clearServerChoice();
    setChoice(isTheirs ? stored : EVERY_SERVER);
  }, [userId]);

  // The stored choice is brought up to date on its own: another tab may have picked something else
  // since, or another account may have signed in there.
  const listIsTheirs = !!user && !!servers && isListOf(user, servers);
  useEffect(() => {
    if (!userId) return;
    setChoice((prev) => updateServerChoice(prev, accessibleServers, listIsTheirs));
    const stored = readServerChoice();
    if (stored.userId && stored.userId !== userId) return;
    const updated = updateServerChoice(stored, accessibleServers, listIsTheirs);
    if (updated !== stored) saveServerChoice({ ...updated, userId });
  }, [accessibleServers, listIsTheirs, userId]);

  // Stopping a preview empties the auth cache a moment before the page navigates away
  const wasPreviewing = useRef(false);
  useEffect(() => {
    if (user) wasPreviewing.current = !!user.impersonatedBy;
  }, [user]);

  // Clear selection on logout, once /me has answered that there is no session. It reads
  // as signed out while it loads and when the server cannot be reached; neither counts.
  useEffect(() => {
    if (isSignedOut && !wasPreviewing.current) {
      setChoice(EVERY_SERVER);
      clearServerChoice();
    }
  }, [isSignedOut]);

  const selectedServerIds = useMemo(() => {
    if (user && servers) return serversOfChoice(choice, accessibleServers);
    // Without a stored choice the session still names every server the user can open, so a page
    // does not ask for everything first and for the same servers by id once the list is there.
    return choice.lastIds.length > 0 ? choice.lastIds : (user?.serverIds ?? []);
  }, [user, servers, choice, accessibleServers]);

  const selectServers = useCallback(
    (serverIds: string[]) => {
      if (!user || accessibleServers.length === 0) return;
      const next = {
        ...pickServers(choice, serverIds, accessibleServers, user.serverIds),
        userId,
      };
      setChoice(next);
      if (persistSelection) saveServerChoice(next);
    },
    [accessibleServers, choice, persistSelection, user, userId]
  );

  const toggleServer = useCallback(
    (serverId: string) => {
      const next = selectedServerIds.includes(serverId)
        ? selectedServerIds.filter((id) => id !== serverId)
        : [...selectedServerIds, serverId];
      // Prevent empty selection
      if (next.length > 0) selectServers(next);
    },
    [selectedServerIds, selectServers]
  );

  const selectAllServers = useCallback(
    () => selectServers(accessibleServers.map((s) => s.id)),
    [accessibleServers, selectServers]
  );

  const deselectAllExcept = useCallback(
    (serverId: string) => selectServers([serverId]),
    [selectServers]
  );

  // Backward compat: selectServer sets single selection
  const selectServer = useCallback(
    (serverId: string) => {
      deselectAllExcept(serverId);
    },
    [deselectAllExcept]
  );

  // Computed values
  const isMultiServer = selectedServerIds.length > 1;
  const isAllServersSelected = selectedServerIds.length === accessibleServers.length;
  const selectedServers = useMemo(
    () => accessibleServers.filter((s) => selectedServerIds.includes(s.id)),
    [accessibleServers, selectedServerIds]
  );

  // Backward compat
  const selectedServerId = selectedServerIds.length === 1 ? (selectedServerIds[0] ?? null) : null;
  const selectedServer = useMemo(() => {
    if (!selectedServerId) return null;
    return accessibleServers.find((s) => s.id === selectedServerId) ?? null;
  }, [accessibleServers, selectedServerId]);

  const value = useMemo<ServerContextValue>(
    () => ({
      servers: accessibleServers,
      selectedServerIds,
      selectedServers,
      isMultiServer,
      isAllServersSelected,
      isLoading,
      isFetching,
      toggleServer,
      selectAllServers,
      deselectAllExcept,
      refetch,
      // Backward compat
      selectedServerId,
      selectedServer,
      selectServer,
    }),
    [
      accessibleServers,
      selectedServerIds,
      selectedServers,
      isMultiServer,
      isAllServersSelected,
      isLoading,
      isFetching,
      toggleServer,
      selectAllServers,
      deselectAllExcept,
      refetch,
      selectedServerId,
      selectedServer,
      selectServer,
    ]
  );

  return <ServerContext.Provider value={value}>{children}</ServerContext.Provider>;
}

export function useServer(): ServerContextValue {
  const context = useContext(ServerContext);
  if (!context) {
    throw new Error('useServer must be used within a ServerProvider');
  }
  return context;
}
