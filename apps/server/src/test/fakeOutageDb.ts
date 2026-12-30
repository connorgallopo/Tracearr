/**
 * server_outages and monitor_runs in memory, behind the few db calls the outage recorder makes,
 * so a test can restart the recorder and still find what it wrote.
 */

import type { SQL } from 'drizzle-orm';
import { monitorRuns, serverOutages } from '../db/schema.js';
import { renderSql } from './helpers.js';

type OutageRow = typeof serverOutages.$inferSelect;
type RunRow = typeof monitorRuns.$inferSelect;

export function fakeOutageDb() {
  const outages: OutageRow[] = [];
  const runs: RunRow[] = [];
  /** losingAnswers: the statement is carried out and the connection drops before its answer. */
  const state = { failing: false, losingAnswers: false };

  const answer = async <T>(read: () => T): Promise<T> => {
    const lost = () => new Error('connection terminated');
    if (state.failing) throw lost();
    const result = read();
    if (state.losingAnswers) throw lost();
    return result;
  };

  /**
   * Every condition the recorder uses is "still open", or ended at a given time, narrowed by a row
   * or server id or not.
   */
  const matching = (condition: SQL) => {
    const { sql, params } = renderSql(condition);
    const byId = sql.includes('.id = ') || sql.includes('server_id');
    return outages.filter(
      (row) =>
        (row.endedAt === null || params.includes(row.endedAt.toISOString())) &&
        (!byId || params.includes(row.id) || params.includes(row.serverId))
    );
  };

  /** Runs other than the given ones that were alive after a given time. */
  const laterRuns = (condition: SQL) => {
    const { params } = renderSql(condition);
    const [after] = params.filter((param) => /^\d{4}-\d\d-\d\dT/.test(String(param)));
    return runs.filter(
      (row) => !params.includes(row.id) && row.lastAliveAt.toISOString() > String(after)
    );
  };

  return {
    outages,
    runs,
    state,
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: SQL) =>
            answer(() => (table === monitorRuns ? laterRuns(condition) : matching(condition))),
        }),
      }),
      insert: (table: unknown) => ({
        values: (values: Partial<OutageRow> & RunRow) => ({
          onConflictDoUpdate: ({ set }: { set: Partial<RunRow> }) =>
            answer(() => {
              if (table !== monitorRuns) throw new Error('unexpected upsert');
              const existing = runs.find((row) => row.id === values.id);
              if (existing) Object.assign(existing, set);
              else runs.push({ ...values });
            }),
          onConflictDoNothing: () => ({
            returning: () =>
              answer(() => {
                if (table !== serverOutages) throw new Error('unexpected insert');
                const taken = outages.some(
                  (row) =>
                    row.id === values.id || (row.serverId === values.serverId && !row.endedAt)
                );
                if (taken) return [];
                outages.push({ ...values } as OutageRow);
                return [{ ...values }];
              }),
          }),
        }),
      }),
      update: () => ({
        set: (patch: Partial<OutageRow>) => ({
          where: (condition: SQL) => ({
            returning: () =>
              answer(() =>
                matching(condition).map((row) => {
                  Object.assign(row, patch);
                  return { ...row };
                })
              ),
          }),
        }),
      }),
    },
  };
}
