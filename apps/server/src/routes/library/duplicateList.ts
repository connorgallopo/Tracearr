/**
 * Finds every group of files that may be one title: SQL says which items belong
 * together, by id, by name and only by a similar name, and hands over their files;
 * duplicateGroups.ts judges each group.
 */

import { sql, type SQL } from 'drizzle-orm';
import type { DuplicateDoubt, DuplicateKind, DuplicatesSummary } from '@tracearr/shared';
import { countedSessionSql, playCountSql } from '../../db/sessions/rules.js';
import { createPause } from '../../lib/eventLoopPause.js';
import { keyReusingServerTypesSql } from '../../services/import/keyRuleSql.js';
import { buildMultiServerFragment } from '../../utils/serverFiltering.js';
import { NUMBERED_RELEASE_WORD } from '../../utils/releaseNames.js';
import { resolutionRankSql } from '../../utils/resolutionBuckets.js';
import {
  groupFilms,
  type FilmGroup,
  type FilmTitle,
  type SimilarTitles,
} from './duplicateFilms.js';
import { isUhd, judgeGroup, type GroupBasis, type Listing } from './duplicateGroups.js';

export type RunQuery = (query: SQL) => Promise<unknown[]>;

/** How alike two names have to be, 0 to 100, for a group of possible duplicates */
const LEAST_CONFIDENCE = 70;

/** Without field names, which would be half of a list that can hold tens of thousands of groups */
export type SavedGroup = [
  matchKey: string,
  itemIds: string[],
  totalBytes: number,
  savingsBytes: number,
  doubt: DuplicateDoubt | null,
  countedSizes: number[],
  uhdBytes: number | null,
  uhdPlays: number | null,
  titleRank: number,
];

/** Every group on the servers it was made for */
export interface DuplicateList {
  groups: Record<DuplicateKind, SavedGroup[]>;
  summary: DuplicatesSummary;
}

interface FilmTitlesRow {
  titles: FilmTitle[] | null;
  similar: SimilarTitles[] | null;
}

interface ListingRow {
  group_key: string;
  match_by: GroupBasis['match'];
  id: string;
  media_type: string;
  title: string;
  grandparent_title: string | null;
  parent_title: string | null;
  parent_index: number | null;
  item_index: number | null;
  size: string | null;
  res_rank: number;
  seconds: number | null;
  file_path: string | null;
  edition_title: string | null;
  title_rank: number;
}

// 1080p, x265 or 5.1 in a title: numbers that don't tell one title from another
const RELEASE_NUMBERS = String.raw`\m(${NUMBERED_RELEASE_WORD}|[257]\.[01]|3d)\M`;
// 12.04.2019, turned around to compare with 2019-04-12
const DAY_FIRST_DATE = String.raw`\m([0-3]\d)[-._/ ]([01]\d)[-._/ ]((19|20)\d\d)\M`;
// 20,000, and not 2014.720p
const THOUSANDS_MARK = String.raw`(?<=\m\d{1,3})[.,](?=\d{3}(?![\dpi]))`;

/** Bytes and kbps give the length; some servers leave the bitrate out */
export const secondsSql = (size: SQL, bitrate: SQL): SQL =>
  sql`${size} * 8.0 / 1000 / NULLIF(${bitrate}, 0)`;

/** Shows by season and episode, artists by album and track, for an item `li` and its media `m` */
const sortTitleSql = sql`CASE
  WHEN li.media_type IN ('episode', 'track') THEN concat_ws(' ', lower(li.grandparent_title),
    CASE WHEN li.media_type = 'track' THEN lower(li.parent_title) END,
    lpad(li.parent_index::text, 5, '0'), lpad(li.item_index::text, 5, '0'))
  ELSE COALESCE(m.sort_title, lower(li.title)) END`;

/**
 * media_type is folded into the id key so a show and an episode sharing
 * a TVDB id cannot collapse, and an episode's season and episode number
 * are folded in so a foreign id on one episode cannot pair it with
 * another. A track's mbid is read from its media row's match key, the
 * one place sync keeps it.
 */
