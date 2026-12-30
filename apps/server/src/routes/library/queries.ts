/**
 * Library query module: SQL shared by the library routes and the public API.
 */

import { sql, type SQL } from 'drizzle-orm';
import { TIME_MS, type LibraryMediaType } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { countedViewersSql, lastDaysWindow, rollupDayWindowSql } from '../../db/sessions/rules.js';
import { encodeRankCursor } from '../../utils/cursor.js';
import { buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { startOfUtcDay } from '../../services/stats/windows.js';
import type { DateRange } from '../stats/utils.js';

/**
 * value_rollup CTE body (no leading WITH): plays, watch time and viewers per canonical media id
 * over the whole catalog, plus the last day with a counted play; a merged title's plays count
 * for the one that stayed. The window runs from dateRange's start through the UTC day holding
 * its end, so a preset covers N UTC days ending today and a custom range its first to last day;
 * without a dateRange it is all time. Select only the columns needed: Postgres drops the rest,
 * and each distinct count it keeps is another sort of every play. titleEngagement.ts counts
 * one page of titles.
 */
export function buildValueRollupCte(
  type: LibraryMediaType,
  serverIds: string[] | undefined,
  dateRange?: DateRange
): SQL {
  const window = dateRange
    ? {
        startDate: dateRange.start,
        endDate: new Date(startOfUtcDay(dateRange.end) + TIME_MS.DAY),
      }
    : lastDaysWindow(null);
  const playsWhere = sql`${rollupDayWindowSql(window, sql`p.day`)}
    ${buildMultiServerFragment(serverIds, 'p.server_id')}`;
  if (type === 'artist') return artistRollupCte(playsWhere);

  const mediaCol = { movie: sql`p.media_id`, show: sql`p.show_media_id` }[type];
  // The movie guard: p.media_id is set on every session-backed row regardless
  // of type, so without it an episode with a null/unresolved show_media_id (or
  // any future linkage regression) would join into the movie candidate list
  // via its own media_id and get counted as a "movie".
  const typeGuard = {
    movie: sql`AND am.media_type = 'movie'`,
    // The type predicate lets the planner estimate the join and hash-join media.
    show: sql`AND p.show_media_id IS NOT NULL AND am.media_type = 'show'`,
  }[type];
  return sql`
    value_rollup AS (
      SELECT COALESCE(am.merged_into_id, ${mediaCol}) AS canonical_id,
             ${rollupColumnsSql(sql`su.user_id`)}
      FROM user_media_plays_daily p
      JOIN media am ON am.id = ${mediaCol}
      JOIN server_users su ON su.id = p.server_user_id
      WHERE true ${playsWhere} ${typeGuard}
      GROUP BY COALESCE(am.merged_into_id, ${mediaCol})
    )
  `;
}

function rollupColumnsSql(userCol: SQL): SQL {
  return sql`
    COUNT(DISTINCT p.chain_id) FILTER (WHERE p.counted)::bigint AS plays,
    SUM(p.watched_ms)::bigint AS watch_time_ms,
    ${countedViewersSql(sql`p.counted`, userCol)}::bigint AS viewers,
    MAX(p.day) FILTER (WHERE p.counted) AS last_day`;
}

/**
 * A track's plays count toward the artist copy it sits under on its server, the lowest item id
 * if it sits under several; a track whose artist row is missing drops out. The artist is looked
 * up once per played track. The left join behind OFFSET 0 keeps the planner's row estimate near
 * the truth, as tracksWithArtist in services/library/genreStats.ts explains.
 */
function artistRollupCte(playsWhere: SQL): SQL {
  return sql`
    track_plays AS MATERIALIZED (
      SELECT p.media_id, p.server_id, p.chain_id, p.counted, p.watched_ms, p.day, su.user_id
      FROM user_media_plays_daily p
      JOIN server_users su ON su.id = p.server_user_id
      WHERE p.media_type = 'track' ${playsWhere}
    ),
    track_artists AS MATERIALIZED (
      SELECT DISTINCT ON (t.media_id, t.server_id) t.media_id, t.server_id,
             COALESCE(am.merged_into_id, am.id) AS canonical_id
      FROM (
        SELECT media_id, server_id, grandparent_rating_key
        FROM library_items
        WHERE media_type = 'track'
          AND (media_id, server_id) IN (SELECT media_id, server_id FROM track_plays)
        OFFSET 0
      ) t
      LEFT JOIN library_items ar ON ar.server_id = t.server_id
        AND ar.rating_key = t.grandparent_rating_key
        AND ar.media_type = 'artist' AND ar.removed_at IS NULL
      LEFT JOIN media am ON am.id = ar.media_id
      ORDER BY t.media_id, t.server_id, ar.id
    ),
    value_rollup AS (
      SELECT artist.canonical_id, ${rollupColumnsSql(sql`p.user_id`)}
      FROM track_plays p
      JOIN track_artists artist
        ON artist.media_id = p.media_id AND artist.server_id = p.server_id
      WHERE artist.canonical_id IS NOT NULL
      GROUP BY artist.canonical_id
    )
  `;
}

export type TopMediaSort = 'plays' | 'watch_time' | 'viewers';

export interface TopMediaRow {
  media_id: string;
  media_type: 'movie' | 'show';
  title: string;
  year: number | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  plays: number;
  watch_time_ms: number;
  unique_users: number;
  last_watched_day: string;
}

interface RawTopMediaRow {
  media_id: string;
  title: string;
  year: number | null;
  imdb_id: string | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  plays: string;
  watch_time_ms: string;
  unique_users: string;
  last_watched_day: string;
  sort_value: string;
}

// A watched-flag play with no duration adds NULL watch time, so a title can sum to NULL.
const TOP_MEDIA_SORT: Record<TopMediaSort, SQL> = {
  plays: sql`plays`,
  watch_time: sql`COALESCE(watch_time_ms, 0)`,
  viewers: sql`viewers`,
};

/**
 * One page of canonical movies or shows ranked by plays, watch time or viewers over the last
 * `days` UTC days, keyset-paged on the sort value then the id. Only titles with a counted play
 * in the window appear, and each row's numbers are the media stats ones for the same window.
 */
export async function listTopMedia(args: {
  kind: 'movie' | 'show';
  days: number;
  serverIds: string[] | undefined;
  sort: TopMediaSort;
  pageSize: number;
  after: { value: number; id: string } | null;
}): Promise<{ data: TopMediaRow[]; nextCursor: string | null }> {
  const { startDate, endDate } = lastDaysWindow(args.days);
  const cte = buildValueRollupCte(args.kind, args.serverIds, {
    start: startDate,
    end: endDate,
  });
  const sortValue = TOP_MEDIA_SORT[args.sort];
  const afterFragment = args.after
    ? sql`AND (${sortValue}, canonical_id) < (${args.after.value}, ${args.after.id}::uuid)`
    : sql``;
  const result = await db.execute(sql`
    WITH ${cte},
    page AS (
      SELECT canonical_id, plays, ${TOP_MEDIA_SORT.watch_time} AS watch_time_ms, viewers, last_day,
        ${sortValue} AS sort_value
      FROM value_rollup
      WHERE plays > 0 ${afterFragment}
      ORDER BY ${sortValue} DESC, canonical_id DESC
      LIMIT ${args.pageSize + 1}
    )
    SELECT page.canonical_id AS media_id, m.title, m.year, m.imdb_id, m.tmdb_id, m.tvdb_id,
      page.plays, page.watch_time_ms, page.viewers AS unique_users,
      (page.last_day AT TIME ZONE 'utc')::date::text AS last_watched_day, page.sort_value
    FROM page
    JOIN media m ON m.id = page.canonical_id
    ORDER BY page.sort_value DESC, page.canonical_id DESC
  `);
  const rows = result.rows as unknown as RawTopMediaRow[];
  const pageRows = rows.slice(0, args.pageSize);
  const last = pageRows[pageRows.length - 1];
  return {
    data: pageRows.map((row) => ({
      media_id: row.media_id,
      media_type: args.kind,
      title: row.title,
      year: row.year,
      imdb_id: row.imdb_id,
      tmdb_id: row.tmdb_id,
      tvdb_id: row.tvdb_id,
      plays: Number(row.plays),
      watch_time_ms: Number(row.watch_time_ms),
      unique_users: Number(row.unique_users),
      last_watched_day: row.last_watched_day,
    })),
    nextCursor:
      rows.length > args.pageSize && last
        ? encodeRankCursor(Number(last.sort_value), last.media_id)
        : null,
  };
}
