/**
 * Rows sent as one JSON value store what Drizzle's values() stores, in every column of the tables
 * written that way, on real Postgres.
 *
 * Run with: pnpm --filter @tracearr/server test:integration jsonRows
 */

import { describe, expect, it } from 'vitest';
import { getTableColumns, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../../src/db/client.js';
import { insertRows } from '../../src/db/jsonRows.js';
import { libraryItems, libraryItemVersions, sessions } from '../../src/db/schema.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Values of each column type that a trip through JSON could change */
function samplesOf(type: string): unknown[] {
  const length = Number(/^varchar\((\d+)\)$/.exec(type)?.[1]);
  if (length) return ['', 'é'.repeat(length), '\\"{},'.slice(0, length), 'null'];
  switch (type) {
    case 'uuid':
      return [uuid(1), uuid(2).toUpperCase()];
    case 'text':
      return ['', '😀 \u0001\t\\u0041 "x" {a,b}', 'true', 'x'.repeat(100_000)];
    case 'text[]':
      return [[], ['', 'NULL', 'a,b', '{"c"}', "back\\slash 'q'", '😀'], ['one']];
    case 'integer':
      return [0, -1, 2147483647];
    case 'bigint':
      return [0, Number.MAX_SAFE_INTEGER, -(2 ** 60)];
    case 'real':
      return [0.1, -73.935242, 1e-7, 3.4e38, NaN, -Infinity];
    case 'boolean':
      return [true, false];
    case 'timestamp with time zone':
      return [new Date(0), new Date('2026-03-29T01:59:59.999Z'), new Date('0099-01-01T00:00:00Z')];
    case 'jsonb':
      return [{}, [], ['a', null, 1.5], 'text', { list: [{ n: 1e21, u: undefined, z: null }] }, 7];
    default:
      throw new Error(`No sample for a column of type ${type}`);
  }
}

/** Every column in turn with a value, unset, or null where it may be; `marker` tells rows apart. */
function rowsOf(table: PgTable, marker: string): Record<string, unknown>[] {
  const columns = Object.entries(getTableColumns(table) as Record<string, PgColumn>);
  return Array.from({ length: 24 }, (_, i) => {
    const row: Record<string, unknown> = {};
    for (const [at, [key, column]] of columns.entries()) {
      const samples = samplesOf(column.getSQLType());
      row[key] = samples[i % samples.length];
      const optional = column.hasDefault || !column.notNull;
      if (optional && (i + at) % 5 === 0) row[key] = undefined;
      if (!column.notNull && (i + at) % 5 === 1) row[key] = null;
    }
    return { ...row, id: i % 5 === 0 ? undefined : uuid(i), [marker]: `row-${i}` };
  });
}

const ROLLBACK = new Error('rollback');

describe('insertRows', () => {
  it.each([
    ['library_items', libraryItems, 'ratingKey'],
    ['library_item_versions', libraryItemVersions, 'serverVersionKey'],
    ['sessions', sessions, 'sessionKey'],
  ] as const)('stores in %s what values() stores', async (_name, table: PgTable, marker) => {
    const rows = rowsOf(table, marker);
    const markerColumn = (getTableColumns(table) as Record<string, PgColumn>)[marker]!;
    const stored: Record<string, unknown>[][] = [];

    const both = db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`SET LOCAL TimeZone = 'Asia/Kolkata'`);
      const writes = [
        () => tx.insert(table).values(rows as never[]),
        () => insertRows(tx, table, rows as never[]),
      ];
      for (const write of writes) {
        await write();
        const result = await tx.execute(
          sql`DELETE FROM ${table} RETURNING ${markerColumn} AS marker, to_jsonb(${table}.*) AS row`
        );
        const found = result.rows as { marker: string; row: Record<string, unknown> }[];
        stored.push(
          found
            .toSorted((a, b) => a.marker.localeCompare(b.marker))
            .map(({ marker: key, row }) =>
              // A generated id is a new one each time
              Number(key.slice(4)) % 5 === 0 ? { ...row, id: null } : row
            )
        );
      }
      throw ROLLBACK;
    });
    await expect(both).rejects.toBe(ROLLBACK);

    expect(stored[0]).toHaveLength(rows.length);
    expect(stored[1]).toEqual(stored[0]);
  });
});