function itemsSqlOf(serverIds: string[] | undefined): SQL {
  return sql`
      scoped AS (
        SELECT id, server_id, media_type, title, grandparent_title, parent_title, year,
               imdb_id, tmdb_id, tvdb_id, file_size, video_resolution,
               CASE
                 WHEN media_type = 'episode' AND parent_index IS NOT NULL AND item_index IS NOT NULL
                   THEN ':s' || parent_index || 'e' || item_index
                 WHEN media_type = 'track' AND item_index IS NOT NULL
                   THEN ':t' || item_index
                 ELSE ''
               END AS position_key,
               CASE WHEN media_type = 'track' THEN lower(grandparent_title) ELSE '' END AS artist_key,
               CASE WHEN media_type = 'track' THEN (
                 SELECT substring(m.match_key FROM 12) FROM media m
                 WHERE m.id = library_items.media_id AND m.match_key LIKE 'track:mbid:%'
               ) END AS mbid
        FROM library_items
        WHERE removed_at IS NULL
          AND media_type NOT IN ('season', 'album')
          ${buildMultiServerFragment(serverIds)}
      ),
      no_id AS (
        SELECT * FROM scoped WHERE imdb_id IS NULL AND tmdb_id IS NULL AND tvdb_id IS NULL AND mbid IS NULL
      )`;
}

async function findFilmGroups(
  query: RunQuery,
  itemsSql: SQL
): Promise<{ certain: FilmGroup[]; possible: FilmGroup[] }> {
  const rows = (await query(sql`
    WITH ${itemsSql},
    films AS (
      SELECT t.media_type, t.year, lower(t.title) AS name,
             json_agg(json_build_object('id', t.id, 'minSecs', f.min_secs, 'maxSecs', f.max_secs,
                                        'sizes', f.sizes, 'paths', f.paths)
                      ORDER BY f, t.id) AS films
      FROM no_id t
      CROSS JOIN LATERAL (
        SELECT CASE WHEN bool_and(l.secs IS NOT NULL) THEN MIN(l.secs) END AS min_secs,
               CASE WHEN bool_and(l.secs IS NOT NULL) THEN MAX(l.secs) END AS max_secs,
               array_agg(v.file_size ORDER BY v.file_size) AS sizes,
               array_agg(v.file_path ORDER BY v.file_size) AS paths
        FROM library_item_versions v
        CROSS JOIN LATERAL (SELECT ${secondsSql(sql`v.file_size`, sql`v.bitrate`)} AS secs) l
        WHERE v.library_item_id = t.id AND v.removed_at IS NULL
      ) f
      WHERE t.media_type NOT IN ('episode', 'track') AND t.year IS NOT NULL
      GROUP BY t.media_type, t.year, lower(t.title)
    ),
    titles AS MATERIALIZED (
      SELECT f.*, g.*,
             row_number() OVER (ORDER BY f.media_type, f.year, f.name)::int - 1 AS place,
             regexp_replace(f.name, '[^0-9]+', '', 'g') AS digits,
             -- 'Vol. 03 Scene 12 (2021)' from 2021 gives ' 3 12 '
             regexp_replace(
               replace(' ' || btrim(regexp_replace(n.plain, '[^0-9]+', ' ', 'g')) || ' ',
                       ' ' || f.year || ' ', ' '),
               ' +(0+(?=[0-9]))?', ' ', 'g') AS numbers
      FROM films f
      CROSS JOIN LATERAL (
        SELECT regexp_replace(
                 regexp_replace(regexp_replace(f.name, ${THOUSANDS_MARK}, '', 'g'),
                                ${RELEASE_NUMBERS}, ' ', 'g'),
                 ${DAY_FIRST_DATE}, '\\3 \\2 \\1', 'g') AS plain
      ) n
      CROSS JOIN LATERAL (
        SELECT COUNT(*)::int AS trigrams, bit_or(set_bit(0::bit(256), hashtext(trgm) & 255, 1)) AS signature
        FROM unnest(show_trgm(f.name)) trgm
      ) g
      WHERE g.trigrams > 0
    ),
    years AS (
      SELECT array_agg(place ORDER BY place) AS places,
             array_agg(jsonb_build_array(name, numbers, digits) ORDER BY place) AS texts,
             array_agg(trigrams ORDER BY place) AS trigrams,
             array_agg(signature ORDER BY place) AS signatures
      FROM titles
      GROUP BY media_type, year
    ),
    similar_titles AS (
      -- similarity() on every pair of a year takes minutes in a large library. A trigram that
      -- only one title has changes at most one bit, and at 0.6 those are at most a quarter of
      -- both titles' trigrams, so every pair similarity() could accept gets through. The
      -- numbers are compared here too, or a long series leaves millions of pairs. Arrays,
      -- because a self-join turns into a nested loop over the whole library while the tables
      -- have no planner statistics. The limit is for thousands of titles that all look alike.
      SELECT a.place, b.place AS other_place, b.confidence
      FROM years y
      CROSS JOIN LATERAL unnest(y.places, y.texts, y.trigrams, y.signatures)
        WITH ORDINALITY AS a(place, texts, trigrams, signature, n)
      CROSS JOIN LATERAL (
        SELECT other.place, ROUND(s.score * 100)::int AS confidence
        FROM (
          SELECT unnest(y.places[a.n + 1:]) AS place, unnest(y.texts[a.n + 1:]) AS texts,
                 unnest(y.trigrams[a.n + 1:]) AS trigrams,
                 unnest(y.signatures[a.n + 1:]) AS signature
        ) other
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN 4 * bit_count(a.signature # other.signature) <= a.trigrams + other.trigrams
              AND (a.texts ->> 1 LIKE '%' || (other.texts ->> 1) || '%'
                   OR other.texts ->> 1 LIKE '%' || (a.texts ->> 1) || '%'
                   OR a.texts ->> 2 = other.texts ->> 2)
              THEN similarity(a.texts ->> 0, other.texts ->> 0)
          END AS score
        ) s
        WHERE s.score >= 0.6
        ORDER BY s.score DESC, other.place
        LIMIT 20
      ) b
    )
    SELECT
      (SELECT json_agg(json_build_object('name', name, 'mediaType', media_type, 'year', year, 'numbers', numbers,
                                         'digits', digits, 'films', films) ORDER BY place) FROM titles) AS titles,
      (SELECT json_agg(json_build_array(place, other_place, confidence)
                       ORDER BY place, other_place)
       FROM similar_titles) AS similar
  `)) as FilmTitlesRow[];
  return groupFilms(rows[0]?.titles ?? [], rows[0]?.similar ?? []);
}

