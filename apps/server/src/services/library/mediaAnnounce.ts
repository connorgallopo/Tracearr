/**
 * What a library sync announces: the items it inserted, and the ones whose quality
 * signature moved. The diff is pure so the sync can run it after its transaction
 * commits. Changes are held until the whole run finishes, because a season and its
 * episodes reach the upsert from different passes and only read as one drop together.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { libraryItems } from '../../db/schema.js';
import {
  dispatchMediaAdded,
  dispatchMediaUpgraded,
  mediaListeners,
} from '../automations/events/producers.js';
import { MEDIA_QUALITY_FIELDS } from '../automations/types.js';
import type { EvaluationServer } from '../automations/events/types.js';
import type { MediaQuality, MediaSubject } from '../automations/types.js';

/** Items one sync run may announce before it goes quiet; a rebuilt library is not news. */
export const MEDIA_ANNOUNCE_CAP = 20;

/**
 * Changes one run holds while it waits to collapse them. Well above the announce cap so a
 * season's episodes are all present to be swallowed, and bounded so a mass upgrade cannot
 * grow the buffer without limit.
 */
export const MEDIA_BUFFER_CAP = 2000;

/** Shared by every library of one sync run, so a whole-server rescan cannot flood. */
export interface MediaAnnounceBudget {
  remaining: number;
  suppressed: number;
}

/** The server being synced, and everything its libraries have collected so far. */
export interface MediaAnnounceRun {
  server: EvaluationServer;
  budget: MediaAnnounceBudget;
  collected: CollectedChange[];
}

/** The media triggers something listens for; a kind nobody hears never takes an announce slot. */
export interface MediaListening {
  added: boolean;
  upgraded: boolean;
}

/** One library's announce context, as `upsertItems` receives it. */
export interface MediaAnnounce {
  server: EvaluationServer;
  libraryName: string;
  budget: MediaAnnounceBudget;
  run: MediaAnnounceRun;
  listening: MediaListening;
}

/** The quality a row held before the upsert, keyed by rating key. */
export interface PriorMediaRow {
  quality: MediaQuality;
}

/** A row the upsert changed, with the values it now holds. */
export interface SyncedMediaRow {
  id: string;
  ratingKey: string;
  mediaId: string | null;
  firstSeenAt: Date | null;
  title: string;
  grandparentTitle: string | null;
  parentTitle: string | null;
  grandparentRatingKey: string | null;
  parentRatingKey: string | null;
  parentIndex: number | null;
  itemIndex: number | null;
  mediaType: string;
  year: number | null;
  imdbId: string | null;
  tmdbId: number | null;
  tvdbId: number | null;
  thumbPath: string | null;
  quality: MediaQuality;
}

/** The columns a synced row is read from, its quality flat as the table stores it. */
export const SYNCED_MEDIA_COLUMNS = {
  id: libraryItems.id,
  ratingKey: libraryItems.ratingKey,
  mediaId: libraryItems.mediaId,
  firstSeenAt: libraryItems.firstSeenAt,
  title: libraryItems.title,
  grandparentTitle: libraryItems.grandparentTitle,
  parentTitle: libraryItems.parentTitle,
  grandparentRatingKey: libraryItems.grandparentRatingKey,
  parentRatingKey: libraryItems.parentRatingKey,
  parentIndex: libraryItems.parentIndex,
  itemIndex: libraryItems.itemIndex,
  mediaType: libraryItems.mediaType,
  year: libraryItems.year,
  imdbId: libraryItems.imdbId,
  tmdbId: libraryItems.tmdbId,
  tvdbId: libraryItems.tvdbId,
  thumbPath: libraryItems.thumbPath,
  resolution: libraryItems.videoResolution,
  dynamicRange: libraryItems.videoDynamicRange,
  videoCodec: libraryItems.videoCodec,
  audioCodec: libraryItems.audioCodec,
  audioChannels: libraryItems.audioChannels,
  fileSize: libraryItems.fileSize,
};

export function toSyncedMediaRow({
  resolution,
  dynamicRange,
  videoCodec,
  audioCodec,
  audioChannels,
  fileSize,
  ...row
}: Omit<SyncedMediaRow, 'quality'> & MediaQuality): SyncedMediaRow {
  return {
    ...row,
    quality: { resolution, dynamicRange, videoCodec, audioCodec, audioChannels, fileSize },
  };
}

