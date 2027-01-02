/**
 * How TimescaleDB packs old plays. It stores up to a thousand rows as one, and only rows with the
 * same segment go together.
 *
 * The segment is the server: one account has too few plays in a chunk to fill a row, which made
 * packed plays take more space than unpacked ones. Within a server they are sorted by account, so
 * that changing all plays of one account unpacks the rows that hold them and not the whole chunk.
 */

import { sql, type SQL } from 'drizzle-orm';
import { db } from './client.js';

const SEGMENT_BY = ['server_id'];
const ORDER_BY = ['server_user_id', 'started_at DESC', 'id'];

/** Blocks nobody for longer than this, and gives up before a deadlock is looked for after a second */
const LOCK_TIMEOUT = '500ms';

/** What an index without entries takes at most */
const EMPTY_INDEX_BYTES = 2 * 8192;

/** Whether settings, as TimescaleDB lists them for a hypertable or a chunk, are these */
const packedByServer = (segmentby: SQL, orderby: SQL): SQL =>
  sql`(${segmentby} = ${SEGMENT_BY.join(',')} AND ${orderby} = ${ORDER_BY.join(',')})`;

export async function newPlaysPackByServer(): Promise<boolean> {
  const { rows } = await db.execute<{ current: boolean | null }>(sql`
    SELECT ${packedByServer(
      sql`string_agg(attname, ',' ORDER BY segmentby_column_index)
        FILTER (WHERE segmentby_column_index IS NOT NULL)`,
      sql`string_agg(attname || CASE WHEN orderby_asc THEN '' ELSE ' DESC' END, ','
        ORDER BY orderby_column_index) FILTER (WHERE orderby_column_index IS NOT NULL)`
    )} AS current
    FROM timescaledb_information.compression_settings
    WHERE hypertable_name = 'sessions'
  `);
  return rows[0]?.current === true;
}

/**
 * For chunks packed from now on; the ones that are packed stay as they are and readable. The order
 * is given because TimescaleDB would pick more columns for it than an index can have.
 */
export async function packNewPlaysByServer(): Promise<void> {
  await db.execute(
    sql.raw(`
      ALTER TABLE sessions SET (
        timescaledb.compress,
        timescaledb.compress_segmentby = '${SEGMENT_BY.join(', ')}',
        timescaledb.compress_orderby = '${ORDER_BY.join(', ')}'
      )
    `)
  );
}

export interface PackedChunks {
  /** Chunks that are still packed the old way, newest first */
  toRepack: string[];
  /** All packed chunks */
  total: number;
  /** What the largest of toRepack takes unpacked, with its indexes */
  largestBytes: number;
}

/** An owner's own database can have a TimescaleDB from before it says how each chunk is packed */
export async function knowsPackedChunks(): Promise<boolean> {
  const { rows } = await db.execute<{ known: boolean }>(sql`
    SELECT to_regclass('timescaledb_information.chunk_compression_settings') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM pg_attribute WHERE attname = 'compress_relid'
          AND attrelid = to_regclass('_timescaledb_catalog.compression_settings')
      ) AS known
  `);
  return rows[0]?.known === true;
}

export async function packedSessionChunks(): Promise<PackedChunks> {
  const { rows } = await db.execute<{ chunk: string; current: boolean; bytes: string | null }>(sql`
    SELECT format('%I.%I', c.chunk_schema, c.chunk_name) AS chunk,
      COALESCE(${packedByServer(sql`s.segmentby`, sql`s.orderby`)}, false) AS current,
      b.before_compression_total_bytes AS bytes
    FROM timescaledb_information.chunks c
    LEFT JOIN timescaledb_information.chunk_compression_settings s
      ON s.chunk = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
    LEFT JOIN chunk_compression_stats('sessions') b
      ON b.chunk_schema = c.chunk_schema AND b.chunk_name = c.chunk_name
    WHERE c.hypertable_name = 'sessions' AND c.is_compressed
    ORDER BY c.range_end DESC
  `);
  const old = rows.filter((row) => !row.current);
  return {
    toRepack: old.map((row) => row.chunk),
    total: rows.length,
    largestBytes: Math.max(0, ...old.map((row) => Number(row.bytes ?? 0))),
  };
}

async function onChunk(call: SQL): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
    await tx.execute(call);
  });
}

/**
 * Two transactions, because in one the chunk would be locked for reads from the end of the first
 * step on. In between it is whole and unpacked, and the policy packs it should nobody else.
 */
export const unpackSessionChunk = (chunk: string): Promise<void> =>
  onChunk(sql`SELECT decompress_chunk(${chunk}::regclass, if_compressed => true)`);

/**
 * Gives the planner its numbers about chunks that were packed since. Postgres does that by itself
 * only from 50 rows on, and a packed chunk has fewer.
 */
export async function analyzePackedSessionChunks(): Promise<void> {
  const { rows } = await db.execute<{ packed: string }>(sql`
    SELECT format('%I.%I', n.nspname, p.relname) AS packed
    FROM timescaledb_information.chunks c
    JOIN _timescaledb_catalog.compression_settings s
      ON s.relid = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
    JOIN pg_class p ON p.oid = s.compress_relid
    JOIN pg_namespace n ON n.oid = p.relnamespace
    WHERE c.hypertable_name = 'sessions' AND c.is_compressed AND p.reltuples < 0
  `);
  for (const { packed } of rows) await onChunk(sql.raw(`ANALYZE ${packed}`));
}

/**
 * A write to packed plays unpacks some, and packing those again empties the chunk but leaves its
 * indexes as large as they grew. Rebuilding them takes milliseconds, as there is nothing in them.
 * A chunk counts as empty once autovacuum has been there.
 */
export async function shrinkPackedSessionChunks(): Promise<void> {
  const { rows } = await db.execute<{ chunk: string }>(sql`
    SELECT format('%I.%I', c.chunk_schema, c.chunk_name) AS chunk
    FROM timescaledb_information.chunks c,
      LATERAL (SELECT format('%I.%I', c.chunk_schema, c.chunk_name)::regclass AS oid) t
    WHERE c.hypertable_name = 'sessions' AND c.is_compressed AND pg_relation_size(t.oid) = 0
      AND pg_indexes_size(t.oid) > ${EMPTY_INDEX_BYTES}::int
        * (SELECT count(*) FROM pg_index WHERE indrelid = t.oid)
  `);
  for (const { chunk } of rows) await onChunk(sql.raw(`REINDEX TABLE ${chunk}`));
}

/** Also packs what a write left unpacked in a packed chunk, beside the rest of it */
export const packSessionChunk = (chunk: string): Promise<void> =>
  onChunk(sql`SELECT compress_chunk(${chunk}::regclass, if_not_compressed => true)`);
