import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { SERVER_SRC, lineOf, sourceFiles } from '../../test/sourceFiles.js';

const DIRECT_REFRESH = /\brefresh_continuous_aggregate\s*\(/g;

/**
 * Files that call refresh_continuous_aggregate themselves, with how often and why none of the calls
 * reaches library_stats_daily or content_quality_daily. Refreshing one of their days without its raw
 * snapshots empties it, so they are refreshed by refreshLibraryAggregates alone.
 */
const ALLOWLIST: Record<string, { calls: number; reason: string; everyAggregate?: true }> = {
  'db/timescale.ts': {
    calls: 1,
    reason:
      'every refresh of the sessions aggregates, and the batches under refreshLibraryAggregates',
  },
  'routes/debug.ts': { calls: 1, reason: 'the sessions aggregates', everyAggregate: true },
  'routes/maintenance.ts': {
    calls: 1,
    reason: 'always fails, as its bounds are subqueries, and must not be made to work',
  },
  'services/restoreDatabase.ts': {
    calls: 1,
    reason: 'the aggregates of the sessions hypertable',
    everyAggregate: true,
  },
};

describe('library aggregate refresh guard', () => {
  it('calls refresh_continuous_aggregate only where no library view can be meant', () => {
    const found: Record<string, number> = {};
    const lines: string[] = [];
    for (const path of sourceFiles()) {
      const text = readFileSync(join(SERVER_SRC, path), 'utf8');
      // A call in SQL, not a mention in a comment
      for (const match of text.matchAll(DIRECT_REFRESH)) {
        if (!/CALL\s+$/.test(text.slice(0, match.index))) continue;
        found[path] = (found[path] ?? 0) + 1;
        if (!(path in ALLOWLIST)) lines.push(`${path}:${lineOf(text, match.index)}`);
      }
    }

    expect(lines).toEqual([]);
    expect(found).toEqual(
      Object.fromEntries(Object.entries(ALLOWLIST).map(([path, { calls }]) => [path, calls]))
    );
  });

  it('refreshes the library views through the function where every aggregate is meant', () => {
    const without = Object.entries(ALLOWLIST)
      .filter(([, { everyAggregate }]) => everyAggregate)
      .map(([path]) => path)
      .filter(
        (path) =>
          !readFileSync(join(SERVER_SRC, path), 'utf8').includes('refreshLibraryAggregates(')
      );
    expect(without).toEqual([]);
  });
});