export type MediaChange =
  | { kind: 'added'; row: SyncedMediaRow }
  | { kind: 'upgraded'; row: SyncedMediaRow; from: MediaQuality; changed: (keyof MediaQuality)[] };

/** A change plus the library it came from, since the buffer spans every library of a run. */
export interface CollectedChange {
  change: MediaChange;
  libraryId: string;
  libraryName: string;
}

/**
 * What survives the collapse: a change, and the episode count if a season absorbed any.
 * A merged batch of episodes leads with its lowest-numbered one and lists every number.
 */
export interface AnnouncedChange {
  collected: CollectedChange;
  addedEpisodeCount?: number;
  addedEpisodeNumbers?: number[];
}

/** The season a merged batch names, as its row holds it now. */
export interface SeasonRef {
  title: string;
  mediaId: string | null;
}

export function createAnnounceRun(server: EvaluationServer): MediaAnnounceRun {
  return { server, budget: { remaining: MEDIA_ANNOUNCE_CAP, suppressed: 0 }, collected: [] };
}

/**
 * The context for one library, or null when there is nothing to announce: a first
 * sync would announce the whole library, and no listener means no diff to pay for.
 */
export async function createMediaAnnounce(args: {
  run: MediaAnnounceRun;
  libraryName: string;
  isFirstSync: () => Promise<boolean>;
}): Promise<MediaAnnounce | null> {
  const listening = await mediaListeners(args.run.server.id);
  if (!listening.added && !listening.upgraded) return null;
  if (await args.isFirstSync()) return null;
  return {
    server: args.run.server,
    libraryName: args.libraryName,
    budget: args.run.budget,
    run: args.run,
    listening,
  };
}

/** A field counts only when both sides hold a value: a column arriving is not an upgrade. */
function changedFields(before: MediaQuality, after: MediaQuality): (keyof MediaQuality)[] {
  return MEDIA_QUALITY_FIELDS.filter(
    (field) => before[field] !== null && after[field] !== null && before[field] !== after[field]
  );
}

function changeOf(
  row: SyncedMediaRow,
  prior: PriorMediaRow | undefined,
  firstSeen: Date,
  listening: MediaListening
): MediaChange | null {
  // first_seen_at is insert-only, so carrying this call's stamp is exactly a fresh insert.
  if (row.firstSeenAt?.getTime() === firstSeen.getTime()) {
    return listening.added ? { kind: 'added', row } : null;
  }
  if (!prior || !listening.upgraded) return null;
  const changed = changedFields(prior.quality, row.quality);
  if (changed.length === 0) return null;
  return { kind: 'upgraded', row, from: prior.quality, changed };
}

/** The changes worth announcing, capped at the room the caller still has. */
export function diffMediaChanges(args: {
  rows: readonly SyncedMediaRow[];
  prior: ReadonlyMap<string, PriorMediaRow>;
  firstSeen: Date;
  budget: number;
  listening: MediaListening;
}): { changes: MediaChange[]; suppressed: number } {
  const changes: MediaChange[] = [];
  let suppressed = 0;

  for (const row of args.rows) {
    const change = changeOf(row, args.prior.get(row.ratingKey), args.firstSeen, args.listening);
    if (!change) continue;
    if (changes.length >= args.budget) {
      suppressed += 1;
      continue;
    }
    changes.push(change);
  }

  return { changes, suppressed };
}

/**
 * Runs after the upsert commits: the run holds what changed until every library is done.
 * Nothing dispatches here, so a season arriving after its episodes can still absorb them.
 */
export function collectMediaChanges(args: {
  announce: MediaAnnounce;
  libraryId: string;
  rows: readonly SyncedMediaRow[];
  prior: ReadonlyMap<string, PriorMediaRow>;
  firstSeen: Date;
}): void {
  const { announce, libraryId, rows, prior, firstSeen } = args;
  const { run } = announce;
  const { changes, suppressed } = diffMediaChanges({
    rows,
    prior,
    firstSeen,
    budget: MEDIA_BUFFER_CAP - run.collected.length,
    listening: announce.listening,
  });
  run.budget.suppressed += suppressed;
  for (const change of changes) {
    run.collected.push({ change, libraryId, libraryName: announce.libraryName });
  }
}

