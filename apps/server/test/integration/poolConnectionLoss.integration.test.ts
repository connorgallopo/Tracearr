import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { createRawPgClient, db } from '../../src/db/client.js';

describe('a pooled connection that is lost inside a transaction', () => {
  afterEach(() => void vi.restoreAllMocks());

  it('fails that transaction and leaves the process and the pool alone', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const crashed = vi.fn();
    process.on('uncaughtException', crashed);
    const other = createRawPgClient('test');
    await other.connect();

    const lost = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await other.query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]);
      await vi.waitFor(() => expect(logged).toHaveBeenCalled(), 5000);
      await tx.execute(sql`SELECT 1`);
    });

    await expect(lost).rejects.toThrow();
    expect((await db.execute<{ one: number }>(sql`SELECT 1 AS one`)).rows).toEqual([{ one: 1 }]);
    expect(crashed).not.toHaveBeenCalled();
    process.off('uncaughtException', crashed);
    await other.end();
  });
});

it('does not sort all rows before counting distinct values, on any server that would', async () => {
  const { rows } = await db.execute<{ setting: string }>(sql`
    SELECT setting FROM pg_settings WHERE name = 'enable_presorted_aggregate' AND setting <> 'off'
  `);
  expect(rows).toEqual([]);
});
