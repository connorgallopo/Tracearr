import { sql, type SQL } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { CACHE_TTL, REDIS_KEYS, type WatchedState } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { withComputeSingleFlight } from '../../routes/library/utils.js';
import { encodeCursor } from '../../utils/cursor.js';
import { buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { uuidArraySql } from '../../utils/sqlArrays.js';
import { libraryFragment, serverCacheSegment, type Scope } from '../../lib/scope.js';

export interface WatchedProbeArgs {
  /** Canonical movie media ids, page-batched (caller keeps <=100). */
  movieIds: string[];
  /** Canonical show media ids. */
  showIds: string[];
  /** Resolved server scope; undefined means owner/all. */
  serverIds: string[] | undefined;
  /** Identity user id to scope by; null means aggregate across all users. */
  lensUserId: string | null;
  /** showId -> known episode count, supplied by the caller. */
  episodeCounts: Map<string, number>;
  /**
   * Season numbers to restrict shows to; undefined or empty means every season.
   * episodeCounts must be built with the same restriction.
   */
  seasons?: number[];
  /** Whose libraries count as available episodes; episodeCounts must be built with the same. */
  scope?: Scope;
}

function seasonFragment(seasons: number[] | undefined): SQL {
  if (!seasons || seasons.length === 0) return sql``;
  return sql`AND li.parent_index = ANY(${sql.param(seasons)}::int[])`;
}

interface MovieWatchedRow {
  canonical_id: string;
  watched: boolean;
  has_plays: boolean;
}

interface ShowWatchedRow {
  canonical_id: string;
  eps_watched: number;
  has_plays: boolean;
}

/**
 * Single-hop alias map: for each canonical id, includes itself plus any media
 * row whose merged_into_id points to it (merged_into_id is already path-compressed
 * to a single hop, so no recursion is needed here).
 *
 * Builds the id list via ARRAY[...] rather than interpolating `ids` directly as
 * `${ids}::uuid[]`: drizzle's sql template expands a plain JS array into a
 * comma-separated param list (a row constructor), which `::uuid[]` cannot cast.
 */
export function buildAliasMapCte(ids: string[]): SQL {
  const idList = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `
  );
  return sql`WITH alias_map AS (
    SELECT id AS canonical_id, id AS any_id FROM unnest(ARRAY[${idList}]::uuid[]) AS t(id)
    UNION ALL
    SELECT m.merged_into_id, m.id FROM media m WHERE m.merged_into_id = ANY(ARRAY[${idList}]::uuid[])
  )`;
}

/** Movie matrix: watched wins, otherwise any recorded plays make it partial. */
export function movieWatchedState(watched: boolean, hasPlays: boolean): WatchedState {
  if (watched) return 'watched';
  return hasPlays ? 'partial' : 'unwatched';
}

/**
 * Show matrix: an unknown or zero episode count can never resolve to
 * watched/partial, since there's nothing to compare epsWatched against.
 */
export function showWatchedState(
  epsWatched: number,
  episodeCount: number | undefined,
  hasPlays: boolean
): WatchedState {
  if (!episodeCount) return 'unwatched';
  if (epsWatched >= episodeCount) return 'watched';
  return epsWatched > 0 || hasPlays ? 'partial' : 'unwatched';
}

export function mapMovieWatchedRows(
  movieIds: string[],
  rows: MovieWatchedRow[]
): Map<string, WatchedState> {
  const byId = new Map(rows.map((row) => [row.canonical_id, row]));
  const result = new Map<string, WatchedState>();
  for (const id of movieIds) {
    const row = byId.get(id);
    result.set(id, movieWatchedState(row?.watched ?? false, row?.has_plays ?? false));
  }
  return result;
}

export function mapShowWatchedRows(
  showIds: string[],
  rows: ShowWatchedRow[],
  episodeCounts: Map<string, number>
): Map<string, WatchedState> {
  const byId = new Map(rows.map((row) => [row.canonical_id, row]));
  const result = new Map<string, WatchedState>();
  for (const id of showIds) {
    const row = byId.get(id);
    result.set(
      id,
      showWatchedState(row?.eps_watched ?? 0, episodeCounts.get(id), row?.has_plays ?? false)
    );
  }
  return result;
}

/**
 * One person's plays, for the probes' p2. It sits inside the LATERAL so their accounts bound
 * the index scan; filtering after it reads everyone's plays of the title first.
 */
function lensFragment(lensUserId: string | null): SQL {
  return lensUserId === null
    ? sql``
    : sql`AND p2.server_user_id = ANY(ARRAY(SELECT id FROM server_users WHERE user_id = ${lensUserId}::uuid))`;
}

async function fetchMovieWatchedRows(
  movieIds: string[],
  serverIds: string[] | undefined,
  lensUserId: string | null
): Promise<MovieWatchedRow[]> {
  const aliasCte = buildAliasMapCte(movieIds);
  // Bare interpolation: buildMultiServerFragment already returns '' (owner/all)
  // or a leading 'AND ...' fragment; wrapping it in parens breaks the query.
  const serverFragment = buildMultiServerFragment(serverIds, 'p.server_id');
  // A direct JOIN from alias_map to the cagg (a materialized_only=false view)
  // makes the planner seq-scan the whole cagg instead of probing
  // idx_user_media_plays_media_user_chain per alias row. CROSS JOIN LATERAL with
  // OFFSET 0 blocks the planner from flattening the subquery back into that
  // same join, which is what actually forces the index scan (bare JOIN and
  // LATERAL without OFFSET 0 both flatten to the same seq-scanning plan).
  const result = await db.execute(sql`
    ${aliasCte}
    SELECT a.canonical_id,
           BOOL_OR(p.any_watched) AS watched,
           BOOL_OR(p.counted) AS has_plays
    FROM alias_map a
    CROSS JOIN LATERAL (
      SELECT p2.any_watched, p2.counted, p2.server_user_id, p2.server_id
      FROM user_media_plays_daily p2
      WHERE p2.media_id = a.any_id ${lensFragment(lensUserId)}
      OFFSET 0
    ) p
    JOIN server_users su ON su.id = p.server_user_id
    WHERE true ${serverFragment}
    GROUP BY a.canonical_id
  `);
  return result.rows as unknown as MovieWatchedRow[];
}

async function fetchShowWatchedRows(
  showIds: string[],
  serverIds: string[] | undefined,
  lensUserId: string | null,
  seasons: number[] | undefined,
  scope: Scope
): Promise<ShowWatchedRow[]> {
  const aliasCte = buildAliasMapCte(showIds);
  const serverFragment = buildMultiServerFragment(serverIds, 'p.server_id');
  const inLibrary = sql`EXISTS (
    SELECT 1 FROM library_items li
    WHERE li.media_id = e.episode_id AND li.removed_at IS NULL
      ${libraryFragment(serverIds, scope, 'li')} ${seasonFragment(seasons)}
  )`;
  // Unfiltered, BOOL_OR(counted) spans the whole show and a watched season 1 reads as
  // a partial season 2.
  const playsFilter = !seasons || seasons.length === 0 ? sql`` : sql`FILTER (WHERE ${inLibrary})`;
  // Same LATERAL/OFFSET 0 shape as the movie probe, keyed on show_media_id. Plays fold to
  // one row per episode before the library lookup. An episode merged into another keeps its
  // own id on the plays from before, so those count for the one that stayed, once; joining
  // media for that lookup walks the whole table, so it stays a per-episode subquery.
  const result = await db.execute(sql`
    ${aliasCte},
    episode_plays AS (
      SELECT a.canonical_id, p.media_id,
             BOOL_OR(p.any_watched) AS watched, BOOL_OR(p.counted) AS counted
      FROM alias_map a
      CROSS JOIN LATERAL (
        SELECT p2.media_id, p2.any_watched, p2.counted, p2.server_user_id, p2.server_id
        FROM user_media_plays_daily p2
        WHERE p2.show_media_id = a.any_id ${lensFragment(lensUserId)}
        OFFSET 0
      ) p
      JOIN server_users su ON su.id = p.server_user_id
      WHERE true ${serverFragment}
      GROUP BY a.canonical_id, p.media_id
    )
    SELECT e.canonical_id,
           COUNT(DISTINCT e.episode_id) FILTER (WHERE e.watched AND ${inLibrary})::int AS eps_watched,
           COALESCE(BOOL_OR(e.counted) ${playsFilter}, false) AS has_plays
    FROM (
      SELECT ep.canonical_id, ep.watched, ep.counted,
             COALESCE(
               (SELECT m.merged_into_id FROM media m WHERE m.id = ep.media_id), ep.media_id
             ) AS episode_id
      FROM episode_plays ep
      OFFSET 0
    ) e
    GROUP BY e.canonical_id
  `);
  return result.rows as unknown as ShowWatchedRow[];
}

/** showId -> count of episodes currently in the library, the denominator every show watched probe uses. */
export async function fetchEpisodeCounts(
  showIds: string[],
  serverIds: string[] | undefined,
  seasons?: number[],
  scope: Scope = 'all'
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (showIds.length === 0) return result;
  const serverFragmentLi = libraryFragment(serverIds, scope, 'li');
  const seasonFilter = seasonFragment(seasons);
  const rows = await db.execute(sql`
    SELECT m.show_media_id AS show_id, COUNT(*) FILTER (WHERE m.media_type = 'episode')::int AS episode_count
    FROM media m
    WHERE m.show_media_id = ANY(${uuidArraySql(showIds)})
      AND m.media_type = 'episode'
      AND EXISTS (SELECT 1 FROM library_items li WHERE li.media_id = m.id AND li.removed_at IS NULL ${serverFragmentLi} ${seasonFilter})
    GROUP BY m.show_media_id
  `);
  for (const row of rows.rows as unknown as { show_id: string; episode_count: number }[]) {
    result.set(row.show_id, row.episode_count);
  }
  return result;
}

/**
 * Resolves per-media watched state for a page of movies and shows, alias-aware
 * (merged duplicates share state) and scoped to a server set and/or a single
 * identity's lens. lensUserId === null aggregates across every identity.
 */
export async function resolveWatchedStates(
  args: WatchedProbeArgs
): Promise<Map<string, WatchedState>> {
  const { movieIds, showIds, serverIds, lensUserId, episodeCounts, seasons, scope = 'all' } = args;
  const result = new Map<string, WatchedState>();

  if (movieIds.length > 0) {
    const rows = await fetchMovieWatchedRows(movieIds, serverIds, lensUserId);
    for (const [id, state] of mapMovieWatchedRows(movieIds, rows)) {
      result.set(id, state);
    }
  }

  if (showIds.length > 0) {
    const rows = await fetchShowWatchedRows(showIds, serverIds, lensUserId, seasons, scope);
    for (const [id, state] of mapShowWatchedRows(showIds, rows, episodeCounts)) {
      result.set(id, state);
    }
  }

  return result;
}
// ============================================================================
// Watched-media listing
//
// The inverse of resolveWatchedStates: rather than probing a known id list,
// this walks user_media_plays_daily in the listing direction and returns only
// media with recorded engagement, so absence from a page means unwatched and
// no per-id probe round is needed. The state matrices below are the SQL form
// of mapMovieWatchedRows and mapShowWatchedRows and must keep agreeing with
// them, or a badge built on this endpoint contradicts the library UI.
//
// Paging is an index into a cached ordered candidate list, not a keyset over
// the live aggregate. last_day is a MAX and watched_any a BOOL_OR, so any
// predicate over them is semantically a HAVING and cannot run before the
// group: a keyset walk re-aggregated the entire cagg once per page, making a
// full pull cost pages x dataset. The candidate compute now runs once per TTL
// per filter set, single-flighted, and a page is a bounded media lookup.
// Same pattern as catalog.ts's getWatchedCandidates, for the same reason.
//
// userId scopes the whole aggregate, exactly as /history does, so every field
// on a row describes that one identity. It is a filter, not an annotation: a
// title the identity never played is absent rather than present-and-unwatched.
// ============================================================================

export type WatchedMediaKind = 'movie' | 'show' | 'episode';

/** Long enough for a cold full-catalog aggregate, short enough that a few
 * concurrent computes cannot pin the pool (which floors at 5 connections).
 * Must also leave the holder's whole turn - pool acquisition (up to 5s) plus
 * this query plus serialising the list - inside withComputeSingleFlight's 15s
 * poll deadline, or waiters give up and run the duplicate compute the lock
 * exists to prevent. */
const WATCHED_LIST_TIMEOUT_MS = 10_000;

/** A candidate tuple serialises to roughly 90 bytes, so this is on the order of
 * ten thousand titles per filter set. Past it the list is not worth the share
 * of a 384MB budget it would take. */
const MAX_CACHED_CANDIDATES_BYTES = 1_000_000;

export interface ListWatchedMediaArgs {
  kind: WatchedMediaKind;
  /** Scope every aggregate to this identity; null aggregates across everyone. */
  userId: string | null;
  serverIds: string[] | undefined;
  minState: Exclude<WatchedState, 'unwatched'>;
  pageSize: number;
  cursorValue: { startedAt: Date; id: string } | null;
}

export interface WatchedMediaRecord {
  media_id: string;
  media_type: string;
  title: string;
  year: number | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  show_media_id: string | null;
  show_title: string | null;
  show_imdb_id: string | null;
  show_tmdb_id: number | null;
  show_tvdb_id: number | null;
  season_number: number | null;
  episode_number: number | null;
  watched_state: WatchedState;
  plays: number;
  last_watched_day: string;
  episodes_watched: number | null;
  episode_count: number | null;
}

/**
 * One candidate, stored as a tuple rather than an object: the whole ordered
 * list goes into Redis, which runs maxmemory-policy noeviction for BullMQ, so
 * per-entry overhead is worth minimising.
 * [canonical_id, last_day ISO, watched, has_plays, plays, eps_watched, episode_count]
 */
type CandidateTuple = [string, string, boolean, boolean, number, number | null, number | null];

interface CandidateRow {
  canonical_id: string;
  last_day: string;
  watched_any: boolean | null;
  has_plays_any: boolean;
  plays: string | number;
  eps_watched_any: number | null;
  episode_count: number | null;
}

interface HydrationRow {
  id: string;
  media_type: string;
  title: string;
  year: number | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  show_media_id: string | null;
  show_title: string | null;
  show_imdb_id: string | null;
  show_tmdb_id: number | null;
  show_tvdb_id: number | null;
  season_number: number | null;
  episode_number: number | null;
}

/** Scoping an identity in the CTE's WHERE re-grains every aggregate below it,
 * which is what makes one min_state cover both grains: a user's state can
 * never exceed the all-users state, so a second per-user knob would be inert. */
function userFragment(userId: string | null): SQL {
  return userId === null ? sql`` : sql` AND su.user_id = ${userId}`;
}

/** Whole ordered candidate set for a filter tuple - no cursor, no LIMIT. */
export function buildMovieCandidateQuery(args: ListWatchedMediaArgs): SQL {
  const { kind, userId, serverIds, minState } = args;
  const serverFragment = buildMultiServerFragment(serverIds, 'p.server_id');
  const stateFilter =
    minState === 'watched' ? sql`c.watched_any` : sql`(c.watched_any OR c.has_plays_any)`;

  return sql`
    WITH counted AS (
      SELECT COALESCE(am.merged_into_id, p.media_id) AS canonical_id,
             BOOL_OR(p.any_watched) AS watched_any,
             BOOL_OR(p.counted) AS has_plays_any,
             COUNT(DISTINCT p.chain_id) FILTER (WHERE p.counted)::bigint AS plays,
             MAX(p.day) AS last_day
      FROM user_media_plays_daily p
      JOIN media am ON am.id = p.media_id
      JOIN server_users su ON su.id = p.server_user_id
      -- Guards on the media row, not the cagg's own media_type, even though
      -- doing the latter would prune before this join. The cagg materialises
      -- the session-time type, and buckets outside the refresh window are
      -- frozen: migration 13 in timescale.ts is a case where media rows were
      -- corrected and aggregate rows kept the stale value until a full
      -- recompute. This guard reads current truth. The column is also
      -- MAX(media_type) over a group that excludes the type, so a mixed bucket
      -- resolves to whichever type sorts highest.
      -- 'trailer' and 'unknown' both sort above 'movie' and 'episode'.
      WHERE am.media_type = ${kind}${userFragment(userId)} ${serverFragment}
      GROUP BY COALESCE(am.merged_into_id, p.media_id)
    )
    SELECT c.canonical_id, c.last_day, c.watched_any, c.has_plays_any, c.plays,
           NULL::int AS eps_watched_any, NULL::int AS episode_count
    FROM counted c
    WHERE ${stateFilter}
    ORDER BY c.last_day DESC, c.canonical_id DESC
  `;
}

/**
 * Whether any episode has been merged into another. Its earlier plays keep the old id, and
 * following them costs the show listing a few percent, so it asks this first.
 */
async function hasMergedEpisodes(): Promise<boolean> {
  const result = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM media WHERE merged_into_id IS NOT NULL AND media_type = 'episode'
    ) AS merged
  `);
  return (result.rows[0] as { merged: boolean } | undefined)?.merged === true;
}

