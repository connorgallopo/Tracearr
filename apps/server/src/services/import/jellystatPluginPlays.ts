/**
 * Which plays of a Jellystat backup are stored already, and which of the Playback Reporting plugin
 * a backup brought in. A play the plugin saw can be stored under three ids, and one that Jellystat
 * recorded too as another play altogether.
 */

import type { JellystatPlaybackActivity } from '@tracearr/shared';
import {
  queryRecordedPlays,
  queryStoredPluginPlays,
  type ExistingSession,
  type StoredPlay,
  type TimeBounds,
} from './deduplication.js';
import {
  activitySpan,
  isNearPluginPlay,
  isPluginOrigin,
  pluginPlayBounds,
} from './jellystatActivity.js';
import { jellystatPluginRowId, ROWID_PATTERN } from './jellystatV2.js';
import { createPause } from '../../lib/eventLoopPause.js';
import { matchPlays, type MatchablePlay } from './playMatching.js';

// A span of plugin rows whose stored neighbors are read at once
const LOOKUP_SPAN_MS = 90 * 24 * 60 * 60 * 1000;

/** The span the stored rows of these activities can start in */
export function storedStartBounds(activities: JellystatPlaybackActivity[]): TimeBounds | undefined {
  let min = Infinity;
  let max = -Infinity;
  for (const activity of activities) {
    const span = activitySpan(activity);
    // Earlier imports took every ActivityDateInserted for the end
    const { minTime, maxTime } = isPluginOrigin(activity)
      ? pluginPlayBounds(span)
      : { minTime: span.startedAt, maxTime: span.stoppedAt };
    min = Math.min(min, minTime.getTime());
    max = Math.max(max, maxTime.getTime());
  }
  return min <= max ? { minTime: new Date(min), maxTime: new Date(max) } : undefined;
}

/** The plays from the plugin stored around the time of a backup */
export async function loadStoredPluginPlays(
  serverId: string,
  activities: JellystatPlaybackActivity[]
): Promise<StoredPlay[]> {
  const bounds = storedStartBounds(activities);
  return bounds ? queryStoredPluginPlays(serverId, bounds) : [];
}

/** A rowid finds its play by itself. Version 2 ids depend on the server's, which a reinstall changes */
const hasRowid = ({ externalSessionId }: StoredPlay) =>
  ROWID_PATTERN.test(externalSessionId?.replace('pr-', '') ?? '');

/** The rowids stored plugin plays have, by the id a version 2 backup of that server has for them */
export function rowidsByHash(
  storedPluginPlays: StoredPlay[],
  sourceServerId: string
): ReadonlyMap<string, string> {
  const rowids = storedPluginPlays
    .filter(hasRowid)
    .map(({ externalSessionId }) => externalSessionId?.replace('pr-', '') ?? '');
  return new Map(rowids.map((rowid) => [jellystatPluginRowId(sourceServerId, rowid), rowid]));
}

/**
 * Every id a play can be stored under. A plugin row has its rowid in a version 1 backup, a fixed
 * hash of it in a version 2 backup, and pr-<rowid> when it was read from the plugin.
 */
export function storedIdsOf(
  activity: JellystatPlaybackActivity,
  serverIdentifier: string | null,
  storedRowids: ReadonlyMap<string, string>
): string[] {
  if (!isPluginOrigin(activity)) return [activity.Id];
  const { Id } = activity;
  const rowid = storedRowids.get(Id);
  if (rowid) return [Id, rowid, `pr-${rowid}`];
  // Jellystat 1 can have 1 for the server id, and a moved server had another one before
  const pluginServerIds = new Set([activity.ServerId, serverIdentifier].filter((id) => id != null));
  return [Id, `pr-${Id}`, ...[...pluginServerIds].map((id) => jellystatPluginRowId(id, Id))];
}

/**
 * The stored play of an activity. A plugin that was reinstalled counts its rows from 1 again, so
 * the same rowid is the same play only around the same time.
 */
export function findStored(
  activity: JellystatPlaybackActivity,
  ids: string[],
  existing: Map<string, ExistingSession[]>
): ExistingSession | undefined {
  const stored = ids.flatMap((id) => existing.get(id) ?? []);
  if (!isPluginOrigin(activity)) return stored[0];
  const span = activitySpan(activity);
  return stored.find(({ startedAt }) => isNearPluginPlay(span, startedAt));
}

/** What the import knows about a play of the backup beyond its row */
export interface ActivityContext {
  accountOf: (activity: JellystatPlaybackActivity) => string | undefined;
  numbersOf: (itemId: string) => { seasonNumber?: number; episodeNumber?: number } | undefined;
  storedIdsOf: (activity: JellystatPlaybackActivity) => string[];
}

/** The plays of people Tracearr has, in the terms they are matched in */
function matchable(
  activities: JellystatPlaybackActivity[],
  { accountOf, numbersOf }: ActivityContext
): (MatchablePlay & { id: string })[] {
  return activities.flatMap((activity) => {
    const person = accountOf(activity);
    if (!person) return [];
    const itemId = activity.EpisodeId || activity.NowPlayingItemId;
    const { startedAt, durationMs } = activitySpan(activity);
    const numbers = numbersOf(itemId);
    return {
      id: activity.Id,
      person,
      itemId,
      title: activity.NowPlayingItemName,
      seriesTitle: activity.SeriesName ?? null,
      seasonNumber: numbers?.seasonNumber,
      episodeNumber: numbers?.episodeNumber,
      startedAt,
      durationMs,
    };
  });
}

