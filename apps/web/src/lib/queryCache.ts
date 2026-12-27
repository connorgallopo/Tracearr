import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { Server } from '@tracearr/shared';

/** Everything cached for the person who was signed in, so the next one never sees it. The auth query stays: it decides who is signed in. */
export function dropUserData(queryClient: QueryClient) {
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
}

/**
 * Refetches the library and media queries that cover any of these servers. Their keys carry the
 * selection as one id or a comma list. A key that names no known server may span all of them, so
 * it counts as covered.
 */
export function refreshLibraryOfServers(queryClient: QueryClient, serverIds: ReadonlySet<string>) {
  const known = new Set(
    queryClient.getQueryData<Server[]>(['servers', 'list'])?.map((server) => server.id)
  );
  const covers = (queryKey: QueryKey) => {
    const parts = queryKey.flatMap((part) => (typeof part === 'string' ? part.split(',') : []));
    return parts.some((id) => serverIds.has(id)) || !parts.some((id) => known.has(id));
  };
  void queryClient.invalidateQueries({
    predicate: ({ queryKey }) =>
      (queryKey[0] === 'library' || queryKey[0] === 'media') && covers(queryKey),
  });
}
