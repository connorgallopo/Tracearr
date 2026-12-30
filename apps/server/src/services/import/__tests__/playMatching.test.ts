import { describe, expect, it } from 'vitest';
import { matchPlays, type MatchablePlay } from '../playMatching.js';

const HOUR = 3_600_000;
const START = Date.UTC(2024, 1, 1);

const at = (hours: number, more: Partial<MatchablePlay> = {}): MatchablePlay => ({
  person: 'ann',
  itemId: 'film-1',
  title: 'Film',
  seriesTitle: null,
  startedAt: new Date(START + hours * HOUR),
  durationMs: HOUR,
  ...more,
});

const hoursOf = (matches: Map<MatchablePlay, MatchablePlay | null>) =>
  [...matches].map(([play, recording]) =>
    [play, recording].map((side) => side && (side.startedAt.getTime() - START) / HOUR)
  );

describe('matchPlays', () => {
  it('takes the nearer recording when there is one too many', async () => {
    expect(hoursOf(await matchPlays([at(20)], [at(17), at(20), at(22)]))).toEqual([[20, 20]]);
    expect(hoursOf(await matchPlays([at(17), at(20), at(22)], [at(20)]))).toEqual([[20, 20]]);
  });

  it.each([5, 11])('leaves none over when all plugin times are off by %i hours', async (off) => {
    // One track played at uneven times, 12 times in 4 days
    const hours = [0, 1, 2, 11, 24, 25, 37, 50, 51, 74, 75, 95];
    const matches = await matchPlays(
      hours.map((hour) => at(hour - off)),
      hours.map((hour) => at(hour))
    );

    expect(matches.size).toBe(hours.length);
  });

  it('goes by the title where the ids differ, and gives a recording to the same id first', async () => {
    const byId = at(1);
    const byTitle = at(0, { itemId: 'old-id' });
    const recordings = [at(0), at(1, { itemId: null, title: 'film!' })];

    const matches = await matchPlays([byTitle, byId], recordings);

    expect(matches.get(byId)).toBe(recordings[0]);
    expect(matches.get(byTitle)).toBe(recordings[1]);
  });

  it('reads the series and numbers in the name the plugin gives an episode', async () => {
    const plugin = at(0, { itemId: 'a', title: 'Show - s01e02 - Pilot' });
    const recording = (episodeNumber: number) =>
      at(0, { itemId: 'b', title: 'Pilot', seriesTitle: 'Show', seasonNumber: 1, episodeNumber });

    expect((await matchPlays([plugin], [recording(2)])).size).toBe(1);
    expect((await matchPlays([plugin], [recording(3)])).size).toBe(0);
  });

  it('matches nobody else, no other title and no play without one', async () => {
    const others = [
      at(0, { person: 'bob' }),
      at(0, { itemId: 'b', title: 'Other' }),
      at(0, { itemId: 'b', seriesTitle: 'Show' }),
      at(0, { itemId: null, title: null }),
    ];

    expect((await matchPlays([at(0), at(0, { itemId: null, title: null })], others)).size).toBe(0);
  });

  it('shares a recording of the same id when asked to, and never one of the same title', async () => {
    const rows = [at(0), at(1), at(2, { itemId: 'old' }), at(3, { itemId: 'old' })];
    const recordings = [at(0), at(2, { itemId: 'new' })];

    expect((await matchPlays(rows, recordings, { sharesRecordings: true })).size).toBe(3);
    expect((await matchPlays(rows, recordings)).size).toBe(2);
  });
});
