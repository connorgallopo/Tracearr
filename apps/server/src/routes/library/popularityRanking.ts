/**
 * The order of a popularity sort, saved in Redis like the catalog's totals and letters. Ranking
 * reads every play there is, and every block of a scroll has to come from the same ranking, or
 * titles repeat and go missing between blocks. The counts a movie or show has on its row never
 * come from here. An artist's do once they are saved: they are spread over the plays of all its
 * tracks, too many to read for every block.
 */

import type { Redis } from 'ioredis';
import { sql, type SQL } from 'drizzle-orm';
import { CACHE_TTL, REDIS_KEYS, type LibraryMediaType } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { serverCacheSegment } from '../../lib/scope.js';
import { buildValueRollupCte } from './queries.js';
import { buildLibraryCacheKey, withComputeSingleFlight } from './utils.js';

export type PopularitySort = 'plays' | 'watch_time' | 'viewers';

/** Every title with a play and the number it ranks by, in columns to go back in as arrays. */
export interface PopularityRanking {
  ids: string[];
  values: number[];
}

const SORT_COLUMN: Record<PopularitySort, SQL> = {
  plays: sql`plays`,
  watch_time: sql`watch_time_ms`,
  viewers: sql`viewers`,
};

const parseRanking = (raw: string): PopularityRanking => JSON.parse(raw) as PopularityRanking;

/** All-time numbers of every artist with a play, by position. */
export type ArtistTotals = { ids: string[] } & Record<PopularitySort, number[]>;

const parseArtistTotals = (raw: string): ArtistTotals => JSON.parse(raw) as ArtistTotals;

const artistTotalsKey = (serverIds: string[] | undefined): string =>
  buildLibraryCacheKey(REDIS_KEYS.LIBRARY_CATALOG_RANKING, serverCacheSegment(serverIds), 'artist');

async function countArtists(
  redis: Redis,
  cacheKey: string,
  serverIds: string[] | undefined
): Promise<ArtistTotals> {
  const result = await db.execute(sql`
    WITH ${buildValueRollupCte('artist', serverIds)}
    SELECT canonical_id, plays, watch_time_ms, viewers FROM value_rollup
  `);
  const rows = result.rows as unknown as {
    canonical_id: string;
    plays: string;
    watch_time_ms: string | null;
    viewers: string;
  }[];
  const totals: ArtistTotals = {
    ids: rows.map((row) => row.canonical_id),
    plays: rows.map((row) => Number(row.plays)),
    watch_time: rows.map((row) => Number(row.watch_time_ms ?? 0)),
    viewers: rows.map((row) => Number(row.viewers)),
  };
  await redis.setex(cacheKey, CACHE_TTL.LIBRARY_CATALOG_LETTERS, JSON.stringify(totals));
  return totals;
}

/** The saved totals, or null when they have to be counted first. */
export async function savedArtistTotals(
  redis: Redis,
  serverIds: string[] | undefined
): Promise<ArtistTotals | null> {
  const saved = await redis.get(artistTotalsKey(serverIds));
  return saved ? parseArtistTotals(saved) : null;
}

export async function getArtistTotals(
  redis: Redis,
  serverIds: string[] | undefined
): Promise<ArtistTotals> {
  const saved = await savedArtistTotals(redis, serverIds);
  if (saved) return saved;
  const cacheKey = artistTotalsKey(serverIds);
  return withComputeSingleFlight(
    redis,
    cacheKey,
    () => countArtists(redis, cacheKey, serverIds),
    parseArtistTotals
  );
}

async function rankCatalog(
  redis: Redis,
  cacheKey: string,
  type: Exclude<LibraryMediaType, 'artist'>,
  serverIds: string[] | undefined,
  sort: PopularitySort
): Promise<PopularityRanking> {
  // Only the ranked column is named, so Postgres skips the rollup's other DISTINCT sorts.
  const result = await db.execute(sql`
    WITH ${buildValueRollupCte(type, serverIds)}
    SELECT canonical_id, ${SORT_COLUMN[sort]} AS value FROM value_rollup
  `);
  const rows = result.rows as unknown as { canonical_id: string; value: string | null }[];
  const ranking: PopularityRanking = {
    ids: rows.map((row) => row.canonical_id),
    values: rows.map((row) => Number(row.value ?? 0)),
  };
  await redis.setex(cacheKey, CACHE_TTL.LIBRARY_CATALOG_LETTERS, JSON.stringify(ranking));
  return ranking;
}

export function artistRanking(totals: ArtistTotals, sort: PopularitySort): PopularityRanking {
  return { ids: totals.ids, values: totals[sort] };
}

export async function getPopularityRanking(
  redis: Redis,
  type: LibraryMediaType,
  serverIds: string[] | undefined,
  sort: PopularitySort
): Promise<PopularityRanking> {
  if (type === 'artist') return artistRanking(await getArtistTotals(redis, serverIds), sort);
  const cacheKey = buildLibraryCacheKey(
    REDIS_KEYS.LIBRARY_CATALOG_RANKING,
    serverCacheSegment(serverIds),
    `${type}|${sort}`
  );
  const saved = await redis.get(cacheKey);
  if (saved) return parseRanking(saved);
  return withComputeSingleFlight(
    redis,
    cacheKey,
    () => rankCatalog(redis, cacheKey, type, serverIds, sort),
    parseRanking
  );
}

export function rankingCte({ ids, values }: PopularityRanking): SQL {
  return sql`
    ranking AS (
      SELECT * FROM unnest(
        ${`{${ids.join(',')}}`}::uuid[], ${`{${values.join(',')}}`}::bigint[]
      ) AS saved(media_id, value)
    )`;
}
