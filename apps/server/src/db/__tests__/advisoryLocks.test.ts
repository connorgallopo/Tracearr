import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADVISORY_LOCKS } from '../advisoryLocks.js';

const SRC = join(import.meta.dirname, '../..');
const LOCK_CALL =
  /advisory_(?:xact_)?(?:un)?lock(?:_shared)?\(([^)]*)\)(?:[^;]*?,\s*\[\s*([\w.]+))?/g;

/** The keys of the advisory locks a file takes that are fixed but not from the list */
function ownNumbers(source: string): string[] {
  return [...source.matchAll(LOCK_CALL)].flatMap(([, argument = '', parameter = '']) => {
    if (argument.startsWith('hashtext(')) return [];
    const key = argument.startsWith('$1') ? parameter : argument.replace(/^\$\{(.*)\}$/, '$1');
    const listed =
      key.startsWith('ADVISORY_LOCKS.') ||
      new RegExp(`\\b${key}\\s*=\\s*ADVISORY_LOCKS\\.`).test(source);
    return listed ? [] : [key];
  });
}

describe('ADVISORY_LOCKS', () => {
  it('gives no two locks the same number', () => {
    const numbers = Object.values(ADVISORY_LOCKS);

    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('has the number of every fixed lock', () => {
    const own = globSync('**/*.ts', { cwd: SRC, exclude: ['**/__tests__/**', 'test/**'] }).flatMap(
      (file) => ownNumbers(readFileSync(join(SRC, file), 'utf8')).map((key) => `${file}: ${key}`)
    );

    expect(own).toEqual([]);
  });

  it.each([
    'const LOCK_KEY = 42;\nsql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`',
    'sql`SELECT pg_try_advisory_lock(42)`',
    "const KEY = 42;\nclient.query('SELECT pg_advisory_lock($1)', [KEY])",
  ])('sees a number a file has of its own', (source) => {
    expect(ownNumbers(source)).toHaveLength(1);
  });
});
