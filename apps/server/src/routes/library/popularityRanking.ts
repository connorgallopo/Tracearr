/**
 * The order of a popularity sort, saved in Redis like the catalog's totals and letters. Ranking
 * reads every play there is, and every block of a scroll has to come from the same ranking, or
 * titles repeat and go missing between blocks. The counts a row shows never come from here.
 */

import type { Redis } from 'ioredis';
import { sql, type SQL } from 'drizzle-orm';
import { CACHE_TTL, REDIS_KEYS, type LibraryMediaType } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { serverCacheSegment } from '../../lib/scope.js';
import { buildValueRollupCte } from './queries.js';
import { buildLibraryCacheKey } from './utils.js';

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

async function rankCatalog(
  redis: Redis,
  cacheKey: string,
  type: LibraryMediaType,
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

// A grid asks for neighboring blocks at once. They share one ranking through this map, not
// withComputeSingleFlight, whose waiters poll every 500 ms for what usually takes a few.
const ranking = new Map<string, Promise<PopularityRanking>>();

export async function getPopularityRanking(
  redis: Redis,
  type: LibraryMediaType,
  serverIds: string[] | undefined,
  sort: PopularitySort
): Promise<PopularityRanking> {
  const cacheKey = buildLibraryCacheKey(
    REDIS_KEYS.LIBRARY_CATALOG_RANKING,
    serverCacheSegment(serverIds),
    `${type}|${sort}`
  );
  const saved = await redis.get(cacheKey);
  if (saved) return JSON.parse(saved) as PopularityRanking;
  const running = ranking.get(cacheKey);
  if (running) return running;
  const compute = rankCatalog(redis, cacheKey, type, serverIds, sort).finally(() =>
    ranking.delete(cacheKey)
  );
  ranking.set(cacheKey, compute);
  return compute;
}

export function rankingCte({ ids, values }: PopularityRanking): SQL {
  return sql`
    ranking AS (
      SELECT * FROM unnest(
        ${`{${ids.join(',')}}`}::uuid[], ${`{${values.join(',')}}`}::bigint[]
      ) AS saved(media_id, value)
    )`;
}
