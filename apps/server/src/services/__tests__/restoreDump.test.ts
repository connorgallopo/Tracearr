import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db/client.js', () => ({ db: {} }));

import {
  jobOwnersIn,
  refuseVersion,
  SUPERUSER_NEEDED,
  withoutToolkit,
} from '../restoreDatabase.js';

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

describe('refuseVersion', () => {
  const messageFor = (version: string, server: string, tooNew = false) => {
    const refusal = tooNew
      ? ({ ok: false, reason: 'too_new', newest: '2.25.2' } as const)
      : ({ ok: false, reason: 'not_loadable', newest: '2.32.3' } as const);
    const check = refuseVersion(version, refusal, server);
    return check.ok ? '' : check.message;
  };

  it('names the image that still loads a backup of ours, and the way back', () => {
    const message = messageFor('2.25.0', '18.7 (Ubuntu 18.7-1.pgdg22.04+5)');

    expect(message).toContain('new, empty install');
    expect(message).toContain('timescale/timescaledb-ha:pg18.6-ts2.32.0');
    expect(message).toContain('change the image back');
  });

  it('has an image that is older than the backup changed for good', () => {
    const message = messageFor('2.26.4', '18.1 (Ubuntu 18.1-1.pgdg22.04+2)', true);

    expect(message).toContain(
      'Update the database image to timescale/timescaledb-ha:pg18.6-ts2.32.0'
    );
    expect(message).not.toContain('change the image back');
  });

  it.each([
    ['2.20.3', '18.7 (Ubuntu 18.7-1.pgdg22.04+5)'],
    ['2.25.0', '18.7'],
    ['2.25.0', '18.7 (Debian 18.7-1.pgdg12+1)'],
  ])('names none for a backup of %s on PostgreSQL %s', (version, server) => {
    expect(messageFor(version, server)).toMatch(/does not include, so it cannot be restored here/);
  });
});
