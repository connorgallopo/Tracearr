/**
 * The library-sync diff behind the two media triggers: which rows count as added,
 * which count as an upgrade, and how many of them one sync run may announce.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockMediaListeners = vi.fn();
const mockDispatchMediaAdded = vi.fn();
vi.mock('../../automations/events/producers.js', () => ({
  mediaListeners: (...args: unknown[]) => mockMediaListeners(...args),
  dispatchMediaAdded: (...args: unknown[]) => mockDispatchMediaAdded(...args),
}));

const mockSeasonRows = vi.fn();
vi.mock('../../../db/client.js', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => mockSeasonRows() as unknown }) }),
  },
}));

import {
  MEDIA_ANNOUNCE_CAP,
  collapseMediaChanges,
  collectMediaChanges,
  createAnnounceRun,
  createMediaAnnounce,
  diffMediaChanges,
  dispatchMediaChanges,
  seasonRefsFor,
  showKeyOf,
  subjectOf,
  type SyncedMediaRow,
} from '../mediaAnnounce.js';
import {
  announceFor,
  both,
  collectedOf,
  firstSeen,
  priorOf,
  quality,
  runWithBudget,
  server,
  synced,
} from './mediaAnnounceFixtures.js';

describe('diffMediaChanges', () => {
  it('reads a row first seen in this call as an addition', () => {
    const rows = [synced({ firstSeenAt: firstSeen })];

    const { changes } = diffMediaChanges({
      rows,
      prior: priorOf([]),
      firstSeen,
      budget: 10,
      listening: both,
    });

    expect(changes).toEqual([{ kind: 'added', row: rows[0] }]);
  });

  it('reads a changed quality column as an upgrade and names the fields that moved', () => {
    const rows = [synced({ quality: quality({ resolution: '4k', fileSize: 40_000_000_000 }) })];
    const prior = priorOf([['rk-1', { quality: quality() }]]);

    const { changes } = diffMediaChanges({ rows, prior, firstSeen, budget: 10, listening: both });

    expect(changes).toEqual([
      {
        kind: 'upgraded',
        row: rows[0],
        from: quality(),
        changed: ['resolution', 'fileSize'],
      },
    ]);
  });

  it('announces a drop too: the trigger is named for the common case', () => {
    const rows = [synced({ quality: quality({ resolution: '720p' }) })];
    const prior = priorOf([['rk-1', { quality: quality() }]]);

    const { changes } = diffMediaChanges({ rows, prior, firstSeen, budget: 10, listening: both });

    expect(changes[0]).toMatchObject({ kind: 'upgraded', changed: ['resolution'] });
  });

  it('ignores a column arriving and a column disappearing', () => {
    const appeared = [synced({ quality: quality({ dynamicRange: 'hdr10' }) })];
    const appearedPrior = priorOf([['rk-1', { quality: quality({ dynamicRange: null }) }]]);
    expect(
      diffMediaChanges({
        rows: appeared,
        prior: appearedPrior,
        firstSeen,
        budget: 10,
        listening: both,
      }).changes
    ).toEqual([]);

    const vanished = [synced({ quality: quality({ dynamicRange: null }) })];
    const vanishedPrior = priorOf([['rk-1', { quality: quality({ dynamicRange: 'hdr10' }) }]]);
    expect(
      diffMediaChanges({
        rows: vanished,
        prior: vanishedPrior,
        firstSeen,
        budget: 10,
        listening: both,
      }).changes
    ).toEqual([]);
  });

  it('says nothing about an identical signature or a revived tombstone', () => {
    const rows = [synced()];
    const prior = priorOf([['rk-1', { quality: quality() }]]);

    expect(
      diffMediaChanges({ rows, prior, firstSeen, budget: 10, listening: both }).changes
    ).toEqual([]);
  });

  it('stops at the budget and counts what it dropped', () => {
    const rows = Array.from({ length: MEDIA_ANNOUNCE_CAP + 1 }, (_, index) =>
      synced({ id: `item-${index}`, ratingKey: `rk-${index}`, firstSeenAt: firstSeen })
    );

    const { changes, suppressed } = diffMediaChanges({
      rows,
      prior: priorOf([]),
      firstSeen,
      budget: MEDIA_ANNOUNCE_CAP,
      listening: both,
    });

    expect(changes).toHaveLength(MEDIA_ANNOUNCE_CAP);
    expect(suppressed).toBe(1);
  });
});

describe('createMediaAnnounce', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMediaListeners.mockResolvedValue(both);
  });

  it('announces nothing on a first sync, and never probes the library when nothing listens', async () => {
    const isFirstSync = vi.fn().mockResolvedValue(true);
    const run = createAnnounceRun(server);

    expect(await createMediaAnnounce({ run, libraryName: 'Movies', isFirstSync })).toBeNull();
    expect(isFirstSync).toHaveBeenCalledOnce();

    mockMediaListeners.mockResolvedValue({ added: false, upgraded: false });
    expect(await createMediaAnnounce({ run, libraryName: 'Movies', isFirstSync })).toBeNull();
    expect(isFirstSync).toHaveBeenCalledOnce();
  });

  it('shares one budget across every library of the run', async () => {
    const run = createAnnounceRun(server);
    const isFirstSync = vi.fn().mockResolvedValue(false);

    const movies = await createMediaAnnounce({ run, libraryName: 'Movies', isFirstSync });
    const shows = await createMediaAnnounce({ run, libraryName: 'Shows', isFirstSync });

    expect(movies?.libraryName).toBe('Movies');
    expect(shows?.budget).toBe(movies?.budget);
    expect(run.budget.remaining).toBe(MEDIA_ANNOUNCE_CAP);
  });
});

describe('collectMediaChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('holds changes until the run flushes', () => {
    const run = runWithBudget(2);

    collectMediaChanges({
      announce: announceFor(run),
      libraryId: '1',
      rows: [synced({ firstSeenAt: firstSeen })],
      prior: priorOf([]),
      firstSeen,
    });

    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
    expect(run.collected).toHaveLength(1);
  });
});

describe('collapseMediaChanges', () => {
  const season = (overrides: Partial<SyncedMediaRow> = {}) =>
    synced({
      id: 'season-1',
      ratingKey: 'season-rk',
      title: 'Season 1',
      mediaType: 'season',
      parentTitle: 'Murderbot',
      parentRatingKey: 'show-rk',
      parentIndex: 1,
      ...overrides,
    });

  const episode = (n: number, overrides: Partial<SyncedMediaRow> = {}) =>
    synced({
      id: `ep-${String(n)}`,
      ratingKey: `ep-rk-${String(n)}`,
      title: `Episode ${String(n)}`,
      mediaType: 'episode',
      grandparentTitle: 'Murderbot',
      grandparentRatingKey: 'show-rk',
      parentRatingKey: 'season-rk',
      parentIndex: 1,
      itemIndex: n,
      ...overrides,
    });

  it("folds a season's episodes into it as a count", () => {
    const { announced, absorbed } = collapseMediaChanges(
      collectedOf([episode(1), episode(2), episode(3), season()])
    );

    expect(absorbed).toBe(3);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.addedEpisodeCount).toBe(3);
    expect(announced[0]?.collected.change.row.ratingKey).toBe('season-rk');
  });

  it('matches episodes to a season by show and season number when the season key is missing', () => {
    const legacy = episode(1, { parentRatingKey: null });

    const { announced, absorbed } = collapseMediaChanges(collectedOf([legacy, season()]));

    expect(absorbed).toBe(1);
    expect(announced[0]?.addedEpisodeCount).toBe(1);
  });

  it('leaves an episode alone when its season was not added in the same run', () => {
    const { announced, absorbed } = collapseMediaChanges(collectedOf([episode(4)]));

    expect(absorbed).toBe(0);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.addedEpisodeCount).toBeUndefined();
    expect(announced[0]?.collected.change.row.ratingKey).toBe('ep-rk-4');
  });

  it('drops a show whose seasons are announcing, since those name it anyway', () => {
    const show = synced({
      id: 'show-1',
      ratingKey: 'show-rk',
      title: 'Murderbot',
      mediaType: 'show',
    });

    const { announced } = collapseMediaChanges(collectedOf([show, season(), episode(1)]));

    expect(announced).toHaveLength(1);
    expect(announced[0]?.collected.change.row.ratingKey).toBe('season-rk');
  });

  it('announces a season with no episodes of its own as a count of zero', () => {
    const { announced } = collapseMediaChanges(collectedOf([season()]));

    expect(announced).toHaveLength(1);
    expect(announced[0]?.addedEpisodeCount).toBe(0);
  });

  it('keeps a movie untouched', () => {
    const { announced, absorbed } = collapseMediaChanges(collectedOf([synced()]));

    expect(absorbed).toBe(0);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.addedEpisodeCount).toBeUndefined();
  });

  it('merges episodes under a season the batch did not add into one change', () => {
    const { announced, absorbed } = collapseMediaChanges(
      collectedOf([episode(7), episode(5), episode(6)])
    );

    expect(absorbed).toBe(2);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.collected.change.row.ratingKey).toBe('ep-rk-5');
    expect(announced[0]?.addedEpisodeCount).toBe(3);
    expect(announced[0]?.addedEpisodeNumbers).toEqual([5, 6, 7]);
  });

  it('keeps two seasons of one show apart', () => {
    const s2 = { parentRatingKey: 'season-2-rk', parentIndex: 2 };

    const { announced } = collapseMediaChanges(
      collectedOf([
        episode(1),
        episode(2),
        episode(1, { ...s2, id: 'x1', ratingKey: 'x1' }),
        episode(2, { ...s2, id: 'x2', ratingKey: 'x2' }),
      ])
    );

    expect(announced.map((a) => a.addedEpisodeNumbers)).toEqual([
      [1, 2],
      [1, 2],
    ]);
  });

  it('drops duplicate and null episode numbers from the list and still counts every row', () => {
    const { announced } = collapseMediaChanges(
      collectedOf([
        episode(2),
        episode(2, { id: 'dup', ratingKey: 'dup' }),
        episode(9, { itemIndex: null, id: 'n', ratingKey: 'n' }),
      ])
    );

    expect(announced[0]?.addedEpisodeCount).toBe(3);
    expect(announced[0]?.addedEpisodeNumbers).toEqual([2]);
  });

  it('leaves episodes unmerged when the season key is missing', () => {
    const keyless = { parentRatingKey: null };

    const { announced } = collapseMediaChanges(
      collectedOf([episode(1, keyless), episode(2, keyless)])
    );

    expect(announced).toHaveLength(2);
    expect(announced.map((change) => change.addedEpisodeNumbers)).toEqual([undefined, undefined]);
  });

  it('lets a new season absorb its episodes while an older season merges its own', () => {
    const older = { parentRatingKey: 'season-0-rk', parentIndex: 0 };

    const { announced, absorbed } = collapseMediaChanges(
      collectedOf([
        episode(1),
        episode(4, { ...older, id: 'sp-4', ratingKey: 'sp-4' }),
        episode(2),
        episode(3, { ...older, id: 'sp-3', ratingKey: 'sp-3' }),
        season(),
      ])
    );

    expect(absorbed).toBe(3);
    expect(announced).toEqual([
      expect.objectContaining({ addedEpisodeCount: 2, addedEpisodeNumbers: [3, 4] }),
      { collected: expect.anything(), addedEpisodeCount: 2 },
    ]);
    expect(announced[0]?.collected.change.row.ratingKey).toBe('sp-3');
    expect(announced[1]?.collected.change.row.ratingKey).toBe('season-rk');
  });
});

describe('showKeyOf', () => {
  it('reads the show off an episode, a season and the show itself', () => {
    const row = (overrides: Partial<SyncedMediaRow>) =>
      synced({ ratingKey: 'own-rk', ...overrides });

    expect(showKeyOf(row({ mediaType: 'episode', grandparentRatingKey: 'show-rk' }))).toBe(
      'show-rk'
    );
    expect(showKeyOf(row({ mediaType: 'season', parentRatingKey: 'show-rk' }))).toBe('show-rk');
    expect(showKeyOf(row({ mediaType: 'show' }))).toBe('own-rk');
    expect(showKeyOf(row({ mediaType: 'episode', grandparentRatingKey: null }))).toBe('own-rk');
  });
});

describe('a merged batch of episodes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const lycoris = (n: number) =>
    synced({
      id: `ep-${String(n)}`,
      ratingKey: `ep-rk-${String(n)}`,
      mediaId: `ep-media-${String(n)}`,
      firstSeenAt: firstSeen,
      title: `Episode ${String(n)}`,
      mediaType: 'episode',
      grandparentTitle: 'Lycoris Recoil',
      parentTitle: 'Specials',
      grandparentRatingKey: 'show-rk',
      parentRatingKey: 'season-0-rk',
      parentIndex: 0,
      itemIndex: n,
    });

  it('reads no season when nothing merged', async () => {
    const { announced } = collapseMediaChanges(collectedOf([lycoris(5)]));

    expect(await seasonRefsFor('server-1', announced)).toEqual(new Map());
    expect(mockSeasonRows).not.toHaveBeenCalled();
  });

  it("titles the subject with its season's title and carries the season's media id", async () => {
    mockSeasonRows.mockResolvedValue([
      { ratingKey: 'season-0-rk', title: 'Season 0', mediaId: 'season-media' },
    ]);
    const { announced } = collapseMediaChanges(collectedOf([lycoris(6), lycoris(5)]));
    const [merged] = announced;
    if (!merged) throw new Error('expected a merged change');

    const seasons = await seasonRefsFor('server-1', announced);
    const media = subjectOf(merged.collected, merged, seasons.get('season-0-rk'));

    expect(media).toMatchObject({
      libraryItemId: 'ep-5',
      type: 'episode',
      title: 'Season 0',
      itemIndex: 5,
      addedEpisodeCount: 2,
      addedEpisodeNumbers: [5, 6],
      seasonMediaId: 'season-media',
    });
  });

  it('falls back to the parent title when the season row is gone', () => {
    const { announced } = collapseMediaChanges(collectedOf([lycoris(5), lycoris(6)]));
    const [merged] = announced;
    if (!merged) throw new Error('expected a merged change');

    expect(subjectOf(merged.collected, merged)).toMatchObject({
      title: 'Specials',
      seasonMediaId: null,
    });
  });

  it('leaves a single episode with its own title and no merged fields', () => {
    const { announced } = collapseMediaChanges(collectedOf([lycoris(5)]));
    const [single] = announced;
    if (!single) throw new Error('expected one change');

    const media = subjectOf(single.collected, single);

    expect(media.title).toBe('Episode 5');
    expect(media).not.toHaveProperty('addedEpisodeNumbers');
    expect(media).not.toHaveProperty('seasonMediaId');
  });

  it('throws on a failed season read when the send needs the seasons, before dispatching', async () => {
    mockSeasonRows.mockRejectedValue(new Error('db down'));

    await expect(
      dispatchMediaChanges({
        server,
        collected: collectedOf([lycoris(5), lycoris(6)]),
        only: ['a'],
        seasonsRequired: true,
      })
    ).rejects.toThrow('db down');
    expect(mockDispatchMediaAdded).not.toHaveBeenCalled();
  });
});