export function buildShowCandidateQuery(args: ListWatchedMediaArgs, mergedEpisodes: boolean): SQL {
  const { userId, serverIds, minState } = args;
  const serverFragment = buildMultiServerFragment(serverIds, 'p.server_id');
  const serverFragmentLi = buildMultiServerFragment(serverIds, 'li.server_id');
  const stateFilter =
    minState === 'watched'
      ? sql`c.eps_watched_any >= ec.episode_count`
      : sql`(c.eps_watched_any > 0 OR c.has_plays_any)`;

  const episodeIds = mergedEpisodes
    ? sql`(
        SELECT media_id AS any_id, media_id FROM active_episodes
        UNION ALL
        SELECT m.id, m.merged_into_id FROM media m JOIN active_episodes a ON a.media_id = m.merged_into_id
      )`
    : sql`(SELECT media_id AS any_id, media_id FROM active_episodes)`;

  return sql`
    WITH active_episodes AS (
      SELECT m.id AS media_id, m.show_media_id AS show_id
      FROM media m
      WHERE m.media_type = 'episode' AND m.show_media_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM library_items li
          WHERE li.media_id = m.id AND li.removed_at IS NULL ${serverFragmentLi}
        )
    ),
    episode_counts AS (
      SELECT show_id, COUNT(*)::int AS episode_count FROM active_episodes GROUP BY show_id
    ),
    counted AS (
      SELECT COALESCE(am.merged_into_id, p.show_media_id) AS canonical_id,
             COUNT(DISTINCT ei.media_id) FILTER (WHERE p.any_watched)::int AS eps_watched_any,
             BOOL_OR(p.counted) AS has_plays_any,
             COUNT(DISTINCT p.chain_id) FILTER (WHERE p.counted)::bigint AS plays,
             MAX(p.day) AS last_day
      FROM user_media_plays_daily p
      JOIN media am ON am.id = p.show_media_id
      JOIN server_users su ON su.id = p.server_user_id
      LEFT JOIN ${episodeIds} ei ON ei.any_id = p.media_id
      WHERE p.show_media_id IS NOT NULL${userFragment(userId)} ${serverFragment}
      GROUP BY COALESCE(am.merged_into_id, p.show_media_id)
    )
    SELECT c.canonical_id, c.last_day, NULL::boolean AS watched_any, c.has_plays_any, c.plays,
           c.eps_watched_any, ec.episode_count
    FROM counted c
    JOIN episode_counts ec ON ec.show_id = c.canonical_id
    WHERE ${stateFilter}
    ORDER BY c.last_day DESC, c.canonical_id DESC
  `;
}

