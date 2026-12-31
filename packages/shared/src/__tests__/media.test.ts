import { describe, it, expect } from 'vitest';
import {
  formatEpisodeLabel,
  getMediaDisplay,
  isDirectAvatarUrl,
  type MediaDisplayFields,
} from '../media.js';

describe('formatEpisodeLabel', () => {
  it('formats season 0 (Specials) as S00E01', () => {
    expect(formatEpisodeLabel(0, 1)).toBe('S00E01');
  });

  it('formats a normal season/episode pair', () => {
    expect(formatEpisodeLabel(1, 2)).toBe('S01E02');
  });

  it('returns null when season is null', () => {
    expect(formatEpisodeLabel(null, 1)).toBeNull();
  });

  it('returns null when episode is null', () => {
    expect(formatEpisodeLabel(1, null)).toBeNull();
  });

  it('returns null when season is undefined', () => {
    expect(formatEpisodeLabel(undefined, 1)).toBeNull();
  });

  it('formats season 0, episode 0 as S00E00', () => {
    expect(formatEpisodeLabel(0, 0)).toBe('S00E00');
  });

  it('returns null when mediaType is provided and is not episode', () => {
    expect(formatEpisodeLabel(1, 2, { mediaType: 'movie' })).toBeNull();
  });

  it('formats when mediaType is episode', () => {
    expect(formatEpisodeLabel(1, 2, { mediaType: 'episode' })).toBe('S01E02');
  });

  it('uses spaced format when requested', () => {
    expect(formatEpisodeLabel(1, 2, { spaced: true })).toBe('S01 E02');
  });

  it('double-digit season and episode numbers pad correctly beyond two digits', () => {
    expect(formatEpisodeLabel(10, 25)).toBe('S10E25');
  });
});

describe('getMediaDisplay', () => {
  const pilot = { mediaType: 'episode', mediaTitle: 'Pilot', grandparentTitle: 'Lost' };
  const song = { mediaType: 'track', mediaTitle: 'Hurt', year: 2002 };
  const cases: [string, MediaDisplayFields, string, string | null][] = [
    ['an episode', { ...pilot, seasonNumber: 1, episodeNumber: 1 }, 'Lost', 'S01 E01 · Pilot'],
    ['a special', { ...pilot, seasonNumber: 0, episodeNumber: 3 }, 'Lost', 'S00 E03 · Pilot'],
    ['an episode without a number', pilot, 'Lost', 'Pilot'],
    ['an episode without a show', { ...pilot, grandparentTitle: null }, 'Pilot', null],
    ['a movie', { mediaType: 'movie', mediaTitle: 'Heat', year: 1995 }, 'Heat', '1995'],
    ['a trailer without a year', { mediaType: 'trailer', mediaTitle: 'Heat' }, 'Heat', null],
    [
      'a song',
      { ...song, artistName: 'Johnny Cash', albumName: 'American IV' },
      'Hurt',
      'Johnny Cash · American IV',
    ],
    ['a song without an album', { ...song, artistName: 'Johnny Cash' }, 'Hurt', 'Johnny Cash'],
    ['a song without either', song, 'Hurt', null],
    [
      'a live episode',
      {
        mediaType: 'live',
        mediaTitle: 'Episode 14',
        grandparentTitle: 'Friends',
        seasonNumber: 3,
        episodeNumber: 14,
        channelTitle: 'TBS',
      },
      'Friends',
      'S03 E14 · Episode 14 · TBS',
    ],
    [
      'a live program',
      { mediaType: 'live', mediaTitle: 'News at 3', channelTitle: 'NBC 5' },
      'News at 3',
      'NBC 5',
    ],
    [
      'a live program without a channel',
      { mediaType: 'live', mediaTitle: 'News at 3' },
      'News at 3',
      null,
    ],
    [
      'a channel without a program',
      { mediaType: 'live', mediaTitle: 'CNN', channelTitle: 'CNN' },
      'CNN',
      null,
    ],
  ];

  it.each(cases)('names %s', (_name, media, title, subtitle) => {
    expect(getMediaDisplay(media)).toEqual({ title, subtitle });
  });
});

describe('isDirectAvatarUrl', () => {
  it('loads Plex account avatars straight from plex.tv', () => {
    expect(isDirectAvatarUrl('https://plex.tv/users/abc/avatar?c=1')).toBe(true);
    expect(isDirectAvatarUrl('https://assets.plex.tv/avatar.png')).toBe(true);
  });

  it('never loads any other absolute address', () => {
    expect(isDirectAvatarUrl('https://attacker.example/pixel.png')).toBe(false);
    expect(isDirectAvatarUrl('https://plex.tv.attacker.example/x')).toBe(false);
    expect(isDirectAvatarUrl('http://plex.tv/users/abc/avatar')).toBe(false);
  });
});
