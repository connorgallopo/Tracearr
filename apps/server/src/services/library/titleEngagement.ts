/**
 * What a poster says about plays, for one page of titles from one read of their plays: all-time
 * plays and viewers, and the watched badge for the chosen lens and for the requester.
 */

import { sql, type SQL } from 'drizzle-orm';
import type { LibraryMediaType, WatchedState } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { countedViewersSql, lastDaysWindow, rollupDayWindowSql } from '../../db/sessions/rules.js';
import { libraryFragment, type Scope } from '../../lib/scope.js';
import { ARTIST_OF_TRACK } from '../../routes/library/utils.js';
import { buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { uuidArraySql } from '../../utils/sqlArrays.js';
import { showWatchedState } from './mediaWatchedService.js';

export interface TitleEngagement {
  plays: number;
  viewers: number;
  watchedState: WatchedState;
  watchedStateSelf: WatchedState;
}

export interface TitleEngagementArgs {
  type: LibraryMediaType;
  /** Canonical media ids, page-batched. */
  ids: string[];
  serverIds: string[] | undefined;
  /** Whose watched state the badge shows; null is anyone. */
  lensUserId: string | null;
  selfUserId: string;
  scope: Scope;
}

interface EngagementRow {
  id: string;
  plays: string;
  viewers: string;
  lens_watched?: number | null;
  self_watched?: number | null;
  lens_plays?: boolean | null;
  self_plays?: boolean | null;
  episode_count?: number | null;
}

/** Counted plays in the all-time window the media page reads. */
const countedPlay = (): SQL =>
  sql`p.counted ${rollupDayWindowSql(lastDaysWindow(null), sql`p.day`)}`;

const countsSql = (): SQL => sql`
  COUNT(DISTINCT p.chain_id) FILTER (WHERE ${countedPlay()}) AS plays,
  ${countedViewersSql(countedPlay())} AS viewers`;

/** Whether su is the lens and whether it is the requester. */
interface People {
  lens: SQL;
  self: SQL;
}

// One title at a time, so each DISTINCT sorts one title's plays in memory and not the page's on
// disk. OFFSET 0 keeps the planner on the title's index instead of a scan of every play.
function playsOfTitleSql(mediaCol: SQL, serverIds: string[] | undefined): SQL {
  return sql`
    FROM (
      SELECT title.id AS any_id
      UNION ALL
      SELECT loser.id FROM media loser WHERE loser.merged_into_id = title.id
    ) alias
    CROSS JOIN LATERAL (
      SELECT p2.day, p2.media_id, p2.server_id, p2.server_user_id, p2.chain_id, p2.counted, p2.any_watched
      FROM user_media_plays_daily p2
      WHERE p2.${mediaCol} = alias.any_id
      OFFSET 0
    ) p
    JOIN server_users su ON su.id = p.server_user_id
    WHERE true ${buildMultiServerFragment(serverIds, 'p.server_id')}`;
}

/** A movie reads as a show of one episode. */
function movieEngagementSql({ ids, serverIds }: TitleEngagementArgs, { lens, self }: People): SQL {
  return sql`
    SELECT title.id, t.*, 1 AS episode_count
    FROM unnest(${uuidArraySql(ids)}) title(id)
    CROSS JOIN LATERAL (
      SELECT ${countsSql()},
        BOOL_OR(p.any_watched) FILTER (WHERE ${lens})::int AS lens_watched,
        BOOL_OR(p.any_watched) FILTER (WHERE ${self})::int AS self_watched,
        BOOL_OR(p.counted) FILTER (WHERE ${lens}) AS lens_plays,
        BOOL_OR(p.counted) FILTER (WHERE ${self}) AS self_plays
      ${playsOfTitleSql(sql`media_id`, serverIds)}
    ) t`;
}

function showEngagementSql(args: TitleEngagementArgs, { lens, self }: People): SQL {
  // An episode merged into another keeps its own id on the plays from before, and those count
  // for the one that stayed.
  const watchedEpisodes = (episodes: SQL, isLens: SQL, isSelf: SQL) => sql`
    SELECT COALESCE((SELECT m.merged_into_id FROM media m WHERE m.id = w.id), w.id),
      false, ${isLens}, ${isSelf}
    FROM unnest(${episodes}) w(id)`;
  return sql`
    SELECT title.id, t.plays, t.viewers, t.lens_plays, t.self_plays,
      e.lens_watched, e.self_watched, e.episode_count
    FROM unnest(${uuidArraySql(args.ids)}) title(id)
    CROSS JOIN LATERAL (
      SELECT ${countsSql()},
        BOOL_OR(p.counted) FILTER (WHERE ${lens}) AS lens_plays,
        BOOL_OR(p.counted) FILTER (WHERE ${self}) AS self_plays,
        ARRAY_AGG(DISTINCT p.media_id) FILTER (WHERE p.any_watched AND ${lens}) AS lens_episodes,
        ARRAY_AGG(DISTINCT p.media_id) FILTER (WHERE p.any_watched AND ${self}) AS self_episodes
      ${playsOfTitleSql(sql`show_media_id`, args.serverIds)}
      OFFSET 0
    ) t
    CROSS JOIN LATERAL (
      SELECT COUNT(*) FILTER (WHERE x.listed)::int AS episode_count,
        COUNT(*) FILTER (WHERE x.lens)::int AS lens_watched,
        COUNT(*) FILTER (WHERE x.self)::int AS self_watched
      FROM (
        SELECT id, BOOL_OR(listed) AS listed, BOOL_OR(lens) AS lens, BOOL_OR(self) AS self
        FROM (
          SELECT ep.id, true AS listed, false AS lens, false AS self
          FROM media ep WHERE ep.show_media_id = title.id AND ep.media_type = 'episode'
          UNION ALL ${watchedEpisodes(sql`t.lens_episodes`, sql`true`, sql`false`)}
          UNION ALL ${watchedEpisodes(sql`t.self_episodes`, sql`false`, sql`true`)}
        ) episodes
        GROUP BY id
        OFFSET 0
      ) x
      WHERE EXISTS (
        SELECT 1 FROM library_items li
        WHERE li.media_id = x.id AND li.removed_at IS NULL
          ${libraryFragment(args.serverIds, args.scope, 'li')}
      )
    ) e`;
}

// The page's tracks are listed first and their plays read in one index pass. A track counts for
// the artist copy it sits under on its server, the lowest item id if it sits under several.
function artistEngagementSql({ ids, serverIds }: TitleEngagementArgs): SQL {
  const pageIds = uuidArraySql(ids);
  return sql`
    WITH artist_ids AS (
      SELECT id AS canonical_id, id AS any_id FROM unnest(${pageIds}) title(id)
      UNION ALL
      SELECT m.merged_into_id, m.id FROM media m WHERE m.merged_into_id = ANY(${pageIds})
    ),
    tracks AS MATERIALIZED (
      SELECT DISTINCT listed.media_id
      FROM artist_ids a
      CROSS JOIN LATERAL (
        SELECT t.media_id ${ARTIST_OF_TRACK}
        WHERE ar.media_id = a.any_id AND t.media_type = 'track' AND t.media_id IS NOT NULL
        OFFSET 0
      ) listed
    ),
    plays AS MATERIALIZED (
      SELECT p.media_id, p.server_id, p.server_user_id, p.chain_id
      FROM user_media_plays_daily p
      WHERE p.media_id = ANY(ARRAY(SELECT media_id FROM tracks)) AND p.media_type = 'track'
        AND ${countedPlay()} ${buildMultiServerFragment(serverIds, 'p.server_id')}
    ),
    played AS MATERIALIZED (
      SELECT x.media_id, x.server_id, (
        SELECT ar.media_id ${ARTIST_OF_TRACK}
        WHERE t.media_id = x.media_id AND t.server_id = x.server_id AND t.media_type = 'track'
        ORDER BY ar.id
        LIMIT 1
      ) AS artist_id
      FROM (SELECT DISTINCT media_id, server_id FROM plays) x
    )
    SELECT a.canonical_id AS id,
      COUNT(DISTINCT p.chain_id) AS plays, COUNT(DISTINCT su.user_id) AS viewers
    FROM plays p
    JOIN played ON played.media_id = p.media_id AND played.server_id = p.server_id
    JOIN artist_ids a ON a.any_id = played.artist_id
    JOIN server_users su ON su.id = p.server_user_id
    GROUP BY a.canonical_id`;
}

export function buildTitleEngagementQuery(args: TitleEngagementArgs): SQL {
  if (args.type === 'artist') return artistEngagementSql(args);
  const isUser = (id: string) => sql`su.user_id = ${id}::uuid`;
  const people: People = {
    lens: args.lensUserId === null ? sql`true` : isUser(args.lensUserId),
    self: isUser(args.selfUserId),
  };
  return args.type === 'show' ? showEngagementSql(args, people) : movieEngagementSql(args, people);
}

/** Artists nobody has played have no entry, and artists carry no watched state. */
export async function fetchTitleEngagement(
  args: TitleEngagementArgs
): Promise<Map<string, TitleEngagement>> {
  if (args.ids.length === 0) return new Map();
  const result = await db.execute(buildTitleEngagementQuery(args));
  return new Map(
    (result.rows as unknown as EngagementRow[]).map((row) => {
      const state = (watched?: number | null, hasPlays?: boolean | null) =>
        showWatchedState(watched ?? 0, row.episode_count ?? undefined, hasPlays ?? false);
      return [
        row.id,
        {
          plays: Number(row.plays),
          viewers: Number(row.viewers),
          watchedState: state(row.lens_watched, row.lens_plays),
          watchedStateSelf: state(row.self_watched, row.self_plays),
        },
      ];
    })
  );
}