/** One row per film of the groups */
function filmGroupsSql(groups: FilmGroup[]): SQL {
  const films = groups.flatMap(({ ids, ...group }) => ids.map((id) => ({ id, ...group })));
  return sql`SELECT * FROM unnest(${sql.param(films.map((film) => film.id))}::uuid[],
                           ${sql.param(films.map((film) => film.key))}::text[])
               AS f(item_id, fuzzy_key)`;
}

/** The files of every group that has two different ones, group by group */
async function findListings(
  query: RunQuery,
  serverIds: string[] | undefined
): Promise<ListingRow[]> {
  const itemsSql = itemsSqlOf(serverIds);
  const films = await findFilmGroups(query, itemsSql);
  const possible = films.possible.filter(({ confidence }) => confidence >= LEAST_CONFIDENCE);
  return (await query(sql`
    WITH ${itemsSql},
    fuzzy_pairs AS (
      SELECT a.id AS a_id, b.id AS b_id,
             'fuzzy:' || lower(left(COALESCE(a.grandparent_title, ''), 50)) || ':'
               || lower(left(COALESCE(a.parent_title, ''), 50)) || ':'
               || lower(left(a.title, 50)) || a.position_key AS fuzzy_key,
             ROUND(similarity(a.title, b.title) * 100)::int AS confidence
      FROM no_id a
      JOIN no_id b ON a.id < b.id
        AND a.media_type = b.media_type
        AND (a.media_type = 'track' OR a.year = b.year)
        AND a.position_key = b.position_key
        AND a.artist_key = b.artist_key
      WHERE a.media_type IN ('episode', 'track') AND b.media_type IN ('episode', 'track')
        AND similarity(a.title, b.title) >= 0.6
        -- generic episode titles (Pilot, Finale) recur across shows
        AND (a.media_type <> 'episode'
             OR similarity(a.grandparent_title, b.grandparent_title) >= 0.6)
        -- a standard and a deluxe edition are one album; Intro on two albums is not.
        -- word_similarity scores Parklife inside Parklife (Deluxe Edition) at 1, similarity at 0.375
        AND (a.media_type <> 'track'
             OR GREATEST(word_similarity(a.parent_title, b.parent_title),
                         word_similarity(b.parent_title, a.parent_title)) >= 0.8)
    ),
    fuzzy_keys AS (
      SELECT item_id, MIN(fuzzy_key) AS fuzzy_key, MAX(confidence) AS confidence
      FROM (
        SELECT a_id AS item_id, fuzzy_key, confidence FROM fuzzy_pairs
        UNION ALL
        SELECT b_id, fuzzy_key, confidence FROM fuzzy_pairs
      ) fp
      GROUP BY item_id
    ),
    position_names AS (
      -- Episodes and tracks of one group are one title where show or album are equal too.
      -- Without a number they have nothing but their name, so they stay on their own.
      SELECT k.*, k.fuzzy_key || ':' || md5(concat_ws(':', lower(n.title), lower(n.grandparent_title),
               CASE WHEN n.media_type = 'track' THEN lower(n.parent_title) END,
               CASE WHEN n.position_key = '' THEN n.id::text END)) AS name_key
      FROM fuzzy_keys k JOIN no_id n ON n.id = k.item_id
    ),
    equal_names AS (
      SELECT item_id, name_key AS fuzzy_key FROM position_names
      UNION ALL ${filmGroupsSql(films.certain)}
    ),
    similar_names AS (
      SELECT item_id, fuzzy_key FROM (
        SELECT item_id, 'similar:' || fuzzy_key AS fuzzy_key,
               MAX(confidence) OVER same_key AS confidence,
               MIN(name_key) OVER same_key < MAX(name_key) OVER same_key AS has_names
        FROM position_names
        WINDOW same_key AS (PARTITION BY fuzzy_key)
      ) p WHERE has_names AND confidence >= ${LEAST_CONFIDENCE}
      UNION ALL ${filmGroupsSql(possible)}
    ),
    membership AS (
      SELECT id, media_type, file_size, video_resolution,
        CASE
          WHEN imdb_id IS NOT NULL THEN 'imdb:' || media_type || ':' || imdb_id || position_key
          WHEN tmdb_id IS NOT NULL THEN 'tmdb:' || media_type || ':' || tmdb_id::text || position_key
          WHEN tvdb_id IS NOT NULL THEN 'tvdb:' || media_type || ':' || tvdb_id::text || position_key
          ELSE 'mbid:' || mbid
        END AS group_key,
        CASE WHEN COALESCE(imdb_id, tmdb_id::text, tvdb_id::text) IS NULL THEN 'recording' ELSE 'id' END AS match_by
      FROM scoped
      WHERE imdb_id IS NOT NULL OR tmdb_id IS NOT NULL OR tvdb_id IS NOT NULL OR mbid IS NOT NULL
      UNION ALL
      SELECT n.id, n.media_type, n.file_size, n.video_resolution,
        COALESCE(e.fuzzy_key, 'version:' || n.id::text), 'name'
      FROM no_id n
      LEFT JOIN equal_names e ON e.item_id = n.id
      UNION ALL
      SELECT n.id, n.media_type, n.file_size, n.video_resolution,
        s.fuzzy_key, 'similar'
      FROM similar_names s
      JOIN no_id n ON n.id = s.item_id
    ),
    listings AS (
      -- One row per (item, physical listing). Items with no version
      -- rows fall back to their flat rollup columns; versions carrying
      -- NULL sizes keep the NULL.
      SELECT m.*, v.id AS version_id,
        CASE WHEN v.id IS NULL THEN m.file_size ELSE v.file_size END AS size,
        ${resolutionRankSql(
          'CASE WHEN v.id IS NULL THEN m.video_resolution ELSE v.video_resolution END'
        )} AS res_rank
      FROM membership m
      LEFT JOIN library_item_versions v ON v.library_item_id = m.id AND v.removed_at IS NULL
    )
    SELECT f.group_key, f.match_by, f.id, f.media_type, li.title, li.grandparent_title,
           li.parent_title, li.parent_index, li.item_index, f.size::text AS size, f.res_rank,
           (${secondsSql(sql`v.file_size`, sql`v.bitrate`)})::float8 AS seconds, v.file_path, v.edition_title,
           row_number() OVER (ORDER BY ${sortTitleSql}, f.id)::int AS title_rank
    FROM (
      SELECT listings.*, MIN(size) OVER same_group AS smallest, MAX(size) OVER same_group AS largest
      FROM listings
      WINDOW same_group AS (PARTITION BY group_key)
    ) f
    JOIN library_items li ON li.id = f.id
    LEFT JOIN media m ON m.id = li.media_id
    LEFT JOIN library_item_versions v ON v.id = f.version_id
    -- One size is one file, whatever each server says about it, and one file is no duplicate
    WHERE f.smallest < f.largest
  `)) as ListingRow[];
}