/** Page-bounded metadata lookup; the aggregates already came from the cached
 * candidate list, so this never touches the cagg. */
export function buildHydrationQuery(
  kind: WatchedMediaKind,
  ids: string[],
  serverIds: string[] | undefined
): SQL {
  // The lateral runs once per id here (bounded by page size), and only episodes
  // have a season or number of their own. It carries the same server scope as
  // the candidate query: without it a server-scoped request would number an
  // episode from a copy on a server the caller did not ask about.
  const serverFragmentLi = buildMultiServerFragment(serverIds, 'li.server_id');
  const hierarchySelect =
    kind === 'episode'
      ? sql`ep.parent_index AS season_number, ep.item_index AS episode_number`
      : sql`NULL::int AS season_number, NULL::int AS episode_number`;
  const hierarchyJoin =
    kind === 'episode'
      ? sql`LEFT JOIN LATERAL (
            SELECT li.parent_index, li.item_index
            FROM library_items li
            WHERE li.media_id = m.id ${serverFragmentLi}
            ORDER BY (li.removed_at IS NOT NULL), (li.parent_index IS NULL), (li.item_index IS NULL), li.id
            LIMIT 1
          ) ep ON true`
      : sql``;

  return sql`
    SELECT m.id, m.media_type, m.title, m.year, m.imdb_id, m.tmdb_id, m.tvdb_id, m.show_media_id,
           sm.title AS show_title, sm.imdb_id AS show_imdb_id,
           sm.tmdb_id AS show_tmdb_id, sm.tvdb_id AS show_tvdb_id,
           ${hierarchySelect}
    FROM media m
    LEFT JOIN media sm ON sm.id = m.show_media_id
    ${hierarchyJoin}
    WHERE m.id = ANY(${uuidArraySql(ids)})
  `;
}

