/**
 * Shared naming for the two media events. A season names its show, an episode names
 * the show and where in it the episode sits, and everything else names itself.
 */

import {
  BYTES_PER_GB,
  formatAudioChannels,
  formatEpisodeLabel,
  formatMediaTech,
  normalizeResolutionLabel,
} from '@tracearr/shared';
import type { MediaQuality } from '../../automations/types.js';
import type { MediaEventPayload, MediaUpgradedPayload } from '../events.js';

/**
 * A season's own title is the season label on Plex ("Season 3") but often a real name on
 * Jellyfin and Emby ("All Systems Red"), so the number comes from the index and the title
 * only survives when it adds something.
 */
const GENERIC_SEASON_TITLE = /^season\s*\d+$/i;

export function seasonLabel(ctx: MediaEventPayload): string {
  const numbered = ctx.parentIndex === null ? null : `Season ${String(ctx.parentIndex)}`;
  const named = seasonName(ctx);
  if (numbered === null) return named ?? ctx.title.trim();
  return named === null ? numbered : `${numbered}: ${named}`;
}

/** A season's title, or null when it is only the generic label the index already carries. */
function seasonName(ctx: MediaEventPayload): string | null {
  const named = ctx.title.trim();
  if (named === '' || GENERIC_SEASON_TITLE.test(named)) return null;
  return named;
}

/** A merged batch of episodes is named as the season they filled, not as its lead episode. */
function readsAsSeason(ctx: MediaEventPayload): boolean {
  return ctx.mediaType === 'season' || ctx.addedEpisodeNumbers !== undefined;
}

/** The show, artist, or album this item sits under; null when the item is the top level. */
export function parentName(ctx: MediaEventPayload): string | null {
  return ctx.mediaType === 'season' ? ctx.parentTitle : ctx.grandparentTitle;
}

/** A show and an episode code, as the notification headline prints them. */
export function episodeHeadline(
  show: string,
  title: string,
  season: number | null,
  episode: number | null
): string {
  const code = formatEpisodeLabel(season, episode, { separator: ' · ' });
  return code === null ? `${show} — ${title}` : `${show} — ${code}`;
}

/** The headline: what a person would call this item out loud. */
export function mediaHeadline(ctx: MediaEventPayload): string {
  const parent = parentName(ctx);
  if (readsAsSeason(ctx)) {
    return parent === null ? seasonLabel(ctx) : `${parent} — ${seasonLabel(ctx)}`;
  }
  if (ctx.mediaType === 'episode') {
    return episodeHeadline(parent ?? ctx.title, ctx.title, ctx.parentIndex, ctx.itemIndex);
  }
  return parent === null ? ctx.title : `${parent} — ${ctx.title}`;
}

export function mediaHeadlineWithYear(ctx: MediaEventPayload): string {
  const headline = mediaHeadline(ctx);
  return ctx.year === null ? headline : `${headline} (${String(ctx.year)})`;
}

/** The item's own title, when the headline named a parent instead of it. */
export function mediaSubtitle(ctx: MediaEventPayload): string | null {
  if (readsAsSeason(ctx)) return seasonName(ctx);
  if (ctx.mediaType === 'episode') return ctx.title;
  return null;
}

function episodeCount(count: number): string {
  return `${String(count)} ${count === 1 ? 'episode' : 'episodes'}`;
}

/** Sorted episode numbers with each run collapsed: `E01-E03, E07`, or `1-3, 7` bare. */
export function episodeNumbersText(numbers: readonly number[], prefix: '' | 'E'): string {
  const label = (n: number) =>
    prefix === '' ? String(n) : `${prefix}${String(n).padStart(2, '0')}`;
  const runs: [number, number][] = [];
  for (const n of numbers) {
    const run = runs.at(-1);
    if (run !== undefined && n === run[1] + 1) run[1] = n;
    else runs.push([n, n]);
  }
  return runs
    .map(([from, to]) => (from === to ? label(from) : `${label(from)}-${label(to)}`))
    .join(', ');
}

