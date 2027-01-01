import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRawPgClient } from '../client.js';
import {
  createClientOn,
  libpqEnvironment,
  libpqTarget,
  liveDatabaseName,
  missingTimescaleLibrary,
} from '../connection.js';

const EVERYTHING = `p%s w:o/r@d?#[]&=+'"\\`;

const use = (url: string) => vi.stubEnv('DATABASE_URL', url);
afterEach(() => vi.unstubAllEnvs());

describe('the database connection', () => {
  it.each([
    ['a plain URL', 'postgres://me:pw@db:5432/tracearr', ['db', '5432', 'me', 'pw', 'tracearr']],
    ['no port', 'postgres://me:pw@db/tracearr', ['db', '5432', 'me', 'pw', 'tracearr']],
    [
      'a raw % at the end of the password',
      'postgres://me:100%@db/tracearr',
      ['db', '5432', 'me', '100%', 'tracearr'],
    ],
    [
      'a raw % inside the password',
      'postgres://me:p%ss@db/tracearr',
      ['db', '5432', 'me', 'p%ss', 'tracearr'],
    ],
    [
      'every character that needs escaping',
      `postgres://me:${encodeURIComponent(EVERYTHING)}@db/tracearr`,
      ['db', '5432', 'me', EVERYTHING, 'tracearr'],
    ],
    [
      'a socket given as a parameter',
      'postgresql://me:pw@/tracearr?host=/var/run/postgresql',
      ['/var/run/postgresql', '5432', 'me', 'pw', 'tracearr'],
    ],
    [
      'a socket given as the host',
      'postgresql://me:pw@%2Fvar%2Frun%2Fpostgresql/tracearr',
      ['/var/run/postgresql', '5432', 'me', 'pw', 'tracearr'],
    ],
    [
      'a socket URL',
      'socket://me:pw@/var/run/postgresql?db=tracearr',
      ['/var/run/postgresql', '5432', 'me', 'pw', 'tracearr'],
    ],
    [
      'a name that needs quoting',
      'postgres://me:pw@db/my%20%22db%22',
      ['db', '5432', 'me', 'pw', 'my "db"'],
    ],
    ['no database, which means the user', 'postgres://me:pw@db', ['db', '5432', 'me', 'pw', 'me']],
  ])('is read from %s', (_, url, [host, port, user, password, database]) => {
    use(url);

    expect(liveDatabaseName()).toBe(database);
    expect(libpqEnvironment()).toMatchObject({
      PGHOST: host,
      PGPORT: port,
      PGUSER: user,
      PGPASSWORD: password,
      PGDATABASE: database,
    });
    expect(createClientOn('other', 'test')).toMatchObject({
      host,
      port: Number(port),
      user,
      password,
      database: 'other',
    });
  });

  it('keeps parameters that only node-postgres knows away from the command line tools', () => {
    use('postgres://me:pw@db/tracearr?query_timeout=5&uselibpqcompat=true&options=-c%20jit%3Doff');

    expect(libpqEnvironment()).toEqual({
      PGHOST: 'db',
      PGPORT: '5432',
      PGUSER: 'me',
      PGPASSWORD: 'pw',
      PGDATABASE: 'tracearr',
      PGOPTIONS: '-c jit=off',
    });
  });

  it('asks the command line tools for the same TLS setup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tracearr-connection-'));
    const [cert, key, ca] = ['cert', 'key', 'ca'].map((name) => {
      writeFileSync(join(dir, name), '');
      return join(dir, name);
    });

    use(`postgres://me:pw@db/tracearr?sslmode=no-verify&sslrootcert=${ca}`);
    expect(libpqEnvironment()).toMatchObject({ PGSSLMODE: 'require' });
    expect(libpqEnvironment()).not.toHaveProperty('PGSSLROOTCERT');

    use(
      `postgres://me:pw@db/tracearr?sslmode=verify-full&sslcert=${cert}&sslkey=${key}&sslrootcert=${ca}`
    );
    expect(libpqEnvironment()).toMatchObject({
      PGSSLMODE: 'require',
      PGSSLCERT: cert,
      PGSSLKEY: key,
      PGSSLROOTCERT: ca,
    });
  });

  it('quotes a database name for the command line tools', () => {
    expect(libpqTarget(`o'dd \\ name=1`)).toMatch(/^dbname='o\\'dd \\\\ name=1' keepalives/);
  });
});

describe('a connection of its own', () => {
  it('adds settings for its first statement to those of the URL', () => {
    use('postgres://me:pw@db/tracearr?options=-c%20jit%3Doff');
    const { connectionParameters } = createClientOn('other', 'x', {
      settings: { lock_timeout: '30s' },
    }) as unknown as { connectionParameters: { options: string } };

    expect(connectionParameters.options).toBe('-c jit=off -c lock_timeout=30s');
  });

  it('notices when the other side is gone without a word', () => {
    use('postgres://me:pw@db/tracearr');
    for (const client of [createRawPgClient('migrations'), createClientOn('other', 'x')]) {
      expect((client as unknown as { connection: object }).connection).toMatchObject({
        _keepAlive: true,
        _keepAliveInitialDelayMillis: 10_000,
      });
    }
  });
});

describe('missingTimescaleLibrary', () => {
  const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
  const missing = failure(
    '58P01',
    'could not access file "$libdir/timescaledb-2.25.0": No such file'
  );

  it('gives the version, also of an error that a query was wrapped in', () => {
    expect(missingTimescaleLibrary(missing)).toBe('2.25.0');
    expect(missingTimescaleLibrary(new Error('Failed query', { cause: missing }))).toBe('2.25.0');
  });

  it.each([
    failure('58P01', 'could not open file "base/16384/2619": No such file or directory'),
    failure('42501', 'must be owner of extension timescaledb'),
    'timescaledb-2.25.0',
  ])('is nothing else: %s', (error) => {
    expect(missingTimescaleLibrary(error)).toBeNull();
  });
});
