import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { insertRows } from '../jsonRows.js';
import * as schema from '../schema.js';

const db = drizzle.mock({ schema });

const version = (overrides: Partial<typeof schema.libraryItemVersions.$inferInsert> = {}) => ({
  libraryItemId: '00000000-0000-4000-8000-000000000001',
  serverVersionKey: 'key',
  ...overrides,
});

describe('insertRows', () => {
  it('sends the rows as one parameter', () => {
    const { params } = insertRows(db, schema.libraryItemVersions, [version(), version()]).toSQL();

    expect(params.filter((param) => String(param).startsWith('['))).toHaveLength(1);
    expect(params.length).toBeLessThan(5);
  });

  it('leaves rows too long for jsonb to values()', () => {
    const long = version({ filePath: 'x'.repeat(17 * 1024 * 1024) });

    const { sql } = insertRows(db, schema.libraryItemVersions, [long]).toSQL();

    expect(sql).toContain(' values (');
  });
});