function candidateCacheKey(args: ListWatchedMediaArgs): string {
  const servers = serverCacheSegment(args.serverIds);
  return REDIS_KEYS.PUBLIC_WATCHED_MEDIA(
    `${args.kind}:${args.minState}:${args.userId ?? 'all'}:${servers}`
  );
}

async function computeCandidates(args: ListWatchedMediaArgs): Promise<CandidateTuple[]> {
  const query =
    args.kind === 'show'
      ? buildShowCandidateQuery(args, await hasMergedEpisodes())
      : buildMovieCandidateQuery(args);
  const rows = await db.transaction(async (tx) => {
    // SET LOCAL takes no parameters, so the value is raw-interpolated.
    await tx.execute(
      sql`SET LOCAL statement_timeout = ${sql.raw(String(WATCHED_LIST_TIMEOUT_MS))}`
    );
    const result = await tx.execute(query);
    return result.rows as unknown as CandidateRow[];
  });
  return rows.map((row) => [
    row.canonical_id,
    new Date(row.last_day).toISOString(),
    row.watched_any ?? false,
    row.has_plays_any,
    Number(row.plays),
    row.eps_watched_any,
    row.episode_count,
  ]);
}

async function getCandidates(
  redis: Redis | undefined,
  args: ListWatchedMediaArgs
): Promise<CandidateTuple[]> {
  if (!redis) return computeCandidates(args);
  const cacheKey = candidateCacheKey(args);
  try {
    const cached = await redis.get(cacheKey);
    if (cached) return JSON.parse(cached) as CandidateTuple[];
  } catch {
    // Redis unreachable - compute directly rather than failing the request.
  }

  return withComputeSingleFlight(
    redis,
    cacheKey,
    async () => {
      const computed = await computeCandidates(args);
      try {
        const payload = JSON.stringify(computed);
        // Redis runs maxmemory-policy noeviction for BullMQ, where filling it
        // fails every write, job enqueues included. An install whose list does
        // not fit recomputes each time; the lock still stops the stampede.
        if (Buffer.byteLength(payload) <= MAX_CACHED_CANDIDATES_BYTES) {
          await redis.setex(cacheKey, CACHE_TTL.PUBLIC_MEDIA_STATS, payload);
        }
      } catch {
        // A cache write failure must not fail the request.
      }
      return computed;
    },
    (raw) => JSON.parse(raw) as CandidateTuple[]
  );
}

