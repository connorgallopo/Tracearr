import { and, eq, getTableName, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { libraryItems } from '../../db/schema.js';

type ItemRow = typeof libraryItems.$inferInsert;

/**
 * Columns of an item that come from its server. A stored row that matches in all of them is left
 * alone: a full scan reads every item, and writing the ones that did not change means dead tuples,
 * WAL and index churn for the whole library. Not here: version_count, which moves with
 * versions_fingerprint, and dominant_color, which moves with thumb_path.
 */
const SERVER_COLUMNS = [
  'libraryId',
  'title',
  'mediaType',
  'year',
  'imdbId',
  'tmdbId',
  'tvdbId',
  'plexGuid',
  'videoResolution',
  'videoCodec',
  'videoDynamicRange',
  'audioCodec',
  'audioChannels',
  'fileSize',
  'versionsFingerprint',
  'filePath',
  'grandparentTitle',
  'grandparentRatingKey',
  'parentTitle',
  'parentRatingKey',
  'parentIndex',
  'itemIndex',
  'mediaId',
  'genres',
  'thumbPath',
  'createdAt',
] as const satisfies (keyof ItemRow)[];

type ServerColumn = (typeof SERVER_COLUMNS)[number];

/** A stored row to write again: it differs from the incoming one, or was removed and is back. */
function outdated(incoming: (column: ServerColumn) => SQL): SQL | undefined {
  return or(
    ...SERVER_COLUMNS.map(
      (column) => sql`${libraryItems[column]} IS DISTINCT FROM ${incoming(column)}`
    ),
    isNotNull(libraryItems.removedAt)
  );
}

const excluded = (column: ServerColumn) =>
  sql`excluded.${sql.identifier(libraryItems[column].name)}`;

/** The server's columns as an upsert's conflict update takes them over */
export const fromExcluded = Object.fromEntries(
  SERVER_COLUMNS.map((column) => [column, excluded(column)])
) as Record<ServerColumn, SQL>;

export const outdatedByExcluded = outdated(excluded);

const incomingColumn = (column: ServerColumn | 'ratingKey') =>
  sql`incoming.${sql.identifier(column)}`;

const incomingColumns = sql.join(
  (['ratingKey', ...SERVER_COLUMNS] as const).map(
    (column) => sql`${sql.identifier(column)} ${sql.raw(libraryItems[column].getSQLType())}`
  ),
  sql`, `
);

/**
 * Which of the rows are new or outdated in the database. The page goes over as one JSON value, for
 * a fraction of what an upsert of rows that turn out the same costs both sides.
 */
export async function ratingKeysToWrite(
  serverId: string,
  rows: Pick<ItemRow, 'ratingKey' | ServerColumn>[]
): Promise<Set<string>> {
  const result = await db.execute(sql`
    SELECT ${incomingColumn('ratingKey')} AS rating_key
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS incoming(${incomingColumns})
    LEFT JOIN ${sql.identifier(getTableName(libraryItems))}
      ON ${and(eq(libraryItems.serverId, serverId), eq(libraryItems.ratingKey, incomingColumn('ratingKey')))}
    WHERE ${or(isNull(libraryItems.id), outdated(incomingColumn))}
  `);
  return new Set((result.rows as { rating_key: string }[]).map((row) => row.rating_key));
}
