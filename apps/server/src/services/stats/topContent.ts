import { sql, type SQL } from 'drizzle-orm';
import type { NewsletterScopeLibrary } from '@tracearr/shared';
import { db } from '../../db/client.js';
import { countedSessionSql } from '../../db/sessions/rules.js';
import { LI_HAS_KNOWN_IMAGE, titleCopySql } from '../../routes/library/utils.js';
import { libraryPairs } from '../newsletters/scopeSql.js';

export interface TopWatchedRow {
  title: string;
  year: number | null;
  plays: number;
  serverId: string | null;
  ratingKey: string | null;
  thumbPath: string | null;
}

interface TopWatchedOptions {
  start: Date;
  end: Date;
  serverIds: string[];
  libraries: NewsletterScopeLibrary[];
  limit: number;
}

interface RawRow {
  title: string;
  year: number | null;
  plays: number;
  server_id: string | null;
  rating_key: string | null;
  thumb_path: string | null;
}

function toRow(raw: RawRow): TopWatchedRow {
  return {
    title: raw.title,
    year: raw.year,
    plays: Number(raw.plays),
    serverId: raw.server_id,
    ratingKey: raw.rating_key,
    thumbPath: raw.thumb_path,
  };
}

/** What a play says about the title it counts for: the movie, or the show of an episode. */
const TITLE_COLUMNS = {
  movie: {
    plays: sql`s.media_type = 'movie'`,
    mediaId: sql`s.media_id`,
    title: sql`s.media_title`,
    year: sql`s.year`,
    ratingKey: sql`s.rating_key`,
  },
  show: {
    plays: sql`s.media_type = 'episode' AND COALESCE(s.show_media_id::text, s.grandparent_title) IS NOT NULL`,
    mediaId: sql`s.show_media_id`,
    title: sql`s.grandparent_title`,
    // The year on an episode's play is the episode's
    year: sql`NULL::int`,
    ratingKey: sql`s.grandparent_rating_key`,
  },
};

function topWatchedSql(type: 'movie' | 'show', opts: TopWatchedOptions): SQL {
  const { serverIds, libraries } = opts;
  const columns = TITLE_COLUMNS[type];
  const onServers = (serverId: SQL) =>
    serverIds.length === 0 ? sql`` : sql`AND ${serverId} IN ${serverIds}`;
  const inLibraries =
    libraries.length === 0
      ? sql``
      : sql`AND (li.server_id, li.library_id) IN ${libraryPairs(libraries)}`;
  const libraryJoin =
    libraries.length === 0
      ? sql``
      : sql`JOIN library_items li ON li.server_id = s.server_id AND li.rating_key = s.rating_key ${inLibraries}`;

  return sql`
    WITH plays AS MATERIALIZED (
      SELECT s.id, COALESCE(s.reference_id, s.id) AS chain_id, s.started_at,
             COALESCE(alias.merged_into_id, ${columns.mediaId}) AS media_id,
             ${columns.title} AS title, ${columns.year} AS year,
             s.server_id, ${columns.ratingKey} AS rating_key, s.thumb_path
      FROM sessions s
      ${libraryJoin}
      LEFT JOIN media alias
        ON alias.id = ${columns.mediaId} AND alias.merged_into_id IS NOT NULL
      WHERE s.started_at >= ${opts.start} AND s.started_at < ${opts.end}
        AND ${countedSessionSql('s')} AND ${columns.plays} ${onServers(sql`s.server_id`)}
    ),
    unlinked AS (
      SELECT DISTINCT lower(title) AS name, year FROM plays WHERE media_id IS NULL
    ),
    named AS (
      SELECT u.name, u.year, MIN(p.media_id::text)::uuid AS media_id
      FROM unlinked u
      JOIN plays p ON lower(p.title) = u.name AND p.year IS NOT DISTINCT FROM u.year
      WHERE p.media_id IS NOT NULL
      GROUP BY u.name, u.year
      HAVING MIN(p.media_id::text) = MAX(p.media_id::text)
    ),
    top AS (
      SELECT title.id AS title_id, title.name AS title_name,
             COUNT(DISTINCT p.chain_id)::int AS plays, last(p.id, p.started_at) AS latest_id
      FROM plays p
      LEFT JOIN named n
        ON p.media_id IS NULL AND n.name = lower(p.title) AND n.year IS NOT DISTINCT FROM p.year
      CROSS JOIN LATERAL (
        SELECT COALESCE(p.media_id, n.media_id) AS id,
               CASE WHEN COALESCE(p.media_id, n.media_id) IS NULL
                 THEN jsonb_build_array(lower(p.title), p.year)::text END AS name
      ) title
      GROUP BY title.id, title.name
      ORDER BY plays DESC, MIN(p.title), title.id, title.name
      LIMIT ${opts.limit}
    )
    SELECT COALESCE(li.title, md.title, l.title) AS title,
           COALESCE(li.year, md.year, l.year) AS year,
           t.plays,
           COALESCE(li.server_id, l.server_id)::text AS server_id,
           COALESCE(li.rating_key, l.rating_key) AS rating_key,
           CASE WHEN ${LI_HAS_KNOWN_IMAGE} OR l.server_id <> li.server_id THEN li.thumb_path
             ELSE COALESCE(l.thumb_path, li.thumb_path) END AS thumb_path
    FROM top t
    JOIN plays l ON l.id = t.latest_id
    LEFT JOIN media md ON md.id = t.title_id
    LEFT JOIN LATERAL ${titleCopySql(
      type,
      sql`t.title_id`,
      sql`${onServers(sql`li.server_id`)} ${inLibraries}
        AND li.server_id IN (SELECT id FROM servers WHERE historical_at IS NULL)`
    )} li ON true
    ORDER BY t.plays DESC, lower(COALESCE(li.title, md.title, l.title)), t.title_id, t.title_name
  `;
}

/**
 * Counted plays per title in a window across the scoped servers, by media id with merged titles
 * under the one that stayed, as Library > Most watched counts them. A play without a media id
 * counts for the title of its name and year played in the window, or stands under its name.
 *
 * Title, year, link and poster come from one library copy in scope, the one Most watched names
 * the title after, so the link opens and the poster belongs to it. Without a copy they come from
 * the latest play, as does the poster of a copy without an image if that play was on its server.
 * A server marked historical can serve neither. Sessions carry no library id, so
 * a library scope joins library_items on server and rating key.
 */
export async function topWatched(opts: TopWatchedOptions): Promise<{
  movies: TopWatchedRow[];
  shows: TopWatchedRow[];
}> {
  const [movies, shows] = await Promise.all([
    db.execute(topWatchedSql('movie', opts)),
    db.execute(topWatchedSql('show', opts)),
  ]);
  return {
    movies: (movies.rows as unknown as RawRow[]).map(toRow),
    shows: (shows.rows as unknown as RawRow[]).map(toRow),
  };
}
