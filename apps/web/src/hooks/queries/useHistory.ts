import {
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
  type Query,
  type QueryClient,
} from '@tanstack/react-query';
import { serverScopeFromIds, serverScopeKey } from '@tracearr/shared';
import type {
  HistoryQueryInput,
  HistoryAggregatesQueryInput,
  HistorySessionResponse,
  PlaybackDecision,
  SessionWithDetails,
} from '@tracearr/shared';
import { api } from '@/lib/api';

export interface HistoryFilters {
  serverUserIds?: string[];
  profileIds?: string[];
  serverIds?: string[];
  state?: 'playing' | 'paused' | 'stopped';
  mediaTypes?: ('movie' | 'episode' | 'track' | 'live' | 'trailer')[];
  startDate?: Date;
  endDate?: Date;
  search?: string;
  platforms?: string[];
  product?: string;
  device?: string;
  playerName?: string;
  /** `PlaybackDevice.deviceKey` */
  deviceKeys?: string[];
  videoCodecs?: string[];
  ipAddress?: string;
  geoCountries?: string[];
  geoCity?: string;
  geoRegion?: string;
  geoCityMissing?: boolean;
  geoRegionMissing?: boolean;
  network?: 'local' | 'remote';
  transcodeDecisions?: PlaybackDecision[];
  watched?: boolean;
  subtitleBurnIn?: boolean;
  excludeShortSessions?: boolean;
  orderBy?: 'startedAt' | 'durationMs' | 'mediaTitle';
  orderDir?: 'asc' | 'desc';
}

type HistoryCursor = string | undefined;
type HistoryPages = InfiniteData<HistorySessionResponse, HistoryCursor>;
type FetchHistoryPage = (cursor: HistoryCursor) => Promise<HistorySessionResponse>;

export function useHistorySessions(filters: HistoryFilters = {}, pageSize = 50) {
  const serverIdsKey = serverScopeKey(serverScopeFromIds(filters.serverIds));
  const fetchPage: FetchHistoryPage = (cursor) => {
    const params: Partial<HistoryQueryInput> & { cursor?: string; serverIds?: string[] } = {
      ...filters,
      pageSize,
      cursor,
    };
    return api.sessions.history(params);
  };
  const isNewestFirst =
    (filters.orderBy ?? 'startedAt') === 'startedAt' && (filters.orderDir ?? 'desc') === 'desc';
  return useInfiniteQuery({
    queryKey: ['sessions', 'history', { ...filters, serverIds: serverIdsKey }, pageSize],
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    // Only this order puts new plays on the first page, which mergeFinishedPlays relies on
    meta: isNewestFirst ? { fetchPage } : undefined,
    initialPageParam: undefined as HistoryCursor,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    staleTime: 1000 * 60 * 2,
    refetchOnWindowFocus: false,
    placeholderData: (prev) => prev,
  });
}

/** When the play was last started, which newest-first history sorts by */
const lastStart = (play: SessionWithDetails) =>
  new Date(play.lastStartedAt ?? play.startedAt).getTime();

/**
 * Puts plays read again from the start of a page in place of what is loaded from there on, with
 * the cursor that follows them. They are every play down to the last of them, so a loaded one in
 * that span that they lack no longer belongs; the plays below it stay.
 */
function replaceFrom(
  { pages, pageParams }: HistoryPages,
  index: number,
  fresh: SessionWithDetails[],
  cursor: HistoryCursor
): HistoryPages {
  const freshIds = new Set(fresh.map((play) => play.id));
  const last = fresh[fresh.length - 1];
  const isBelow = (play: SessionWithDetails) =>
    cursor !== undefined && last !== undefined && lastStart(play) <= lastStart(last);

  const merged = pages.map((page, i) => {
    const kept = page.data.filter((play) => !freshIds.has(play.id) && (i < index || isBelow(play)));
    return { ...page, data: i === index ? [...fresh, ...kept] : kept };
  });
  const readPage = merged[index];
  const below = merged.slice(index).reduce((sum, page) => sum + page.data.length, -fresh.length);
  if (!readPage || below > 0) return { pages: merged, pageParams };
  return {
    pages: [
      ...merged.slice(0, index),
      { ...readPage, nextCursor: cursor, hasMore: cursor !== undefined },
    ],
    pageParams: pageParams.slice(0, index + 1),
  };
}

/**
 * The loaded pages with the first one read again, and further down every play that still shows as
 * running, since one of those may be the play that finished. Null when so much was played since
 * that the first page no longer meets the rest.
 */
