import { afterEach, expect, it, vi } from 'vitest';
import { mayUpdateTimescale } from '../extensionUpdate.js';

afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, true],
  ['', true],
  ['true', true],
  ['false', false],
  [' False ', false],
  ['0', false],
  ['no', false],
  ['off', false],
])('reads TIMESCALEDB_AUTO_UPDATE=%s as %s', (value, expected) => {
  vi.stubEnv('TIMESCALEDB_AUTO_UPDATE', value);

  expect(mayUpdateTimescale()).toBe(expected);
});
