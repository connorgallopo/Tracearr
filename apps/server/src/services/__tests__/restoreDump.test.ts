import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db/client.js', () => ({ db: {} }));

import { jobOwnersIn, SUPERUSER_NEEDED, withoutToolkit } from '../restoreDatabase.js';

describe('withoutToolkit', () => {
  it('leaves out the extension and its comment, and nothing else', () => {
    const list = [
      ';     dbname: tracearr',
      '3; 3079 16386 EXTENSION - timescaledb ',
      '4; 3079 17084 EXTENSION - timescaledb_toolkit ',
      '7705; 0 0 COMMENT - EXTENSION timescaledb_toolkit ',
      '7706; 0 0 COMMENT - EXTENSION pg_trgm ',
      '286; 1259 18653 TABLE public timescaledb_toolkit_notes tracearr',
    ];

    expect(withoutToolkit(list.join('\n')).split('\n')).toEqual([
      list[0],
      list[1],
      `;${list[2]}`,
      `;${list[3]}`,
      list[4],
      list[5],
    ]);
  });
});

describe('jobOwnersIn', () => {
  const dump = (...owners: string[]) =>
    [
      'SET row_security = off;',
      'COPY _timescaledb_catalog.bgw_job (id, application_name, owner, scheduled) FROM stdin;',
      ...owners.map((owner, i) => `${1000 + i}\tJob [${1000 + i}]\t${owner}\tt`),
      '\\.',
      'COPY public.other (id, owner) FROM stdin;',
      '1\tsomeone',
      '\\.',
    ].join('\n');

  it('names each owner once, the way PostgreSQL knows them', () => {
    expect(jobOwnersIn(dump('tracearr', 'tracearr', '"Media ""Box"""'))).toEqual([
      'tracearr',
      'Media "Box"',
    ]);
  });

  it('takes nothing that is not a name', () => {
    expect(jobOwnersIn(dump('16384', '-', 'x; DROP TABLE users', '"open'))).toEqual([]);
    expect(jobOwnersIn('nothing here')).toEqual([]);
  });
});

it('asks for a superuser in the words of the restore page', () => {
  const file = new URL(
    '../../../../../packages/translations/src/locales/en/settings.json',
    import.meta.url
  );
  const copy = JSON.parse(readFileSync(file, 'utf8')) as {
    backup: { restore: { cannotRestore: string } };
  };
  expect(SUPERUSER_NEEDED).toBe(copy.backup.restore.cannotRestore);
});
