import { beforeEach, describe, expect, it } from 'vitest';
import silo from '../../../../test/mediaServerResponses/silo.json' with { type: 'json' };
import { countSiloTraffic, isSiloQuiet, newSiloTraffic, type SiloTraffic } from '../traffic.js';
import type { SiloSession } from '../types.js';

const NOON = Date.parse('2026-12-27T12:00:00Z') / 1000;
const KEEP_SECONDS = 136;

/** A live session whose bytes Silo counted `second` seconds after noon; no bytes, no count */
function stream(id: string, second: number, bytes?: number, fields: Partial<SiloSession> = {}) {
  const [row] = silo.sessions.items;
  if (!row) throw new Error('the fixture has no session');
  const session: SiloSession = {
    ...row,
    session_id: id,
    is_paused: false,
    stream_location: 'remote',
    ...fields,
  };
  if (bytes === undefined) return session;
  const measured_at = new Date((NOON + second) * 1000 + 250).toISOString();
  return { ...session, egress: { bytes, measured_at, series: 'one-server', ...fields.egress } };
}

describe('countSiloTraffic', () => {
  let traffic: SiloTraffic;
  /** Rows as [seconds after noon, local, remote], from an answer read `second` seconds after noon */
  const count = (sessions: SiloSession[], second = 0) => {
    const quietAt = isSiloQuiet(sessions) ? NOON + second : undefined;
    return countSiloTraffic(traffic, sessions, quietAt, KEEP_SECONDS).map((row) => [
      row.at - NOON,
      row.lanBytes,
      row.wanBytes,
    ]);
  };

  beforeEach(() => {
    traffic = newSiloTraffic();
  });

  it('spreads what each stream sent between two counts over those seconds, local apart from remote', () => {
    const home = { stream_location: 'local' };
    count([stream('a', 0, 1_000), stream('b', 0, 0, home)]);

    expect(count([stream('a', 2, 5_000), stream('b', 2, 600, home)])).toEqual([
      [2, 300, 2_000],
      [1, 300, 2_000],
    ]);
  });

  it('counts nothing for the first count of a stream, or across a change in who counts it', () => {
    expect(count([stream('a', 0, 9_000)])).toEqual([]);

    const other = { egress: { series: 'two-servers' } } as Partial<SiloSession>;
    expect(count([stream('a', 5, 20_000, other)])).toEqual([]);
    expect(count([stream('a', 10, 100, other)])).toEqual([]);
    expect(count([stream('a', 11, 400, other)])).toEqual([[11, 0, 300]]);
  });

  it('leaves out a count no newer than the last, and takes the next one from where that was', () => {
    count([stream('a', 10, 1_000)]);
    count([stream('a', 10, 1_000)]);
    count([stream('a', 8, 700)]);

    expect(count([stream('a', 12, 3_000)])).toEqual([
      [12, 0, 1_000],
      [11, 0, 1_000],
    ]);
  });

  it('reads zero with no stream, or only ones paused until Silo stopped counting them', () => {
    expect(count([], 3)).toEqual([[3, 0, 0]]);
    expect(count([stream('a', 0, undefined, { is_paused: true })], 8)).toEqual([
      [8, 0, 0],
      [3, 0, 0],
    ]);
  });

  it('says nothing while a playing stream has no count, since that is not zero', () => {
    count([], 3);
    expect(count([stream('a', 0)], 8)).toEqual([]);
  });

  it('keeps the seconds the chart holds, and starts over from a count older than those', () => {
    count([stream('a', 0, 0)]);
    count([stream('a', 1, 500)]);
    expect(count([stream('a', KEEP_SECONDS + 10, 90_000)])).toEqual([[1, 0, 500]]);
    expect(count([stream('a', KEEP_SECONDS + 11, 90_700)])).toEqual([[KEEP_SECONDS + 11, 0, 700]]);
  });
});