/**
 * One page of media the scope has engagement with, newest activity first.
 * A show with no active episodes resolves to unwatched and never appears,
 * matching mapShowWatchedRows' unknown-count rule.
 */
export async function listWatchedMedia(
  args: ListWatchedMediaArgs,
  redis?: Redis
): Promise<{ data: WatchedMediaRecord[]; nextCursor: string | null }> {
  const isShow = args.kind === 'show';
  const candidates = await getCandidates(redis, args);

  // The cursor stays a keyset value rather than an offset, so it survives the
  // list being recomputed mid-walk: the position is found by value, and a
  // title that gained activity since simply sorts ahead of where we are.
  let start = 0;
  if (args.cursorValue) {
    const cursorTime = args.cursorValue.startedAt.getTime();
    const cursorId = args.cursorValue.id.toLowerCase();
    start = candidates.findIndex(([id, day]) => {
      const rowTime = new Date(day).getTime();
      return rowTime < cursorTime || (rowTime === cursorTime && id < cursorId);
    });
  }
  const window = start === -1 ? [] : candidates.slice(start, start + args.pageSize);

  if (window.length === 0) return { data: [], nextCursor: null };

  const result = await db.execute(
    buildHydrationQuery(
      args.kind,
      window.map(([id]) => id),
      args.serverIds
    )
  );
  const byId = new Map((result.rows as unknown as HydrationRow[]).map((row) => [row.id, row]));

  const data: WatchedMediaRecord[] = [];
  for (const [id, day, watched, hasPlays, plays, epsWatched, episodeCount] of window) {
    const meta = byId.get(id);
    // A media row deleted between the candidate compute and the page fetch.
    if (!meta) continue;
    data.push({
      media_id: id,
      media_type: meta.media_type,
      title: meta.title,
      year: meta.year,
      imdb_id: meta.imdb_id,
      tmdb_id: meta.tmdb_id,
      tvdb_id: meta.tvdb_id,
      show_media_id: meta.show_media_id,
      show_title: meta.show_title,
      show_imdb_id: meta.show_imdb_id,
      show_tmdb_id: meta.show_tmdb_id,
      show_tvdb_id: meta.show_tvdb_id,
      season_number: meta.season_number,
      episode_number: meta.episode_number,
      watched_state: isShow
        ? showWatchedState(epsWatched ?? 0, episodeCount ?? undefined, hasPlays)
        : movieWatchedState(watched, hasPlays),
      plays,
      last_watched_day: day.slice(0, 10),
      episodes_watched: isShow ? (epsWatched ?? 0) : null,
      episode_count: isShow ? episodeCount : null,
    });
  }

  const lastEntry = window.length === args.pageSize ? window[window.length - 1] : undefined;
  const nextCursor =
    lastEntry && start + args.pageSize < candidates.length
      ? encodeCursor(new Date(lastEntry[1]), lastEntry[0])
      : null;
  return { data, nextCursor };
}