/** The numbers a merged batch carries, as the end of its count line; empty for anything else. */
function listedEpisodes(ctx: MediaEventPayload): string {
  const numbers = ctx.addedEpisodeNumbers ?? [];
  return numbers.length === 0 ? '' : `: ${episodeNumbersText(numbers, 'E')}`;
}

/** How many episodes came with a season or a merged batch, and which; null when none did. */
export function addedEpisodesLine(ctx: MediaEventPayload): string | null {
  if (ctx.addedEpisodeCount === undefined || ctx.addedEpisodeCount === 0) return null;
  return `${episodeCount(ctx.addedEpisodeCount)} added${listedEpisodes(ctx)}`;
}

/** One line for the destinations that get a title and a body and nothing else. */
export function formatMediaAddedMessage(ctx: MediaEventPayload): string {
  const where = `${ctx.libraryName} on ${ctx.serverName}`;
  // A season folder can appear before any of its episodes, and "0 episodes added" is a lie.
  if (ctx.addedEpisodeCount !== undefined && ctx.addedEpisodeCount > 0) {
    return `${mediaHeadlineWithYear(ctx)} — ${episodeCount(ctx.addedEpisodeCount)} added to ${where}${listedEpisodes(ctx)}`;
  }
  const subtitle = ctx.mediaType === 'episode' ? ` "${ctx.title}"` : '';
  return `${mediaHeadlineWithYear(ctx)}${subtitle} was added to ${where}`;
}

/**
 * Values as `{{media.to.*}}` prints them in owners' templates: bytes in GB, a resolution in its
 * display spelling, a codec as the server spells it, and nothing for a null.
 */
export function qualityText(field: keyof MediaQuality, value: string | number | null): string {
  if (value === null) return '';
  if (field === 'fileSize') return `${(Number(value) / BYTES_PER_GB).toFixed(1)} GB`;
  if (field === 'resolution') return normalizeResolutionLabel(String(value)) ?? String(value);
  if (field === 'audioChannels') return `${String(value)}ch`;
  return String(value);
}

/** Values as Tracearr's own texts show them, with codecs and channels named as on the web. */
export function qualityName(field: keyof MediaQuality, value: string | number | null): string {
  if (value === null) return '';
  if (field === 'audioChannels') return formatAudioChannels(Number(value)) ?? '';
  if (field === 'fileSize' || field === 'resolution') return qualityText(field, value);
  return formatMediaTech(String(value));
}

/** Field names as a message spells them, rather than the camelCase the column uses. */
export const QUALITY_FIELD_LABELS: Record<keyof MediaQuality, string> = {
  resolution: 'Resolution',
  dynamicRange: 'Dynamic range',
  videoCodec: 'Video codec',
  audioCodec: 'Audio codec',
  audioChannels: 'Audio channels',
  fileSize: 'Size',
};

/** Two spellings of one codec, such as PCM_S16LE and PCM_S24LE, are shown as they are stored. */
function qualityMove(field: keyof MediaQuality, ctx: MediaUpgradedPayload): string {
  const [from, to] = [ctx.from[field], ctx.to[field]];
  const text = qualityName(field, from) === qualityName(field, to) ? qualityText : qualityName;
  return `${text(field, from)} → ${text(field, to)}`;
}

/** Every field that moved, resolution first when it is among them. */
export function qualityMoves(ctx: MediaUpgradedPayload): { label: string; move: string }[] {
  const ordered = ctx.changed.toSorted((a, b) =>
    a === 'resolution' ? -1 : b === 'resolution' ? 1 : 0
  );
  return ordered.map((field) => ({
    label: QUALITY_FIELD_LABELS[field],
    move: qualityMove(field, ctx),
  }));
}

/** One line for the destinations that get a title and a body and nothing else. */
export function formatMediaUpgradedMessage(ctx: MediaUpgradedPayload): string {
  const moves = qualityMoves(ctx);
  const detail =
    moves.length === 0
      ? ''
      : `: ${moves.map((m) => `${m.label.toLowerCase()} ${m.move}`).join(', ')}`;
  return `${mediaHeadlineWithYear(ctx)} on ${ctx.serverName} was upgraded${detail}`;
}