/**
 * Whether an episode sits under a season. Plex and — since the parser reads SeasonId —
 * Jellyfin and Emby key episodes to their season; the show-plus-number match covers rows
 * written before that, whose parent rating key is still null.
 */
function belongsToSeason(episode: SyncedMediaRow, season: SyncedMediaRow): boolean {
  if (episode.parentRatingKey !== null && episode.parentRatingKey === season.ratingKey) return true;
  return (
    episode.grandparentRatingKey !== null &&
    episode.grandparentRatingKey === season.parentRatingKey &&
    episode.parentIndex !== null &&
    episode.parentIndex === season.parentIndex
  );
}

/** The show a row belongs to, or the row itself when it is the show or its parent is unknown. */
export function showKeyOf(row: SyncedMediaRow): string {
  if (row.mediaType === 'episode') return row.grandparentRatingKey ?? row.ratingKey;
  if (row.mediaType === 'season') return row.parentRatingKey ?? row.ratingKey;
  return row.ratingKey;
}

/**
 * The season an episode sits under, for grouping. Null without a season key: a merged batch
 * links to its season, so an episode that cannot name one sends alone with links of its own.
 */
function seasonGroupOf(entry: CollectedChange): string | null {
  const { parentRatingKey } = entry.change.row;
  return parentRatingKey === null ? null : JSON.stringify([entry.libraryId, parentRatingKey]);
}

/** The lowest-numbered episode; one with no number ranks last, and a tie keeps the earlier. */
function lowestEpisode(first: CollectedChange, rest: readonly CollectedChange[]): CollectedChange {
  const rank = (entry: CollectedChange) => entry.change.row.itemIndex ?? Infinity;
  return rest.reduce((lead, entry) => (rank(entry) < rank(lead) ? entry : lead), first);
}

/** Whether a season sits under a show, so a new show does not announce alongside its seasons. */
function belongsToShow(season: SyncedMediaRow, show: SyncedMediaRow): boolean {
  return season.parentRatingKey !== null && season.parentRatingKey === show.ratingKey;
}

/**
 * A whole season landing is one piece of news, not twenty. Episodes under a season this
 * run also added fold into it as a count, and a show whose seasons are already announcing
 * drops out, since those messages name it anyway. Two or more new episodes of a season that
 * was already there merge into one change, at the place the first of them arrived.
 */
export function collapseMediaChanges(collected: readonly CollectedChange[]): {
  announced: AnnouncedChange[];
  absorbed: number;
} {
  const added = collected.filter((c) => c.change.kind === 'added');
  const seasons = added.filter((c) => c.change.row.mediaType === 'season');
  const episodes = added.filter((c) => c.change.row.mediaType === 'episode');

  const countBySeason = new Map<string, number>();
  const absorbed = new Set<CollectedChange>();
  for (const season of seasons) {
    let count = 0;
    for (const episode of episodes) {
      if (!belongsToSeason(episode.change.row, season.change.row)) continue;
      absorbed.add(episode);
      count += 1;
    }
    countBySeason.set(season.change.row.ratingKey, count);
  }

  for (const show of added) {
    if (show.change.row.mediaType !== 'show') continue;
    if (seasons.some((s) => belongsToShow(s.change.row, show.change.row))) absorbed.add(show);
  }

  const mergedAt = new Map<CollectedChange, AnnouncedChange>();
  const loose = episodes.filter((episode) => !absorbed.has(episode));
  for (const [key, group] of Map.groupBy(loose, seasonGroupOf)) {
    const [first, ...rest] = group;
    if (key === null || first === undefined || rest.length === 0) continue;
    const numbers = new Set(group.flatMap((e) => e.change.row.itemIndex ?? []));
    mergedAt.set(first, {
      collected: lowestEpisode(first, rest),
      addedEpisodeCount: group.length,
      addedEpisodeNumbers: [...numbers].toSorted((a, b) => a - b),
    });
    for (const member of rest) absorbed.add(member);
  }

  const announced: AnnouncedChange[] = [];
  for (const entry of collected) {
    if (absorbed.has(entry)) continue;
    const merged = mergedAt.get(entry);
    if (merged) {
      announced.push(merged);
      continue;
    }
    const count =
      entry.change.kind === 'added' && entry.change.row.mediaType === 'season'
        ? countBySeason.get(entry.change.row.ratingKey)
        : undefined;
    announced.push(
      count === undefined ? { collected: entry } : { collected: entry, addedEpisodeCount: count }
    );
  }

  return { announced, absorbed: absorbed.size };
}

