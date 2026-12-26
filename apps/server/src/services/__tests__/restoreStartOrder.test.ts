import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SERVER_SRC } from '../../test/sourceFiles.js';

/** index.ts starts a server when it is loaded, so its order can only be read. */
const source = readFileSync(join(SERVER_SRC, 'index.ts'), 'utf8').replace(
  /\/\*[^]*?\*\/|^\s*\/\/.*$/gm,
  ''
);

describe('the start in index.ts', () => {
  const begin = source.indexOf('async function initializeServices(');
  const body = source.slice(begin, source.indexOf('\n}\n', begin));

  it('settles a restore before anything else reads or changes the database', () => {
    const settled = body.indexOf('await resumeRestore(');
    const awaitedBefore = [...body.slice(0, settled).matchAll(/\bawait\s+([\w.]+)/g)];

    expect(settled).toBeGreaterThan(-1);
    expect(awaitedBefore.map(([, call]) => call)).toEqual(['connectRedis']);
    for (const later of ['updateTimescaleExtensions(', 'runMigrationsGuarded(']) {
      expect(body.indexOf(later)).toBeGreaterThan(settled);
    }
  });

  it('is the one that every start runs', () => {
    expect(source.match(/\binitializeServices\(/g)).toHaveLength(2);
    expect(source).toMatch(/initializeServices: \(\) => initializeServices\(/);
  });
});