function toListing(row: ListingRow): Listing {
  return {
    itemId: row.id,
    mediaType: row.media_type,
    title: row.title,
    grandparentTitle: row.grandparent_title,
    parentTitle: row.parent_title,
    parentIndex: row.parent_index,
    itemIndex: row.item_index,
    size: row.size === null ? null : Number(row.size),
    resolutionRank: row.res_rank,
    seconds: row.seconds,
    path: row.file_path,
    serverEdition: row.edition_title,
  };
}

/** The items of a version group's 4K file, null where one of them has a lower file too */
function uhdItemsOf(listings: Listing[]): string[] | null {
  const uhdSizes = new Set(listings.filter((l) => isUhd(l.resolutionRank)).map((l) => l.size));
  const itemsOf = (wanted: boolean) =>
    new Set(listings.filter((l) => uhdSizes.has(l.size) === wanted).map((l) => l.itemId));
  const uhd = itemsOf(true);
  return uhd.isDisjointFrom(itemsOf(false)) ? [...uhd] : null;
}

/**
 * Counted plays of each item, by the key its server plays it under. Null where plays of the same
 * title are under a removed item: they may be of this file or of another.
 */
async function countPlays(
  query: RunQuery,
  itemIds: string[],
  serverIds: string[] | undefined
): Promise<Map<string, number | null>> {
  if (itemIds.length === 0) return new Map();
  const rows = (await query(sql`
    WITH items AS (
      SELECT id, server_id, rating_key, media_id FROM library_items WHERE id = ANY(${sql.param(itemIds)}::uuid[])
    ),
    keys AS (
      SELECT *, false AS removed FROM items
      UNION ALL
      SELECT i.id, r.server_id, r.rating_key, r.media_id, true
      FROM items i
      JOIN library_items r ON r.server_id = i.server_id AND r.media_id = i.media_id
        AND r.removed_at IS NOT NULL
    )
    SELECT k.id, CASE WHEN NOT bool_or(k.removed) THEN ${playCountSql('s')}::int END AS plays
    FROM keys k
    JOIN servers ON servers.id = k.server_id
    JOIN (
      -- OFFSET 0 keeps the planner from looking up every item in every chunk
      SELECT id, reference_id, server_id, rating_key, media_id FROM sessions
      WHERE rating_key IS NOT NULL AND ${countedSessionSql()} ${buildMultiServerFragment(serverIds)}
      OFFSET 0
    ) s ON s.server_id = k.server_id AND s.rating_key = k.rating_key
    -- A rebuilt Plex database hands its keys out afresh
    WHERE s.media_id IS NULL OR s.media_id = k.media_id
      OR servers.type <> ALL(${keyReusingServerTypesSql()})
      OR (SELECT COALESCE(merged_into_id, id) FROM media WHERE id = s.media_id)
         = (SELECT COALESCE(merged_into_id, id) FROM media WHERE id = k.media_id)
    GROUP BY k.id
  `)) as { id: string; plays: number | null }[];
  return new Map(rows.map((row) => [row.id, row.plays]));
}

