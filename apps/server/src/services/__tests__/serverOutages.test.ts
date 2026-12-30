import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheService } from '../cache.js';
import { fakeOutageDb } from '../../test/fakeOutageDb.js';

let store = fakeOutageDb();
const mockActiveSessions = vi.fn();
const mockLiveIds = vi.fn<() => string[]>();
const databaseIsBack = async () => {
  if (store.state.failing) throw new Error('connection terminated');
};

vi.mock('../../db/client.js', () => ({
  db: {
    select: () => store.db.select(),
    insert: (table: unknown) => store.db.insert(table),
    update: () => store.db.update(),
  },
}));
vi.mock('../liveServers.js', () => ({
  isLiveServer: async (id: string) => {
    await databaseIsBack();
    return mockLiveIds().includes(id);
  },
  liveServers: async () => {
    await databaseIsBack();
    return mockLiveIds().map((id) => ({ id }));
  },
}));
vi.mock('../cache.js', () => ({
  getCacheService: () => ({ getAllActiveSessions: mockActiveSessions }),
}));

import {
  endOutageUnseen,
  markServerDown,
  markServerUp,
  noteCheck,
  readOpenOutages,
  startOutageRecorder,
  stopOutageRecorder,
  type AnnounceHealth,
} from '../serverOutages.js';

const at = (time: string) => new Date(`2026-12-30T${time}Z`);

/** The health keys in Redis; a missing one expired, or Redis was emptied. */
const keys = new Map<string, boolean>();
const setServerHealth = vi.fn<CacheService['setServerHealth']>(async (serverId, healthy) => {
  const previous = keys.get(serverId) ?? null;
  keys.set(serverId, healthy);
  return previous;
});
const cache = { setServerHealth };

/** Reaches automations while the database answers, like the dispatchers. */
const announce = vi.fn<(...args: Parameters<AnnounceHealth>) => Promise<boolean>>();
const toAutomations = announce as AnnounceHealth;
let announceResults: boolean[] = [];
/** What automations heard, in order. */
const announced = () =>
  announce.mock.calls
    .filter(([, , notice], index) => announceResults[index] && notice.runAutomations)
    .map(([type]) => type);

const failed = (time: string, serverId = 's1') => {
  noteCheck(serverId, false, at(time));
  return markServerDown(cache, serverId, 'unreachable', at(time), () => true, toAutomations);
};
const refused = (time: string) => {
  noteCheck('s1', false, at(time));
  return markServerDown(cache, 's1', 'unauthorized', at(time), () => true, toAutomations);
};
const worked = (time: string, serverId = 's1') => {
  noteCheck(serverId, true, at(time));
  return markServerUp(cache, serverId, at(time), toAutomations);
};
async function restart(): Promise<void> {
  await stopOutageRecorder();
  await startOutageRecorder();
}

