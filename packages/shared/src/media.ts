/**
 * Media display formatting shared across web, mobile, and server notifications.
 */

import { SERVER_PROFILES } from './serverProfiles.js';

export interface FormatEpisodeLabelOptions {
  /** When provided, the label is only produced if this equals 'episode'. */
  mediaType?: string | null;
  /** Use "S01 E02" instead of the default "S01E02". */
  spaced?: boolean;
  /** Sits between the halves, e.g. " · " for "S01 · E02". Wins over `spaced`. */
  separator?: string;
}

/**
 * Format a season/episode pair into a zero-padded label (e.g. "S00E01").
 * Season 0 and episode 0 are valid (Specials) and must render, not be hidden -
 * only a genuinely missing (null/undefined) season or episode suppresses the label.
 */
export function formatEpisodeLabel(
  seasonNumber: number | null | undefined,
  episodeNumber: number | null | undefined,
  options: FormatEpisodeLabelOptions = {}
): string | null {
  if (options.mediaType !== undefined && options.mediaType !== 'episode') return null;
  if (seasonNumber == null || episodeNumber == null) return null;

  const season = String(seasonNumber).padStart(2, '0');
  const episode = String(episodeNumber).padStart(2, '0');
  const gap = options.separator ?? (options.spaced ? ' ' : '');
  return `S${season}${gap}E${episode}`;
}

/** Whether a play names a show: an episode, or a live program that is one */
export function namesShow(media: {
  mediaType: string | null;
  grandparentTitle?: string | null;
}): media is { mediaType: string; grandparentTitle: string } {
  return (media.mediaType === 'episode' || media.mediaType === 'live') && !!media.grandparentTitle;
}

/** What the name of a play is built from; library items add show, artist and album to the types */
export interface MediaDisplayFields {
  mediaType: string | null;
  mediaTitle: string | null;
  grandparentTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  year?: number | null;
  artistName?: string | null;
  albumName?: string | null;
  channelTitle?: string | null;
}

const joinParts = (parts: (string | null | undefined)[]): string | null =>
  parts.filter(Boolean).join(' · ') || null;

/** The title and second line of a play, the same on every page and in every notification. */
export function getMediaDisplay(media: MediaDisplayFields): {
  title: string;
  subtitle: string | null;
} {
  // Jellyfin and Emby name the channel as the title when no program is known
  const channel =
    media.mediaType === 'live' && media.channelTitle !== media.mediaTitle
      ? media.channelTitle
      : null;
  if (namesShow(media)) {
    const episode = formatEpisodeLabel(media.seasonNumber, media.episodeNumber, { spaced: true });
    return {
      title: media.grandparentTitle,
      subtitle: joinParts([episode, media.mediaTitle, channel]),
    };
  }
  const title = media.mediaTitle ?? '';
  if (media.mediaType === 'live') return { title, subtitle: channel || null };
  if (media.mediaType === 'track') {
    return { title, subtitle: joinParts([media.artistName, media.albumName]) };
  }
  return { title, subtitle: media.year ? String(media.year) : null };
}

/**
 * An avatar the browser may load straight from where it lives. plex.tv serves Plex account
 * avatars; any other absolute address would let whoever set it see who opens the page, so those
 * are never loaded and media server avatars go through the image proxy instead.
 */
export function isDirectAvatarUrl(url: string): boolean {
  return /^https:\/\/([a-z0-9-]+\.)*plex\.tv\//i.test(url);
}

/** An absolute avatar address on a host some server type's art is served from, so the image proxy may fetch it */
export function isProxiableAvatarUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return Object.values(SERVER_PROFILES).some((profile) =>
    profile.guideImageHosts.includes(hostname)
  );
}