/**
 * The seasons the merged batches among these changes name, keyed by the season's rating key.
 */
export async function seasonRefsFor(
  serverId: string,
  announced: readonly AnnouncedChange[]
): Promise<Map<string, SeasonRef>> {
  const keys = new Set(
    announced.flatMap(({ collected, addedEpisodeNumbers }) =>
      addedEpisodeNumbers === undefined ? [] : (collected.change.row.parentRatingKey ?? [])
    )
  );
  if (keys.size === 0) return new Map();

  const rows = await db
    .select({
      ratingKey: libraryItems.ratingKey,
      title: libraryItems.title,
      mediaId: libraryItems.mediaId,
    })
    .from(libraryItems)
    .where(
      and(
        eq(libraryItems.serverId, serverId),
        inArray(libraryItems.ratingKey, [...keys]),
        eq(libraryItems.mediaType, 'season'),
        isNull(libraryItems.removedAt)
      )
    );
  return new Map(rows.map((row) => [row.ratingKey, { title: row.title, mediaId: row.mediaId }]));
}

/**
 * A merged batch keeps its lead episode as the subject, so rules on episodes still match and
 * the send gate sees an item it has not announced, but it reads as the season it filled.
 */
export function subjectOf(
  entry: CollectedChange,
  announced: AnnouncedChange,
  season?: SeasonRef
): MediaSubject {
  const { row } = entry.change;
  const { addedEpisodeCount, addedEpisodeNumbers } = announced;
  return {
    libraryItemId: row.id,
    ratingKey: row.ratingKey,
    mediaId: row.mediaId,
    title:
      addedEpisodeNumbers === undefined
        ? row.title
        : (season?.title ?? row.parentTitle ?? row.title),
    grandparentTitle: row.grandparentTitle,
    parentTitle: row.parentTitle,
    grandparentRatingKey: row.grandparentRatingKey,
    parentRatingKey: row.parentRatingKey,
    parentIndex: row.parentIndex,
    itemIndex: row.itemIndex,
    type: row.mediaType,
    year: row.year,
    imdbId: row.imdbId,
    tmdbId: row.tmdbId,
    tvdbId: row.tvdbId,
    thumbPath: row.thumbPath,
    libraryId: entry.libraryId,
    libraryName: entry.libraryName,
    quality: row.quality,
    ...(addedEpisodeCount !== undefined && { addedEpisodeCount }),
    ...(addedEpisodeNumbers !== undefined && {
      addedEpisodeNumbers,
      seasonMediaId: season?.mediaId ?? null,
    }),
  };
}

/**
 * Collapses the changes and dispatches each subject; `only` limits the adds to those rules.
 * With `seasonsRequired` a failed season read throws, so a held send retries with its claim
 * intact; without it the subjects go out naming themselves.
 */
export async function dispatchMediaChanges(args: {
  server: EvaluationServer;
  collected: readonly CollectedChange[];
  only?: readonly string[];
  seasonsRequired: boolean;
}): Promise<void> {
  const { server, only } = args;
  const { announced } = collapseMediaChanges(args.collected);
  const seasons = await seasonRefsFor(server.id, announced).catch((error: unknown) => {
    if (args.seasonsRequired) throw error;
    console.error('[MediaAnnounce] Could not read the seasons, sending without them:', error);
    return new Map<string, SeasonRef>();
  });
  for (const change of announced) {
    const { collected: entry } = change;
    const seasonKey = entry.change.row.parentRatingKey;
    const media = subjectOf(entry, change, seasonKey === null ? undefined : seasons.get(seasonKey));
    if (entry.change.kind === 'added') {
      await dispatchMediaAdded({ server, media, only });
    } else {
      await dispatchMediaUpgraded({
        server,
        media,
        from: entry.change.from,
        changed: entry.change.changed,
      });
    }
  }
}
