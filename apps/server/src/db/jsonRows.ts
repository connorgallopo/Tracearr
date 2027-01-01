import { getTableColumns, is, sql, SQL, type InferInsertModel } from 'drizzle-orm';
import {
  PgJsonb,
  type PgColumn,
  type PgInsertBase,
  type PgInsertValue,
  type PgTable,
} from 'drizzle-orm/pg-core';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { db } from './client.js';

/**
 * Rows sent to the database as one JSON value. Drizzle's values() makes an object and a numbered
 * parameter of every single value, which costs more than everything else a write of a full page
 * does. Names and types come from the table, so a new column is sent without a change here.
 */

// jsonb holds 256 MB, and a list of small numbers takes several times the space of its text.
// Longer rows go to values(), where each value has a gigabyte of its own.
const MAX_JSON_LENGTH = 16 * 1024 * 1024;

/** Lists the columns of a row to fill from their default, which null would not be told from */
const UNSET = '$unset';

type JsonRecord = Record<string, unknown>;

/** Turns a value into what the driver would send as text, for the column to read the same way. */
function encoderOf(column: PgColumn): (value: unknown) => unknown {
  if (is(column, PgJsonb)) return (value) => value;
  return (value) => {
    const sent: unknown = column.mapToDriverValue(value);
    // JSON turns NaN and Infinity into null
    if (typeof sent === 'number' && !Number.isFinite(sent)) return String(sent);
    if (typeof sent === 'object') throw new Error(`${column.name} has no form to send as JSON`);
    return sent;
  };
}

/** Null is left out of a record: a column without a key reads as null. */
function toRecords(columns: [string, PgColumn][], rows: readonly object[]): JsonRecord[] {
  const encoders = columns.map(([key, column]) => [key, encoderOf(column)] as const);
  return (rows as readonly JsonRecord[]).map((row) => {
    const record: JsonRecord = {};
    for (const [key, encode] of encoders) {
      const value = row[key];
      if (value !== undefined && value !== null) record[key] = encode(value);
    }
    return record;
  });
}

function recordset(columns: [string, PgColumn][], json: string, alias: string): SQL {
  const definitions = columns.map(
    ([key, column]) => sql`${sql.identifier(key)} ${sql.raw(column.getSQLType())}`
  );
  definitions.push(sql`${sql.identifier(UNSET)} jsonb`);
  return sql`jsonb_to_recordset(${json}::jsonb) AS ${sql.identifier(alias)}(${sql.join(definitions, sql`, `)})`;
}

/** The rows as a FROM item whose columns are named by the table's property names */
export function jsonRecordset<T extends PgTable>(
  table: T,
  keys: readonly (keyof InferInsertModel<T> & string)[],
  rows: readonly object[],
  alias: string
): SQL {
  const all = getTableColumns(table) as Record<string, PgColumn>;
  const columns = Object.entries(all).filter(([key]) => (keys as readonly string[]).includes(key));
  return recordset(columns, JSON.stringify(toRecords(columns, rows)), alias);
}

function defaultOf(column: PgColumn): SQL {
  if (column.default === undefined) return sql`NULL`;
  if (is(column.default, SQL)) return column.default;
  return sql`${sql.param(column.default, column)}::${sql.raw(column.getSQLType())}`;
}

/** The records as a JSON array, or null when they are too long for jsonb */
function toJson(records: JsonRecord[]): string | null {
  const parts: string[] = [];
  let length = 0;
  for (const record of records) {
    const part = JSON.stringify(record);
    length += part.length;
    if (length > MAX_JSON_LENGTH) return null;
    parts.push(part);
  }
  return `[${parts.join(',')}]`;
}

/** insert(table).values(rows) as one parameter: undefined takes the default, null stays null. */
export function insertRows<T extends PgTable>(
  tx: Pick<typeof db, 'insert'>,
  table: T,
  rows: InferInsertModel<T>[]
): PgInsertBase<T, NodePgQueryResultHKT> {
  const columns = Object.entries(getTableColumns(table) as Record<string, PgColumn>);
  const records = toRecords(columns, rows);

  const selected = columns.map(([key, column]) => {
    const value = sql`r.${sql.identifier(key)}`;
    if (!column.hasDefault) return value;
    const unset = records.filter((_, i) => (rows[i] as JsonRecord)[key] === undefined);
    if (unset.length === 0) return value;
    if (unset.length === records.length) return defaultOf(column);
    for (const record of unset) ((record[UNSET] ??= []) as string[]).push(key);
    return sql`CASE WHEN r.${sql.identifier(UNSET)} ? ${key} THEN ${defaultOf(column)} ELSE ${value} END`;
  });

  const json = toJson(records);
  if (json === null) return tx.insert(table).values(rows as PgInsertValue<T>[]);
  return tx
    .insert(table)
    .select(sql`SELECT ${sql.join(selected, sql`, `)} FROM ${recordset(columns, json, 'r')}`);
}