async function rereadLivePlays(
  loaded: HistoryPages,
  fetchPage: FetchHistoryPage
): Promise<HistoryPages | null> {
  const first = await fetchPage(undefined);
  const firstIds = new Set(first.data.map((play) => play.id));
  if (first.nextCursor && !loaded.pages[0]?.data.some((play) => firstIds.has(play.id))) return null;

  let result = replaceFrom(loaded, 0, first.data, first.nextCursor);

  const running = loaded.pages.flatMap((page) =>
    page.data.filter((play) => play.state !== 'stopped')
  );
  for (const play of running) {
    const index = result.pages.findIndex((page) => page.data.includes(play));
    // Already read again, or gone
    if (index === -1) continue;
    const fresh = index === 0 ? [...first.data] : [];
    let cursor = index === 0 ? first.nextCursor : result.pageParams[index];
    const isReached = () => {
      const last = fresh[fresh.length - 1];
      return last && (last.id === play.id || lastStart(last) < lastStart(play));
    };
    do {
      const page: HistorySessionResponse = await fetchPage(cursor);
      fresh.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor && !isReached());
    result = replaceFrom(result, index, fresh, cursor);
  }
  return result;
}

/** False when the list has to be loaded in full instead. */
async function mergeFinishedPlays(
  queryClient: QueryClient,
  query: Query,
  fetchPage: FetchHistoryPage
): Promise<boolean> {
  const { data, dataUpdatedAt } = query.state;
  if (query.state.fetchStatus !== 'idle' || query.state.isInvalidated) return false;
  const merged = await rereadLivePlays(data as HistoryPages, fetchPage);
  // The next page may have been loaded in the meantime, or the list closed
  const isUnchanged = query.state.data === data && query.state.fetchStatus === 'idle';
  if (!merged || !isUnchanged) return false;
  queryClient.setQueryData(query.queryKey, merged, { updatedAt: dataUpdatedAt });
  return true;
}

/**
 * Brings every loaded history up to date after a play finished. A newest-first list that was
 * scrolled through reads only the pages that can have changed; anything else loads again.
 */
export function refreshHistoryAfterStop(queryClient: QueryClient): void {
  const mergeable = new Map<Query, FetchHistoryPage>();
  for (const query of queryClient.getQueryCache().findAll({
    queryKey: ['sessions', 'history'],
    type: 'active',
  })) {
    const fetchPage = query.meta?.fetchPage as FetchHistoryPage | undefined;
    const pages = (query.state.data as Partial<HistoryPages> | undefined)?.pages;
    if (fetchPage && pages && pages.length > 1) mergeable.set(query, fetchPage);
  }

  void queryClient.invalidateQueries({
    queryKey: ['sessions', 'history'],
    predicate: (query) => !mergeable.has(query),
  });
  for (const [query, fetchPage] of mergeable) {
    void mergeFinishedPlays(queryClient, query, fetchPage)
      .catch(() => false)
      .then((merged) => {
        if (!merged) void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
      });
  }
}

export type AggregateFilters = Partial<HistoryAggregatesQueryInput> & {
  serverIds?: string[];
  self?: boolean;
};

export function useHistoryAggregates(filters: AggregateFilters = {}) {
  const serverIdsKey = serverScopeKey(serverScopeFromIds(filters.serverIds));
  return useQuery({
    queryKey: ['sessions', 'history', 'aggregates', { ...filters, serverIds: serverIdsKey }],
    queryFn: () => api.sessions.historyAggregates(filters),
    staleTime: 1000 * 60,
    placeholderData: (prev) => prev,
  });
}

export function useFilterOptions(params?: {
  serverIds?: string[];
  startDate?: Date;
  endDate?: Date;
}) {
  const serverIdsKey = serverScopeKey(serverScopeFromIds(params?.serverIds));
  return useQuery({
    queryKey: [
      'sessions',
      'filter-options',
      serverIdsKey,
      params?.startDate?.toISOString(),
      params?.endDate?.toISOString(),
    ],
    queryFn: () => api.sessions.filterOptions(params),
    staleTime: 1000 * 60 * 5,
  });
}

/**
 * Query for filter options for the automation builder.
 * Returns all countries (with hasSessions indicator) and servers.
 */
export function useAutomationFilterOptions() {
  return useQuery({
    queryKey: ['sessions', 'filter-options', 'automations'],
    queryFn: () => api.sessions.automationFilterOptions(),
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}