const matchableStored = (play: StoredPlay): MatchablePlay => ({
  person: play.serverUserId,
  itemId: play.ratingKey,
  title: play.mediaTitle,
  seriesTitle: play.grandparentTitle,
  seasonNumber: play.seasonNumber,
  episodeNumber: play.episodeNumber,
  startedAt: play.startedAt,
  durationMs: play.durationMs ?? 0,
});

/**
 * The recorded plays of a backup that are stored from the plugin already, by id. A stored play
 * stands for one viewing, so a second one on the same day still comes in.
 */
export async function findStoredFromPlugin(
  activities: JellystatPlaybackActivity[],
  storedPluginPlays: StoredPlay[],
  context: ActivityContext
): Promise<ReadonlySet<string>> {
  // The plugin rows of a version 1 backup are plays it has no recording of
  const synced = storedPluginPlays.filter(
    ({ externalSessionId }) => !ROWID_PATTERN.test(externalSessionId ?? '')
  );
  if (synced.length === 0) return new Set();

  // One the backup has a plugin row for stands for that row
  const ownRows = new Map<string, ReturnType<typeof activitySpan>[]>();
  for (const activity of activities) {
    if (!isPluginOrigin(activity)) continue;
    const span = activitySpan(activity);
    for (const id of context.storedIdsOf(activity)) {
      ownRows.getOrInsertComputed(id, () => []).push(span);
    }
  }
  const candidates = synced.filter(
    ({ externalSessionId, startedAt }) =>
      !ownRows.get(externalSessionId ?? '')?.some((span) => isNearPluginPlay(span, startedAt))
  );
  const matches = await matchPlays(
    candidates.map(matchableStored),
    matchable(
      activities.filter((activity) => !isPluginOrigin(activity)),
      context
    )
  );
  return new Set([...matches.values()].flatMap((play) => (play ? [play.id] : [])));
}

/** The plugin rows of a backup whose play is stored as a recording already, by id */
export async function findStoredAsRecorded(
  activities: JellystatPlaybackActivity[],
  context: ActivityContext
): Promise<ReadonlySet<string>> {
  const pluginRows = activities.filter(
    (activity) => isPluginOrigin(activity) && context.accountOf(activity)
  );
  if (pluginRows.length === 0) return new Set();
  const accounts = [
    ...new Set(pluginRows.flatMap((activity) => context.accountOf(activity) ?? [])),
  ];
  // Those the backup has too were compared with its plugin rows as it was read
  const inBackup = new Set(activities.map(({ Id }) => Id));
  const stored = new Map<string, StoredPlay>();
  const spans = Map.groupBy(pluginRows, (activity) =>
    Math.floor(activitySpan(activity).startedAt.getTime() / LOOKUP_SPAN_MS)
  );
  for (const rows of spans.values()) {
    const bounds = storedStartBounds(rows);
    for (const play of bounds ? await queryRecordedPlays(accounts, bounds) : []) {
      if (!inBackup.has(play.externalSessionId ?? '')) stored.set(play.id, play);
    }
  }
  if (stored.size === 0) return new Set();
  const matches = await matchPlays(
    matchable(pluginRows, context),
    [...stored.values()].map(matchableStored),
    { sharesRecordings: true }
  );
  return new Set([...matches.keys()].map(({ id }) => id));
}

/** A row of the plugin itself, with every id its play can be stored under */
export interface PluginRow extends MatchablePlay {
  rowid: number;
  storedIds: string[];
}

export interface BackupPlays {
  recorded: StoredPlay[];
  /** From the plugin, those it brought in itself included */
  fromPlugin: StoredPlay[];
}

/** The stored plays the plugin can have under another id, null when no backup brought one in */
export async function loadBackupPlays(
  serverId: string,
  serverUserIds: string[],
  until: Date
): Promise<BackupPlays | null> {
  const bounds = { minTime: new Date(0), maxTime: until };
  // Tracearr gives the plays it recorded itself no external id
  const recorded = (await queryRecordedPlays(serverUserIds, bounds)).filter(
    ({ externalSessionId }) => externalSessionId !== null
  );
  const fromPlugin = await queryStoredPluginPlays(serverId, bounds);
  return recorded.length > 0 || !fromPlugin.every(hasRowid) ? { recorded, fromPlugin } : null;
}

/**
 * The rows of the plugin whose play a backup brought in under another id, by rowid. A stored play
 * stands for one row, the one that has its id before any other.
 */
export async function findRowsFromBackup(
  pages: AsyncIterable<PluginRow[]>,
  { recorded, fromPlugin }: BackupPlays
): Promise<ReadonlySet<number>> {
  const byId = Map.groupBy(fromPlugin, ({ externalSessionId }) => externalSessionId ?? '');
  const taken = new Set<StoredPlay>();
  const rows: PluginRow[] = [];
  const pause = createPause();
  for await (const page of pages) {
    for (const row of page) {
      const turn = pause();
      if (turn) await turn;
      const own = row.storedIds
        .flatMap((id) => byId.get(id) ?? [])
        .filter(({ startedAt }) => isNearPluginPlay(row, startedAt));
      for (const play of own) taken.add(play);
      if (own.length === 0) rows.push(row);
    }
  }
  const candidates = fromPlugin.filter((play) => !hasRowid(play) && !taken.has(play));
  const matches = await matchPlays(rows, [...recorded, ...candidates].map(matchableStored));
  return new Set([...matches.keys()].map(({ rowid }) => rowid));
}
