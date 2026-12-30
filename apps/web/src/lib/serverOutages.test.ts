import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerOutage } from '@tracearr/shared';
import { findRepeat, togetherWith } from './serverOutages';

const MINUTE = 60_000;
let nextId = 0;

/** An outage that began at this local time. */
function outage(start: string, minutes = 12, over: Partial<ServerOutage> = {}): ServerOutage {
  const startedAt = new Date(start);
  return {
    id: `outage-${++nextId}`,
    serverId: 'tofa',
    startedAt: startedAt.toISOString(),
    endedAt: new Date(startedAt.getTime() + minutes * MINUTE).toISOString(),
    endSeen: true,
    reason: 'unreachable',
    playing: 0,
    ...over,
  };
}

beforeEach(() => {
  vi.stubEnv('TZ', 'America/New_York');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('findRepeat', () => {
  const now = () => new Date('2026-12-30T12:00:00');
  const mondays = ['12-28', '12-21', '12-14', '12-07', '11-30'];

  it('finds five Mondays at three, between other outages', () => {
    const outages = [
      outage('2026-12-29T17:40:00'),
      ...mondays.map((day, i) => outage(`2026-${day}T03:0${i}:00`)),
      outage('2026-12-10T01:03:00', 1255),
    ];

    const repeat = findRepeat(outages, now());

    expect(repeat).toMatchObject({ every: 'week', times: 5 });
    expect(repeat?.at).toEqual(new Date('2026-12-28T03:00:00'));
  });

  it('calls a server that is gone every night daily, not weekly', () => {
    const nights = Array.from({ length: 29 }, (_, i) => {
      const day = new Date('2026-12-30T03:05:00');
      day.setDate(day.getDate() - i);
      return outage(day.toISOString());
    });

    expect(findRepeat(nights, now())).toMatchObject({ every: 'day', times: 29 });
  });

  it('gives up at once on a server that dropped out thousands of times', () => {
    const start = Date.parse('2026-12-01T00:00:00');
    const outages = Array.from({ length: 5000 }, (_, i) =>
      outage(new Date(start + i * 8 * MINUTE).toISOString(), 4)
    );
    const dates = vi.spyOn(Date.prototype, 'setDate');

    expect(findRepeat(outages, now())).toBeNull();
    expect(dates).not.toHaveBeenCalled();
  });

  it('needs three in a row, so a missing Monday breaks the series', () => {
    const gap = ['12-28', '12-21', '12-07', '11-30'].map((day) => outage(`2026-${day}T03:00:00`));
    expect(findRepeat(gap, now())).toBeNull();
  });

  it('keeps to outages within half an hour of each other', () => {
    const at = (times: string[]) =>
      findRepeat(
        times.map((time, i) => outage(`2026-12-${29 - i}T${time}:00`)),
        now()
      );
    expect(at(['03:00', '03:30', '03:10'])).toMatchObject({ every: 'day', times: 3 });
    expect(at(['03:00', '03:20', '03:40'])).toBeNull();
  });

  it('follows a time around midnight onto the other day', () => {
    const outages = ['12-29T23:55', '12-29T00:05', '12-27T23:50'].map((start) =>
      outage(`2026-${start}:00`)
    );
    expect(findRepeat(outages, now())).toMatchObject({
      every: 'day',
      times: 3,
      at: new Date('2026-12-29T23:57:30'),
    });
  });

  it('keeps the day of a repeat shortly before midnight', () => {
    const mondayNights = ['12-28', '12-21', '12-14'].map((day) => outage(`2026-${day}T23:50:00`));
    expect(findRepeat(mondayNights, now())).toMatchObject({
      every: 'week',
      at: new Date('2026-12-28T23:50:00'),
    });
  });

  it('sees no repeat in a server that drops out all day long', () => {
    const allDay = Array.from({ length: 290 }, (_, i) =>
      outage(new Date(now().getTime() - (i + 1) * 144 * MINUTE).toISOString(), 5)
    );
    expect(findRepeat(allDay, now())).toBeNull();
  });

  it('takes a series that is half of what happened, and none that is less', () => {
    const nights = ['12-29', '12-28', '12-27'].map((day) => outage(`2026-${day}T03:00:00`));
    const others = ['12-20T09:00', '12-17T14:00', '12-12T19:00'].map((start) =>
      outage(`2026-${start}:00`)
    );
    expect(findRepeat([...nights, ...others], now())).toMatchObject({ times: 3 });
    expect(findRepeat([...nights, ...others, outage('2026-12-09T22:00:00')], now())).toBeNull();
  });

  it('leaves out outages under two minutes and refused tokens', () => {
    const days = ['12-29', '12-28', '12-27'];
    expect(
      findRepeat(
        days.map((day) => outage(`2026-${day}T03:00:00`, 1.9)),
        now()
      )
    ).toBeNull();
    expect(
      findRepeat(
        days.map((day) => outage(`2026-${day}T03:00:00`, 12, { reason: 'unauthorized' })),
        now()
      )
    ).toBeNull();
  });

  it('keeps the local time across a clock change', () => {
    const outages = ['11-09', '11-02', '10-26', '10-19'].map((day) =>
      outage(`2026-${day}T03:00:00`)
    );
    expect(findRepeat(outages, new Date('2026-11-10T12:00:00'))).toMatchObject({
      every: 'week',
      times: 4,
      at: new Date('2026-11-09T03:00:00'),
    });
  });

  it('drops a series whose newest outage is older than one period and a day', () => {
    const weekly = ['12-21', '12-14', '12-07'].map((day) => outage(`2026-${day}T03:00:00`));
    expect(findRepeat(weekly, new Date('2026-12-29T02:00:00'))).toMatchObject({ times: 3 });
    expect(findRepeat(weekly, new Date('2026-12-29T04:00:00'))).toBeNull();
  });
});

describe('togetherWith', () => {
  it('names the other servers that went down within two minutes, once each', () => {
    const own = outage('2026-12-10T01:03:00');
    const all = [
      own,
      outage('2026-12-10T01:05:00', 1, { serverId: 'plex' }),
      outage('2026-12-10T01:01:00', 1, { serverId: 'plex' }),
      outage('2026-12-10T01:05:01', 12, { serverId: 'emby' }),
      outage('2026-12-10T01:03:00', 12, { serverId: 'silo', reason: 'unauthorized' }),
      outage('2026-12-10T01:04:00', 12, { serverId: 'tofa' }),
    ];
    expect(togetherWith(own, all)).toEqual(['plex']);
  });
});
