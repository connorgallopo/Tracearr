/**
 * Rule evaluation must not count sessions the system itself considers
 * probably gone (grace-flagged: at least one confirmed missed poll) or not
 * yet real (pending, unconfirmed). Counting either makes concurrent-stream
 * rules kill the stream a user just switched to, or lets phantoms inflate
 * counts. Sessions missing for the first time in the CURRENT tick are still
 * counted: one anomalous poll must not distort detection.
 */
import { describe, it, expect } from 'vitest';
import type { ActiveSession } from '@tracearr/shared';
import { excludeUncountableSessions } from '../utils.js';

function session(overrides: Partial<ActiveSession>): ActiveSession {
  return {
    id: 'a',
    serverId: 'srv-1',
    serverUserId: 'su-1',
    sessionKey: 'k',
    ...overrides,
  } as ActiveSession;
}

describe('excludeUncountableSessions', () => {
  it('drops grace-flagged sessions', () => {
    const live = session({ id: 'live' });
    const gone = session({ id: 'gone' });
    expect(excludeUncountableSessions([live, gone], new Set(['gone']))).toEqual([live]);
  });

  it('drops pending sessions', () => {
    const confirmed = session({ id: 'c' });
    const pending = session({ id: 'p', pending: true });
    expect(excludeUncountableSessions([confirmed, pending], new Set())).toEqual([confirmed]);
  });

  it('leaves trailers out of the countable sessions', () => {
    const movie = session({ id: 'a', mediaType: 'movie' });
    const trailer = session({ id: 'b', mediaType: 'trailer' });

    expect(excludeUncountableSessions([movie, trailer], new Set())).toEqual([movie]);
  });

  describe('a play its device has replaced', () => {
    const play = (id: string, minute: number, overrides: Partial<ActiveSession> = {}) =>
      session({
        id,
        profileId: 'p-1',
        deviceId: 'd-1',
        ratingKey: 'film',
        startedAt: new Date(Date.UTC(2026, 11, 31, 20, minute)),
        ...overrides,
      });
    const leftover = play('leftover', 0, { state: 'paused' });
    const fresh = play('fresh', 30);
    const counted = (sessions: ActiveSession[], grace: string[] = [], subjectId?: string) =>
      excludeUncountableSessions(sessions, new Set(grace), subjectId).map((s) => s.id);

    it('does not count, whichever is listed first and paused or not', () => {
      expect(counted([leftover, fresh])).toEqual(['fresh']);
      expect(counted([fresh, { ...leftover, state: 'playing' }])).toEqual(['fresh']);
    });

    it('stands for its device when it is the one a rule looks at', () => {
      expect(counted([leftover, fresh], [], 'leftover')).toEqual(['leftover']);
      expect(counted([fresh, leftover], [], 'leftover')).toEqual(['leftover']);
    });

    it('counts again once the newer one is gone, and until it is confirmed', () => {
      expect(counted([leftover, fresh], ['fresh'])).toEqual(['leftover']);
      expect(counted([leftover, { ...fresh, pending: true }])).toEqual(['leftover']);
    });

    it.each([
      ['account', { serverUserId: 'su-2' }],
      ['profile', { profileId: 'p-2' }],
      ['device', { deviceId: 'd-2' }],
      ['item', { ratingKey: 'another' }],
    ])('is one of the same %s only', (_, overrides) => {
      expect(counted([leftover, play('fresh', 30, overrides)])).toEqual(['leftover', 'fresh']);
    });

    it.each([
      ['device id', { deviceId: null }],
      ['item', { ratingKey: '' }],
    ])('is never one without a %s', (_, overrides) => {
      const sessions = [play('leftover', 0, overrides), play('fresh', 30, overrides)];
      expect(counted(sessions)).toEqual(['leftover', 'fresh']);
    });
  });

  it('returns the same array when nothing is excluded', () => {
    const a = session({ id: 'a' });
    const input = [a];
    expect(excludeUncountableSessions(input, new Set())).toBe(input);
  });
});
