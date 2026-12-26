import { describe, expect, it } from 'vitest';
import { FinalFailure, PassingFailure, mayPass } from '../passingFailure.js';

const coded = (code: string, message = 'failed') => Object.assign(new Error(message), { code });
const refused = Object.assign(coded('ECONNREFUSED', 'connect ECONNREFUSED'), {
  syscall: 'connect',
});
const queryFailed = (cause: Error) => new Error('Failed query: select 1', { cause });

describe('mayPass', () => {
  it.each([
    ['a lock timeout', coded('55P03')],
    ['a deadlock', coded('40P01')],
    ['a server shutting down', coded('57P01')],
    ['a server that crashed', coded('57P02')],
    ['a server starting up', coded('57P03')],
    ['no memory left', coded('53200')],
    ['a password the server refuses', coded('28P01')],
    ['a database that is not there', coded('3D000')],
    ['two sessions at the same row of a catalog', coded('XX000', 'tuple concurrently updated')],
    ['a refused connection', coded('ECONNREFUSED')],
    ['a broken pipe, whose code looks like one of PostgreSQL', coded('EPIPE')],
    ['a lost connection', new Error('Connection terminated unexpectedly')],
    ['Redis away', new Error('Connection is closed.')],
    ['Redis while its client reconnects', new Error('Redis is already connecting/connected')],
    [
      'Redis asking for a password',
      Object.assign(new Error('NOAUTH Authentication required.'), { name: 'ReplyError' }),
    ],
    ['anything a connection comes up with next', new Error('socket did a new thing')],
    ['a failure on every address', new AggregateError([coded('ECONNREFUSED')], '')],
    ['a cause under a query error', queryFailed(coded('55P03'))],
    ['a query that never got an answer', queryFailed(new Error('socket did a new thing'))],
    ['a fetch that failed', new TypeError('fetch failed', { cause: refused })],
    [
      'a fetch whose connection was closed',
      new TypeError('fetch failed', { cause: coded('UND_ERR_SOCKET', 'other side closed') }),
    ],
    [
      'a fetch that could not connect in time',
      new TypeError('fetch failed', { cause: coded('UND_ERR_CONNECT_TIMEOUT') }),
    ],
    ['one that is known to have passed', new PassingFailure('it is back')],
  ])('is true for %s', (_, error) => {
    expect(mayPass(error)).toBe(true);
  });

  it.each([
    ['a migration that finds its table in place', coded('42P07')],
    ['a value that breaks a constraint', coded('23505')],
    ['the same under a query error', queryFailed(coded('23505'))],
    ['damaged data on disk', coded('XX001')],
    ['a full disk, which goes back so that the restored data makes room', coded('53100')],
    ['a TimescaleDB error of its own', coded('TS102')],
    ['a value that is not what the code expects', new TypeError("reading 'map'")],
    ['JSON that cannot be read', new SyntaxError('Unexpected token')],
    ['data of the wrong shape', Object.assign(new Error('invalid actions'), { name: 'ZodError' })],
    ['one that is known to be final', new FinalFailure('it is not there')],
  ])('is false for %s', (_, error) => {
    expect(mayPass(error)).toBe(false);
  });
});