/** Null unless every item's plays are known */
function sumPlays(plays: (number | null | undefined)[] | undefined): number | null {
  if (!plays || plays.includes(null)) return null;
  return plays.reduce<number>((sum, count) => sum + (count ?? 0), 0);
}

export async function findDuplicates(
  query: RunQuery,
  serverIds: string[] | undefined
): Promise<DuplicateList> {
  const pause = createPause();
  const rowsOf = new Map<string, ListingRow[]>();
  for (const row of await findListings(query, serverIds)) {
    await pause();
    const rows = rowsOf.get(row.group_key);
    if (rows) rows.push(row);
    else rowsOf.set(row.group_key, [row]);
  }

  const groups: DuplicateList['groups'] = { duplicate: [], possible: [], version: [] };
  const uhdItems = new Map<SavedGroup, string[]>();
  for (const [key, rows] of rowsOf) {
    await pause();
    const [first] = rows;
    if (!first) continue;
    const listings = rows.map(toListing);
    const { kind, doubt, ...math } = judgeGroup({ match: first.match_by, listings });
    const group: SavedGroup = [
      key,
      [...new Set(rows.map((row) => row.id))].sort(),
      math.totalBytes,
      math.savingsBytes,
      doubt,
      math.countedSizes,
      kind === 'version' && math.uhdBytes > 0 ? math.uhdBytes : null,
      null,
      Math.min(...rows.map((row) => row.title_rank)),
    ];
    groups[kind].push(group);
    const items = group[6] === null ? null : uhdItemsOf(listings);
    if (items) uhdItems.set(group, items);
  }

  const plays = await countPlays(query, [...uhdItems.values()].flat(), serverIds);
  for (const [group, items] of uhdItems) group[7] = sumPlays(items.map((id) => plays.get(id)));
  const { duplicate, possible, version } = groups;
  return {
    groups,
    summary: {
      groupsByKind: {
        duplicate: duplicate.length,
        possible: possible.length,
        version: version.length,
      },
      totalGroups: duplicate.length,
      totalPotentialSavingsBytes: duplicate.reduce((sum, [, , , bytes]) => sum + bytes, 0),
    },
  };
}
