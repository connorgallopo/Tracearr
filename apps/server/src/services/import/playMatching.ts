/**
 * Finds the plays that both the Playback Reporting plugin and a recording have: of one person, of
 * one item, around the same time. The item is known by its id, or by its title where the id
 * changed: Jellystat moves its own plays to a replaced item, and plays from before a move or
 * without their episode are stored under no id or the show's.
 */

import { normalizeTitle } from '../library/mediaMatchKey.js';
import { createPause } from '../../lib/eventLoopPause.js';
import { isNearPluginPlay, parseEpisodeItemName } from './jellystatActivity.js';
import { accountIdKey } from './userMapping.js';

export interface MatchablePlay {
  person: string;
  itemId: string | null;
  title: string | null;
  seriesTitle: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  startedAt: Date;
  durationMs: number;
}

type KeyOf = (play: MatchablePlay) => string | null;

function idKey({ person, itemId }: MatchablePlay): string | null {
  return itemId ? `${person} ${accountIdKey(itemId)}` : null;
}

/** A play by its title, and by its season and episode where they are known */
function describe(play: MatchablePlay): { title: string | null; numbers: string | null } {
  const { person, seriesTitle, seasonNumber, episodeNumber } = play;
  const named = seriesTitle ? null : parseEpisodeItemName(play.title ?? '');
  const title = normalizeTitle(named?.title ?? play.title ?? '');
  const season = seasonNumber ?? named?.season;
  const episode = episodeNumber ?? named?.episode;
  return {
    title: title
      ? `${person} ${normalizeTitle(seriesTitle ?? named?.series ?? '')} ${title}`
      : null,
    numbers: season == null || episode == null ? null : `${season}x${episode}`,
  };
}

/** How far a recording is from the plugin's play, infinitely when it cannot be the same one */
function distance(pluginPlay: MatchablePlay | undefined, recording: MatchablePlay | undefined) {
  if (!pluginPlay || !recording || !isNearPluginPlay(pluginPlay, recording.startedAt)) {
    return Infinity;
  }
  return Math.abs(pluginPlay.startedAt.getTime() - recording.startedAt.getTime());
}

/**
 * Pairs plays of one item, both sides in order of time. Taking the first that fits leaves the
 * fewest over when the plugin's times are off by some hours. Where one side has more, each pair
 * then takes the nearer of the plays left free beside it.
 */
function pairInOrder<P extends MatchablePlay, R extends MatchablePlay>(
  pluginPlays: P[],
  recordings: R[]
): [P, R][] {
  const pairs: { p: number; r: number }[] = [];
  const apart = (p: number, r: number) => distance(pluginPlays[p], recordings[r]);
  for (let p = 0, r = 0; ;) {
    const pluginPlay = pluginPlays[p];
    const recording = recordings[r];
    if (!pluginPlay || !recording) break;
    if (distance(pluginPlay, recording) !== Infinity) pairs.push({ p: p++, r: r++ });
    else if (recording.startedAt < pluginPlay.startedAt) r++;
    else p++;
  }

  let freeP = pluginPlays.length;
  let freeR = recordings.length;
  for (const pair of pairs.toReversed()) {
    while (pair.r + 1 < freeR && apart(pair.p, pair.r + 1) < apart(pair.p, pair.r)) pair.r++;
    while (pair.p + 1 < freeP && apart(pair.p + 1, pair.r) < apart(pair.p, pair.r)) pair.p++;
    freeP = pair.p;
    freeR = pair.r;
  }
  return pairs.flatMap(({ p, r }) => {
    const pluginPlay = pluginPlays[p];
    const recording = recordings[r];
    return pluginPlay && recording ? [[pluginPlay, recording] as [P, R]] : [];
  });
}

/** Whether any of these recordings, in order of time, can be the plugin's play */
function hasNearRecording(pluginPlay: MatchablePlay, recordings: MatchablePlay[]): boolean {
  let low = 0;
  let high = recordings.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const recording = recordings[middle];
    if (recording && recording.startedAt < pluginPlay.startedAt) low = middle + 1;
    else high = middle;
  }
  return (
    Math.min(distance(pluginPlay, recordings[low - 1]), distance(pluginPlay, recordings[low])) !==
    Infinity
  );
}

const byStart = (a: MatchablePlay, b: MatchablePlay) =>
  a.startedAt.getTime() - b.startedAt.getTime();

/**
 * The plugin's plays that a recording has too, each with that recording. One recording stands for
 * one of them, by id before title.
 *
 * @param sharesRecordings - Also takes a plugin's play whose item has a near recording that
 * stands for another already. It has no recording of its own then
 */
export async function matchPlays<P extends MatchablePlay, R extends MatchablePlay>(
  pluginPlays: P[],
  recordings: R[],
  { sharesRecordings = false } = {}
): Promise<Map<P, R | null>> {
  const pause = createPause();
  const matches = new Map<P, R | null>();
  const taken = new Set<R>();

  const pairBy = async (keyOfPlugin: KeyOf, keyOfRecording: KeyOf, share = false) => {
    const groups = new Map<string, { plugin: P[]; recorded: R[] }>();
    for (const play of pluginPlays) {
      const turn = pause();
      if (turn) await turn;
      const key = matches.has(play) ? null : keyOfPlugin(play);
      if (key === null) continue;
      groups.getOrInsertComputed(key, () => ({ plugin: [], recorded: [] })).plugin.push(play);
    }
    if (groups.size === 0) return;
    for (const recording of recordings) {
      const turn = pause();
      if (turn) await turn;
      const key = taken.has(recording) ? null : keyOfRecording(recording);
      if (key !== null) groups.get(key)?.recorded.push(recording);
    }
    for (const { plugin, recorded } of groups.values()) {
      const turn = pause();
      if (turn) await turn;
      if (recorded.length === 0) continue;
      recorded.sort(byStart);
      for (const [play, recording] of pairInOrder(plugin.sort(byStart), recorded)) {
        matches.set(play, recording);
        taken.add(recording);
      }
      if (!share) continue;
      for (const play of plugin) {
        if (!matches.has(play) && hasNearRecording(play, recorded)) matches.set(play, null);
      }
    }
  };

  await pairBy(idKey, idKey, sharesRecordings);

  // Where both know season and episode they must agree
  const described = new Map<MatchablePlay, ReturnType<typeof describe>>();
  const describeOnce = (play: MatchablePlay) =>
    described.getOrInsertComputed(play, () => describe(play));
  const title: KeyOf = (play) => describeOnce(play).title;
  const titleAndNumbers: KeyOf = (play) => {
    const { title, numbers } = describeOnce(play);
    return title && numbers && `${title} ${numbers}`;
  };
  const titleAlone: KeyOf = (play) => {
    const { title, numbers } = describeOnce(play);
    return numbers ? null : title;
  };
  await pairBy(titleAndNumbers, titleAndNumbers);
  await pairBy(titleAlone, title);
  await pairBy(title, titleAlone);
  return matches;
}
