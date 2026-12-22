/**
 * The end of a sync run: what goes out at once, what a rule with a wait holds back, and how
 * many shows and other changes one run may spend its budget on.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockMediaAddedRules = vi.fn();
const mockDispatchMediaAdded = vi.fn();
const mockDispatchMediaUpgraded = vi.fn();
vi.mock('../../automations/events/producers.js', () => ({
  mediaAddedRules: (...args: unknown[]) => mockMediaAddedRules(...args),
  dispatchMediaAdded: (...args: unknown[]) => mockDispatchMediaAdded(...args),
  dispatchMediaUpgraded: (...args: unknown[]) => mockDispatchMediaUpgraded(...args),
}));

const mockAddToHold = vi.fn();
vi.mock('../mediaHold.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mediaHold.js')>()),
  addToHold: (...args: unknown[]) => mockAddToHold(...args),
}));

const mockArmMediaAnnounce = vi.fn();
const mockSendHeldBatch = vi.fn();
vi.mock('../../../jobs/mediaAnnounceQueue.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../jobs/mediaAnnounceQueue.js')>()),
  armMediaAnnounce: (...args: unknown[]) => mockArmMediaAnnounce(...args),
  sendHeldBatch: (...args: unknown[]) => mockSendHeldBatch(...args),
}));

const mockSeasonRows = vi.fn();
vi.mock('../../../db/client.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => mockSeasonRows() as unknown }) }),
  },
}));

import {
  MEDIA_ANNOUNCE_CAP,
  collectMediaChanges,
  createAnnounceRun,
  type MediaAnnounceRun,
  type SyncedMediaRow,
} from '../mediaAnnounce.js';
import { flushMediaAnnounceRun } from '../mediaAnnounceFlush.js';
import {
  announceFor,
  collectedOf,
  firstSeen,
  priorOf,
  quality,
  runWithBudget,
  server,
  synced,
} from './mediaAnnounceFixtures.js';

describe('collectMediaChanges and flushMediaAnnounceRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('dispatches one event per change and spends the run budget', async () => {
    const run = runWithBudget(2);
    const rows = [
      synced({ firstSeenAt: firstSeen }),
      synced({ id: 'item-2', ratingKey: 'rk-2', quality: quality({ resolution: '4k' }) }),
      synced({ id: 'item-3', ratingKey: 'rk-3', firstSeenAt: firstSeen }),
    ];
    const prior = priorOf([
      ['rk-2', { quality: quality() }],
      ['rk-3', { quality: quality() }],
    ]);

    collectMediaChanges({ announce: announceFor(run), libraryId: '1', rows, prior, firstSeen });
    await flushMediaAnnounceRun(run);

    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({
        libraryItemId: 'item-1',
        ratingKey: 'rk-1',
        title: 'Cars',
        type: 'movie',
        year: 2006,
        libraryId: '1',
        libraryName: 'Movies',
        quality: quality(),
      }),
    });
    expect(mockDispatchMediaUpgraded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({ libraryItemId: 'item-2' }),
      from: quality(),
      changed: ['resolution'],
    });
    expect(run.budget).toEqual({ remaining: 0, suppressed: 1 });
  });

  it('spends no slot on an upgrade nothing listens for', async () => {
    const run = runWithBudget(1);
    const rows = [
      synced({ quality: quality({ resolution: '4k' }) }),
      synced({ id: 'item-2', ratingKey: 'rk-2', firstSeenAt: firstSeen }),
    ];
    const prior = priorOf([['rk-1', { quality: quality() }]]);

    collectMediaChanges({
      announce: announceFor(run, { added: true, upgraded: false }),
      libraryId: '1',
      rows,
      prior,
      firstSeen,
    });
    await flushMediaAnnounceRun(run);

    expect(mockDispatchMediaUpgraded).not.toHaveBeenCalled();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith(
      expect.objectContaining({ media: expect.objectContaining({ libraryItemId: 'item-2' }) })
    );
    expect(run.budget).toEqual({ remaining: 0, suppressed: 0 });
  });

  it('dispatches nothing once the budget is spent', async () => {
    const run = runWithBudget(0);

    collectMediaChanges({
      announce: announceFor(run),
      libraryId: '1',
      rows: [synced({ firstSeenAt: firstSeen })],
      prior: priorOf([]),
      firstSeen,
    });
    await flushMediaAnnounceRun(run);

    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
    expect(run.budget).toEqual({ remaining: 0, suppressed: 1 });
  });

  it('carries the episode count a season absorbed onto the dispatched subject', async () => {
    mockMediaAddedRules.mockResolvedValue([{ automationId: 'a', waitMs: 0 }]);
    const run = runWithBudget(MEDIA_ANNOUNCE_CAP);
    const season = synced({
      id: 'season-1',
      ratingKey: 'season-rk',
      firstSeenAt: firstSeen,
      title: 'Season 1',
      mediaType: 'season',
      parentTitle: 'Murderbot',
      parentRatingKey: 'show-rk',
      parentIndex: 1,
    });
    const episodes = [1, 2].map((n) =>
      synced({
        id: `ep-${String(n)}`,
        ratingKey: `ep-rk-${String(n)}`,
        firstSeenAt: firstSeen,
        title: `Episode ${String(n)}`,
        mediaType: 'episode',
        grandparentTitle: 'Murderbot',
        grandparentRatingKey: 'show-rk',
        parentRatingKey: 'season-rk',
        parentIndex: 1,
        itemIndex: n,
      })
    );

    collectMediaChanges({
      announce: announceFor(run),
      libraryId: '1',
      rows: [...episodes, season],
      prior: priorOf([]),
      firstSeen,
    });
    await flushMediaAnnounceRun(run);

    expect(mockDispatchMediaAdded).toHaveBeenCalledOnce();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({ ratingKey: 'season-rk', addedEpisodeCount: 2 }),
      only: ['a'],
    });
  });
});

describe('flushMediaAnnounceRun', () => {
  const rules = (list: Array<{ automationId: string; waitMs: number }>) => {
    mockMediaAddedRules.mockResolvedValue(list);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    rules([]);
    mockAddToHold.mockImplementation(async () => ({ openedAt: Date.now() }));
    mockArmMediaAnnounce.mockResolvedValue(undefined);
    mockSeasonRows.mockResolvedValue([]);
    mockSendHeldBatch.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const episode = (n: number, show = 'show-rk') =>
    synced({
      id: `${show}-ep-${String(n)}`,
      ratingKey: `${show}-ep-rk-${String(n)}`,
      firstSeenAt: firstSeen,
      title: `Episode ${String(n)}`,
      mediaType: 'episode',
      grandparentTitle: 'Murderbot',
      parentTitle: 'Season 1',
      grandparentRatingKey: show,
      parentRatingKey: `${show}-season-1`,
      parentIndex: 1,
      itemIndex: n,
    });

  const movie = (n: number) =>
    synced({
      id: `movie-${String(n)}`,
      ratingKey: `movie-rk-${String(n)}`,
      firstSeenAt: firstSeen,
    });

  const runWith = (rows: SyncedMediaRow[]): MediaAnnounceRun => {
    const run = createAnnounceRun(server);
    run.collected = collectedOf(rows);
    return run;
  };

  const dispatchedIds = () =>
    mockDispatchMediaAdded.mock.calls.map(
      ([args]) => (args as { media: { libraryItemId: string } }).media.libraryItemId
    );

  it('sends a movie to every rule at once and holds an episode for a rule with a wait', async () => {
    rules([{ automationId: 'a', waitMs: 120_000 }]);

    await flushMediaAnnounceRun(runWith([movie(1), episode(1)]));

    expect(mockDispatchMediaAdded).toHaveBeenCalledOnce();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({ libraryItemId: 'movie-1' }),
    });
    expect(mockAddToHold).toHaveBeenCalledWith(
      { serverId: server.id, showKey: 'show-rk', automationId: 'a' },
      [{ libraryItemId: 'show-rk-ep-1', libraryId: '1', libraryName: 'Shows' }],
      expect.any(Number)
    );
  });

  it('dispatches episodes at once to a rule whose wait is 0, and only to it', async () => {
    rules([
      { automationId: 'a', waitMs: 0 },
      { automationId: 'b', waitMs: 120_000 },
    ]);

    await flushMediaAnnounceRun(runWith([episode(1), episode(2)]));

    expect(mockDispatchMediaAdded).toHaveBeenCalledOnce();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({
        libraryItemId: 'show-rk-ep-1',
        addedEpisodeNumbers: [1, 2],
      }),
      only: ['a'],
    });
    expect(mockAddToHold).toHaveBeenCalledOnce();
    expect(mockAddToHold).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 'b' }),
      expect.any(Array),
      expect.any(Number)
    );
  });

  it("holds one batch per rule with a wait and arms each with that rule's delay", async () => {
    rules([
      { automationId: 'a', waitMs: 120_000 },
      { automationId: 'b', waitMs: 300_000 },
    ]);

    await flushMediaAnnounceRun(runWith([episode(1), episode(2)]));

    expect(mockAddToHold).toHaveBeenCalledTimes(2);
    expect(mockArmMediaAnnounce).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 'a' }),
      120_000
    );
    expect(mockArmMediaAnnounce).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 'b' }),
      300_000
    );
    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
  });

  it('spends one slot per show and one per other change, and suppresses past 20', async () => {
    rules([{ automationId: 'a', waitMs: 120_000 }]);
    const movies = Array.from({ length: MEDIA_ANNOUNCE_CAP - 1 }, (_, n) => movie(n));
    const run = runWith([
      episode(1),
      ...movies,
      episode(2),
      episode(1, 'other-show-rk'),
      movie(99),
    ]);

    await flushMediaAnnounceRun(run);

    expect(dispatchedIds()).toEqual(movies.map((row) => row.id));
    expect(mockAddToHold).toHaveBeenCalledOnce();
    expect(mockAddToHold).toHaveBeenCalledWith(
      expect.objectContaining({ showKey: 'show-rk' }),
      [
        expect.objectContaining({ libraryItemId: 'show-rk-ep-1' }),
        expect.objectContaining({ libraryItemId: 'show-rk-ep-2' }),
      ],
      expect.any(Number)
    );
    expect(run.budget).toEqual({ remaining: 0, suppressed: 2 });
  });

  it('dispatches at once to the rule when the hold cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rules([
      { automationId: 'a', waitMs: 120_000 },
      { automationId: 'b', waitMs: 120_000 },
    ]);
    mockAddToHold.mockRejectedValueOnce(new Error('redis down'));

    await flushMediaAnnounceRun(runWith([episode(1), episode(2)]));

    expect(mockDispatchMediaAdded).toHaveBeenCalledOnce();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith(
      expect.objectContaining({
        media: expect.objectContaining({ addedEpisodeNumbers: [1, 2] }),
        only: ['a'],
      })
    );
    expect(mockArmMediaAnnounce).toHaveBeenCalledOnce();
    expect(mockSendHeldBatch).not.toHaveBeenCalled();
  });

  it('sends the whole held batch, not the rows of the run, when its timer cannot be armed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rules([{ automationId: 'a', waitMs: 120_000 }]);
    mockArmMediaAnnounce.mockRejectedValueOnce(new Error('queue not running'));

    await flushMediaAnnounceRun(runWith([episode(1), episode(2)]));

    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
    expect(mockSendHeldBatch).toHaveBeenCalledWith({
      serverId: server.id,
      showKey: 'show-rk',
      automationId: 'a',
    });
  });

  it('leaves the batch for the next arm when that send fails too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rules([
      { automationId: 'a', waitMs: 120_000 },
      { automationId: 'b', waitMs: 120_000 },
    ]);
    mockArmMediaAnnounce.mockRejectedValueOnce(new Error('queue not running'));
    mockSendHeldBatch.mockRejectedValueOnce(new Error('redis down'));

    await expect(flushMediaAnnounceRun(runWith([episode(1)]))).resolves.toBeUndefined();

    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
    expect(mockArmMediaAnnounce).toHaveBeenLastCalledWith(
      expect.objectContaining({ automationId: 'b' }),
      120_000
    );
  });

  it("names a merged batch after its season's row", async () => {
    rules([{ automationId: 'a', waitMs: 0 }]);
    mockSeasonRows.mockResolvedValue([
      { ratingKey: 'show-rk-season-1', title: 'Arrival', mediaId: 'season-media' },
    ]);
    const run = runWith([episode(6), episode(5), episode(7)]);

    await flushMediaAnnounceRun(run);

    expect(mockDispatchMediaAdded).toHaveBeenCalledOnce();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({
        libraryItemId: 'show-rk-ep-5',
        title: 'Arrival',
        addedEpisodeNumbers: [5, 6, 7],
        seasonMediaId: 'season-media',
      }),
      only: ['a'],
    });
    expect(mockAddToHold).not.toHaveBeenCalled();
    expect(run.budget.remaining).toBe(MEDIA_ANNOUNCE_CAP - 1);
  });

  it('dispatches to every rule at once when the rules cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockMediaAddedRules.mockRejectedValue(new Error('db down'));

    await expect(flushMediaAnnounceRun(runWith([episode(1)]))).resolves.toBeUndefined();

    expect(mockAddToHold).not.toHaveBeenCalled();
    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({ libraryItemId: 'show-rk-ep-1' }),
    });
  });

  it('names a merged batch by its parent title when the season cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rules([{ automationId: 'a', waitMs: 0 }]);
    mockSeasonRows.mockRejectedValue(new Error('db down'));

    await expect(flushMediaAnnounceRun(runWith([episode(1), episode(2)]))).resolves.toBeUndefined();

    expect(mockDispatchMediaAdded).toHaveBeenCalledWith({
      server,
      media: expect.objectContaining({ title: 'Season 1', seasonMediaId: null }),
      only: ['a'],
    });
  });

  it('leaves upgrades untouched', async () => {
    rules([{ automationId: 'a', waitMs: 120_000 }]);
    const run = createAnnounceRun(server);
    run.collected = [
      {
        change: {
          kind: 'upgraded',
          row: episode(1),
          from: quality({ resolution: '720p' }),
          changed: ['resolution'],
        },
        libraryId: '1',
        libraryName: 'Shows',
      },
    ];

    await flushMediaAnnounceRun(run);

    expect(mockAddToHold).not.toHaveBeenCalled();
    expect(mockDispatchMediaUpgraded).toHaveBeenCalledWith(
      expect.objectContaining({ media: expect.objectContaining({ libraryItemId: 'show-rk-ep-1' }) })
    );
  });

  it("arms with the rule's wait as it stands at that sync", async () => {
    rules([{ automationId: 'a', waitMs: 120_000 }]);
    await flushMediaAnnounceRun(runWith([episode(1)]));
    rules([{ automationId: 'a', waitMs: 300_000 }]);
    await flushMediaAnnounceRun(runWith([episode(2)]));

    expect(mockArmMediaAnnounce).toHaveBeenLastCalledWith(
      expect.objectContaining({ automationId: 'a' }),
      300_000
    );
  });
});
