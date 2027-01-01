import { sql, type SQL } from 'drizzle-orm';
import type { HistoryAggregates } from '@tracearr/shared';
import { db } from '../../db/client.js';

const lettersAndDigits = (column: SQL) =>
  sql`LOWER(REGEXP_REPLACE(COALESCE(${column}, ''), '[^a-zA-Z0-9]', '', 'g'))`;

// Stripping empties a title in another script, which then counts as it is written.
const SHOW_KEY = sql`COALESCE(NULLIF(${lettersAndDigits(sql`s.grandparent_title`)}, ''), s.grandparent_title, '')`;

/**
 * What stands for the title of a session without a media id: its show, title and year, so "Pilot"
 * counts once per show, else the server's own key. Null when the session has neither.
 */
const TITLE_KEY = sql`CASE WHEN s.media_id IS NULL THEN COALESCE(
        'title:' || ${SHOW_KEY} || ':' || NULLIF(${lettersAndDigits(sql`s.media_title`)}, '') || ':' || COALESCE(s.year::text, ''),
        'raw:' || ${SHOW_KEY} || ':' || NULLIF(s.media_title, ''),
        'rk:' || s.server_id || ':' || NULLIF(s.rating_key, '')
      ) END`;

export async function fetchHistoryAggregates(
  whereClause: SQL,
  resolvedIds: string[] | undefined
): Promise<HistoryAggregates> {
  // Unique titles are media ids, a merged one as the one it was merged into, plus the keys of the
  // sessions without one. Two counts, as sorting ids is cheaper than sorting them as text.
  // uniqueUsers is counted by identity (server_users.user_id), not by
  // account, so a person merged across two servers in the filtered set
  // counts once - consistent with unique_content's cross-server dedup.
  // Counting distinct plays can't be split between workers, but the sort it needs can. Over several
  // servers they read and sort the history together when it is asked for; for one server the sort
  // only adds to the work.
  const sortByPlay = resolvedIds?.length === 1 ? sql`` : sql`ORDER BY play_id`;
  const aggregateResult = await db.execute(sql`
    SELECT
      COUNT(DISTINCT play_id)::int as play_count,
      COALESCE(SUM(duration_ms), 0)::bigint as total_watch_time_ms,
      COALESCE(SUM(duration_ms) FILTER (WHERE media_type = 'track'), 0)::bigint as listen_time_ms,
      COUNT(DISTINCT user_id)::int as unique_users,
      (COUNT(DISTINCT media_id) + COUNT(DISTINCT title_key COLLATE "C"))::int as unique_content
    FROM (
      SELECT COALESCE(s.reference_id, s.id) as play_id, s.duration_ms, s.media_type,
        su_agg.user_id, COALESCE(am.merged_into_id, s.media_id) as media_id, ${TITLE_KEY} as title_key
      FROM sessions s
      JOIN server_users su_agg ON su_agg.id = s.server_user_id
      LEFT JOIN media am ON am.id = s.media_id AND am.merged_into_id IS NOT NULL
      ${whereClause}
      ${sortByPlay}
    ) played
  `);

  const result = aggregateResult.rows[0] as {
    play_count: number;
    total_watch_time_ms: string;
    listen_time_ms: string;
    unique_users: number;
    unique_content: number;
  };

  const aggregates: HistoryAggregates = {
    totalWatchTimeMs: Number(result.total_watch_time_ms),
    listenTimeMs: Number(result.listen_time_ms),
    playCount: result.play_count,
    uniqueUsers: result.unique_users,
    uniqueContent: result.unique_content,
  };

  return aggregates;
}