describe('serverOutages', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: at('08:00:00') });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store = fakeOutageDb();
    keys.clear();
    setServerHealth.mockClear();
    announceResults = [];
    announce.mockReset().mockImplementation(async () => {
      announceResults.push(!store.state.failing);
      return !store.state.failing;
    });
    mockActiveSessions.mockResolvedValue([]);
    mockLiveIds.mockReturnValue(['s1', 's2']);
    await startOutageRecorder();
  });

  afterEach(async () => {
    store.state.failing = false;
    store.state.losingAnswers = false;
    await endOutageUnseen('s1', new Date());
    await endOutageUnseen('s2', new Date());
    await stopOutageRecorder();
    vi.useRealTimers();
    vi.mocked(console.warn).mockRestore();
    vi.mocked(console.error).mockRestore();
  });

  it('writes a run at the start, every minute and once more at the end', async () => {
    expect(store.runs).toEqual([
      { id: expect.any(String), startedAt: at('08:00:00'), lastAliveAt: at('08:00:00') },
    ]);

    await vi.advanceTimersByTimeAsync(3 * 60_000 + 20_000);
    expect(store.runs[0]?.lastAliveAt).toEqual(at('08:03:00'));
    await stopOutageRecorder();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(store.runs).toEqual([
      expect.objectContaining({ startedAt: at('08:00:00'), lastAliveAt: at('08:03:20') }),
    ]);
  });

  describe('what a row holds', () => {
    it('starts at the last check that worked', async () => {
      await worked('08:00:10');
      await worked('08:00:20');
      noteCheck('s1', false, at('08:00:30'));
      expect(await failed('08:00:50')).toBe(true);

      expect(store.outages).toEqual([
        expect.objectContaining({
          startedAt: at('08:00:20'),
          markedDownAt: at('08:00:50'),
          reason: 'unreachable',
          endedAt: null,
        }),
      ]);
    });

    it('starts at the first failed check when none has worked in this run', async () => {
      await worked('08:00:05');
      await restart();
      noteCheck('s1', false, at('08:00:30'));
      await failed('08:00:50');

      expect(store.outages[0]?.startedAt).toEqual(at('08:00:30'));
    });

    it('has the open streams of that server with their state, and counts the playing ones', async () => {
      mockActiveSessions.mockResolvedValue([
        { id: 'a', serverId: 's1', serverUserId: 'u1', state: 'playing' },
        { id: 'b', serverId: 's1', serverUserId: 'u2', state: 'paused' },
        { id: 'c', serverId: 's2', serverUserId: 'u1', state: 'playing' },
      ]);
      await failed('08:00:50');

      expect(store.outages[0]?.streams).toEqual([
        { sessionId: 'a', serverUserId: 'u1', state: 'playing' },
        { sessionId: 'b', serverUserId: 'u2', state: 'paused' },
      ]);
      expect((await readOpenOutages(['s1'])).get('s1')).toMatchObject({ playing: 1 });
      expect(await readOpenOutages(['s2'])).toEqual(new Map());
    });

    it('is written without the streams when they cannot be read', async () => {
      mockActiveSessions.mockRejectedValue(new Error('redis gone'));
      await failed('08:00:50');

      expect(store.outages).toEqual([expect.objectContaining({ streams: [] })]);
    });

    it('keeps the time and the streams of the first try when it is written late', async () => {
      mockActiveSessions.mockResolvedValue([
        { id: 'a', serverId: 's1', serverUserId: 'u1', state: 'playing' },
      ]);
      store.state.failing = true;
      await failed('08:00:50');
      store.state.failing = false;
      mockActiveSessions.mockResolvedValue([]);
      await failed('08:01:00');

      expect(store.outages).toEqual([
        expect.objectContaining({
          markedDownAt: at('08:00:50'),
          streams: [expect.objectContaining({ sessionId: 'a' })],
        }),
      ]);
    });

    it('has an exact end when this run saw a check fail', async () => {
      await failed('08:00:50');
      await restart();
      noteCheck('s1', false, at('08:02:00'));
      expect(await worked('08:03:00')).toBe(true);

      expect(store.outages[0]).toMatchObject({ endedAt: at('08:03:00'), endSeen: true });
    });

    it('has an end that was not seen when the first check of a run works', async () => {
      await failed('08:00:50');
      await restart();
      await worked('09:00:00');

      expect(store.outages[0]).toMatchObject({ endedAt: at('09:00:00'), endSeen: false });
    });
  });

  describe('a server that is down for another reason than before', () => {
    const rows = () =>
      store.outages.map(({ reason, startedAt, endedAt, endSeen }) => [
        reason,
        startedAt,
        endedAt,
        endSeen,
      ]);
    /** What only browsers were told. */
    const toBrowsers = () =>
      announce.mock.calls
        .filter(([, , notice], index) => announceResults[index] && !notice.runAutomations)
        .map(([type, , { reason, outage }]) => ({ type, reason, outage }));

    it('gets a row for each reason, and one down and one up over all of them', async () => {
      await failed('08:00:00');
      await refused('09:00:00');
      await refused('09:00:10');
      expect(store.outages).toHaveLength(1);
      mockActiveSessions.mockResolvedValue([
        { id: 'a', serverId: 's1', serverUserId: 'u1', state: 'playing' },
      ]);
      expect(await refused('09:00:20')).toBe(false);
      await refused('09:00:30');

      expect(toBrowsers()).toEqual([
        {
          type: 'server.down',
          reason: 'unauthorized',
          outage: expect.objectContaining({
            id: store.outages[1]?.id,
            startedAt: at('09:00:00'),
            playing: 1,
          }),
        },
      ]);

      await failed('10:00:00');
      await failed('10:00:10');
      await failed('10:00:20');
      await worked('11:00:00');

      expect(rows()).toEqual([
        ['unreachable', at('08:00:00'), at('09:00:00'), true],
        ['unauthorized', at('09:00:00'), at('10:00:00'), true],
        ['unreachable', at('10:00:00'), at('11:00:00'), true],
      ]);
      expect(toBrowsers().map(({ reason }) => reason)).toEqual(['unauthorized', undefined]);
      expect(announced()).toEqual(['server.down', 'server.up']);
      expect(announce).toHaveBeenLastCalledWith('server.up', at('11:00:00'), {
        outage: expect.objectContaining({ id: store.outages[2]?.id, startedAt: at('10:00:00') }),
        runAutomations: true,
      });
    });

    it('keeps its row through stray checks with the other reason', async () => {
      await refused('08:00:00');
      await failed('08:01:00');
      await failed('08:01:10');
      await refused('08:01:20');
      await failed('08:02:00');
      await failed('08:02:10');
      await refused('08:02:20');

      expect(rows()).toEqual([['unauthorized', at('08:00:00'), null, true]]);
      expect(toBrowsers()).toEqual([]);
    });

    it('starts the count over in the next run', async () => {
      store.state.failing = true;
      await failed('08:00:00');
      await refused('08:01:00');
      await refused('08:01:10');
      await stopOutageRecorder();
      store.state.failing = false;
      await startOutageRecorder();
      await refused('08:05:00');

      expect(rows()).toEqual([['unreachable', at('08:00:00'), null, true]]);
    });

    it('writes and tells everything in order when the database was away for all of it', async () => {
      store.state.failing = true;
      await failed('08:00:00');
      await refused('08:01:00');
      await refused('08:01:10');
      await refused('08:01:20');
      expect(store.outages).toEqual([]);

      store.state.failing = false;
      await refused('08:02:00');

      expect(rows()).toEqual([
        ['unreachable', at('08:00:00'), at('08:01:00'), true],
        ['unauthorized', at('08:01:00'), null, true],
      ]);
      const reached = announce.mock.calls.filter((_call, index) => announceResults[index]);
      expect(reached.map(([, , notice]) => [notice.reason, notice.runAutomations])).toEqual([
        [undefined, true],
        ['unauthorized', false],
      ]);
    });

    it('tells browsers nothing of a change that is over by the time it could', async () => {
      await failed('08:00:00');
      store.state.failing = true;
      await refused('08:01:00');
      await refused('08:01:10');
      await refused('08:01:20');
      await worked('08:02:00');
      store.state.failing = false;
      await worked('08:02:10');

      expect(rows().map(([, , endedAt]) => endedAt)).toEqual([at('08:01:00'), at('08:02:00')]);
      expect(toBrowsers()).toEqual([]);
      expect(announced()).toEqual(['server.down', 'server.up']);
    });

    it('has an end that was not seen when the reason changed while Tracearr was off', async () => {
      await failed('08:00:00');
      await restart();
      await refused('20:00:00');
      await refused('20:00:10');
      await refused('20:00:20');
      await worked('21:00:00');

      expect(rows()).toEqual([
        ['unreachable', at('08:00:00'), at('20:00:00'), false],
        ['unauthorized', at('20:00:00'), at('21:00:00'), true],
      ]);
    });

    it('does not count failed notices to browsers against the up', async () => {
      await failed('08:00:00');
      announce.mockResolvedValue(false);
      await refused('08:01:00');
      await refused('08:01:10');
      for (const time of ['08:01:20', '08:01:30', '08:01:40', '08:01:50']) await refused(time);
      await worked('08:02:00');
      announce.mockClear();
      announce.mockResolvedValue(true);
      await worked('08:02:10');

      expect(announce.mock.calls.map(([type]) => type)).toEqual(['server.up']);
    });

    it('is told to browsers with the reason of its row when the key was lost', async () => {
      await failed('08:00:00');
      keys.clear();
      await refused('08:01:00');

      expect(toBrowsers()).toEqual([
        {
          type: 'server.down',
          reason: undefined,
          outage: expect.objectContaining({ reason: 'unreachable' }),
        },
      ]);
    });
  });

  describe('announcing', () => {
    it('tells automations of one down and one up across restarts that lost the key', async () => {
      await failed('08:00:50');
      await restart();
      keys.clear();
      expect(await failed('08:02:00')).toBe(false);
      expect(announce).toHaveBeenLastCalledWith(
        'server.down',
        at('08:02:00'),
        expect.objectContaining({ runAutomations: false })
      );
      await restart();
      keys.clear();
      await worked('08:05:00');
      await worked('08:05:10');

      expect(announced()).toEqual(['server.down', 'server.up']);
    });

    it('gives one of two callers at once the down, and one the up', async () => {
      expect(await Promise.all([failed('08:00:50'), failed('08:00:50')])).toEqual([true, false]);
      expect(await Promise.all([worked('08:02:00'), worked('08:02:00')])).toEqual([true, false]);

      expect(announced()).toEqual(['server.down', 'server.up']);
      expect(store.outages).toHaveLength(1);
    });

    it('closes the row of a server that comes back while it is being marked down', async () => {
      await worked('08:00:00');
      await Promise.all([failed('08:00:30'), worked('08:00:31')]);

      expect(announced()).toEqual(['server.down', 'server.up']);
      expect(store.outages).toEqual([
        expect.objectContaining({ startedAt: at('08:00:00'), endedAt: at('08:00:31') }),
      ]);
    });

    it('drops a down whose reading went out of date', async () => {
      await markServerDown(cache, 's1', 'unreachable', at('08:00:50'), () => false, toAutomations);

      expect(setServerHealth).not.toHaveBeenCalled();
      expect(store.outages).toEqual([]);
    });

    it('sends only the up for a server that was down before anything was recorded', async () => {
      keys.set('s1', false);
      await worked('08:00:10');

      expect(announce.mock.calls).toEqual([
        ['server.up', at('08:00:10'), { outage: null, runAutomations: true }],
      ]);
      expect(store.outages).toEqual([]);
    });

    it('records a server that was already down when the recording began, without a second down', async () => {
      keys.set('s1', false);
      await failed('08:00:50');
      expect(announce).not.toHaveBeenCalled();
      await worked('08:02:00');

      expect(announced()).toEqual(['server.up']);
      expect(store.outages[0]).toMatchObject({ endedAt: at('08:02:00') });
    });

    it('goes out when only the row cannot be written', async () => {
      announce.mockImplementation(async () => announceResults.push(true) > 0);
      store.state.failing = true;
      await failed('08:00:50');
      await worked('08:02:00');
      expect(announced()).toEqual(['server.down', 'server.up']);

      store.state.failing = false;
      await worked('08:02:10');
      expect(announced()).toHaveLength(2);
      expect(store.outages[0]).toMatchObject({ endedAt: at('08:02:00'), endSeen: true });
    });

    it('catches up in order, with the times of the first try, when the database is back', async () => {
      store.state.failing = true;
      await failed('08:00:50');
      await worked('08:02:00');
      await failed('08:04:00');
      expect(announced()).toEqual([]);

      store.state.failing = false;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(announced()).toEqual(['server.down', 'server.up', 'server.down']);
      expect(announce.mock.calls.slice(-3).map(([, when]) => when)).toEqual([
        at('08:00:50'),
        at('08:02:00'),
        at('08:04:00'),
      ]);
      expect(store.outages.map((row) => row.endedAt)).toEqual([at('08:02:00'), null]);
    });

    it('sends the up once when the end was written but its answer was lost', async () => {
      await failed('08:00:50');
      announce.mockImplementation(async () => {
        const reached = !store.state.losingAnswers;
        announceResults.push(reached);
        return reached;
      });
      store.state.losingAnswers = true;
      await worked('08:02:00');
      store.state.losingAnswers = false;
      await worked('08:02:10');
      await worked('08:02:20');

      expect(announced()).toEqual(['server.down', 'server.up']);
      expect(store.outages[0]?.endedAt).toEqual(at('08:02:00'));
    });

    it('gives up an announcement that keeps failing while the database answers', async () => {
      announce.mockResolvedValue(false);
      await failed('08:00:50');
      for (let i = 0; i < 10; i++) await failed('08:01:00');
      expect(announce).toHaveBeenCalledTimes(5);
    });
  });

  describe('stopping', () => {
    it('lets a check that finishes afterwards change nothing', async () => {
      await failed('08:00:50');
      await stopOutageRecorder();
      setServerHealth.mockClear();

      expect(await worked('08:02:00')).toBe(false);
      expect(await failed('08:02:10')).toBe(false);

      expect(setServerHealth).not.toHaveBeenCalled();
      expect(announced()).toEqual(['server.down']);
      expect(store.outages[0]?.endedAt).toBeNull();
    });

    it('tries once more to write and announce what is owed', async () => {
      await failed('08:00:50');
      store.state.failing = true;
      await worked('08:02:00');
      store.state.failing = false;
      await stopOutageRecorder();

      expect(store.outages).toEqual([expect.objectContaining({ endedAt: at('08:02:00') })]);
      expect(announced()).toEqual(['server.down', 'server.up']);
    });

    it('waits for a check in progress, but not for one that hangs', async () => {
      let finish!: (reached: boolean) => void;
      announce.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        })
      );
      const hanging = failed('08:00:50');
      await vi.advanceTimersByTimeAsync(0);
      let stopped = false;
      const restarted = restart().then(() => {
        stopped = true;
      });

      await vi.advanceTimersByTimeAsync(4_900);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await restarted;
      expect(await failed('08:01:00', 's2')).toBe(true);

      finish(true);
      expect(await hanging).toBe(true);
    });
  });

  describe('after another instance led', () => {
    /** Marked down here with the database gone, then recorded, announced and closed elsewhere. */
    const leadElsewhere = async () => {
      await worked('08:00:00');
      store.state.failing = true;
      vi.setSystemTime(at('08:00:30'));
      await failed('08:00:30');
      await stopOutageRecorder();
      store.state.failing = false;
      store.outages.push({
        id: 'outage-elsewhere',
        serverId: 's1',
        startedAt: at('08:01:00'),
        markedDownAt: at('08:01:10'),
        endedAt: at('08:05:00'),
        endSeen: true,
        reason: 'unreachable',
        streams: [],
      });
      store.runs.push({
        id: 'run-elsewhere',
        startedAt: at('08:01:00'),
        lastAliveAt: at('11:59:50'),
      });
      keys.set('s1', true);
      vi.setSystemTime(at('12:00:00'));
    };

    it('drops what it still owed, since that instance took care of it', async () => {
      await leadElsewhere();
      await startOutageRecorder();
      await vi.advanceTimersByTimeAsync(0);
      await worked('12:00:10');

      expect(announced()).toEqual([]);
      expect(store.outages.map((row) => row.id)).toEqual(['outage-elsewhere']);
    });

    it('decides nothing until it could read whether one did', async () => {
      await leadElsewhere();
      store.state.failing = true;
      await startOutageRecorder();
      expect(await failed('12:00:10')).toBe(false);
      await stopOutageRecorder();
      await startOutageRecorder();
      store.state.failing = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await worked('12:01:10');

      expect(announced()).toEqual([]);
      expect(store.outages).toHaveLength(1);
    });

    it('writes nothing it owed when a server is made historical here meanwhile', async () => {
      await leadElsewhere();
      await endOutageUnseen('s1', at('12:00:00'));

      expect(store.outages).toHaveLength(1);
    });
  });

  it('keeps what it owes through several stops while no other instance led', async () => {
    store.state.failing = true;
    await failed('08:00:50');
    await restart();
    await restart();
    store.state.failing = false;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(announced()).toEqual(['server.down']);
  });

  it('dates no outage from a check that finished after the last run stopped', async () => {
    await stopOutageRecorder();
    noteCheck('s1', true, at('08:00:10'));
    await startOutageRecorder();
    noteCheck('s1', false, at('09:00:00'));
    await failed('09:00:30');

    expect(store.outages[0]?.startedAt).toEqual(at('09:00:00'));
  });

  describe('a server that stops being checked', () => {
    it('has its outage ended silently and not seen, and starts clean', async () => {
      await worked('08:00:10');
      await failed('08:00:50');
      await endOutageUnseen('s1', at('08:10:00'));

      expect(store.outages[0]).toMatchObject({ endedAt: at('08:10:00'), endSeen: false });
      expect(announced()).toEqual(['server.down']);

      keys.clear();
      await failed('08:12:00');
      expect(store.outages[1]?.startedAt).toEqual(at('08:12:00'));
    });

    it('keeps an exact end that was still to be written', async () => {
      await failed('08:00:50');
      store.state.failing = true;
      await worked('08:02:00');
      store.state.failing = false;
      await endOutageUnseen('s1', at('08:10:00'));

      expect(store.outages[0]).toMatchObject({ endedAt: at('08:02:00'), endSeen: true });
    });

    it('is forgotten within a minute when another instance made the switch', async () => {
      await worked('08:00:10');
      mockLiveIds.mockReturnValue(['s2']);
      await failed('08:00:20');
      expect(store.outages).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      mockLiveIds.mockReturnValue(['s1', 's2']);
      keys.clear();
      await failed('08:12:00');

      expect(store.outages[0]?.startedAt).toEqual(at('08:12:00'));
    });
  });

  it('decides nothing until the open outages of the last run could be read', async () => {
    await failed('08:00:50');
    await stopOutageRecorder();
    store.state.failing = true;
    await expect(startOutageRecorder()).resolves.toBeUndefined();
    expect(await worked('08:02:00')).toBe(false);
    store.state.failing = false;
    await worked('08:02:10');
    await vi.advanceTimersByTimeAsync(60_000);
    await worked('08:03:10');

    expect(announced()).toEqual(['server.down', 'server.up']);
    expect(store.outages[0]).toMatchObject({ endedAt: at('08:02:10') });
  });
});
