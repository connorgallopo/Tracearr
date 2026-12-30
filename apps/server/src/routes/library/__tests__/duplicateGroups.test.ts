import { describe, it, expect } from 'vitest';
import { RESOLUTION_TIERS } from '@tracearr/shared';
import { groupFilms } from '../duplicateFilms.js';
import { judgeGroup, type GroupBasis, type Listing } from '../duplicateGroups.js';

let nextSize = 1000;

/** An hour of film in 1080p on an item of its own */
function listing(path: string | null, facts: Partial<Listing> = {}): Listing {
  nextSize += 100;
  return {
    itemId: String(nextSize),
    mediaType: 'movie',
    title: 'Copper Sky',
    grandparentTitle: null,
    parentTitle: null,
    parentIndex: null,
    itemIndex: null,
    size: nextSize,
    resolutionRank: RESOLUTION_TIERS['1080p'],
    seconds: 3600,
    path,
    serverEdition: null,
    ...facts,
  };
}

const uhd = { resolutionRank: RESOLUTION_TIERS['4K'] };

function judge(match: GroupBasis['match'], ...listings: Listing[]) {
  const { kind, doubt } = judgeGroup({ match, listings });
  return doubt ?? kind;
}

describe('films of one id', () => {
  const judgeFiles = (...names: string[]) =>
    judge('id', ...names.map((name) => listing(`/m/${name}`)));

  it.each([
    ['Copper Sky 1 of 2.mkv', 'Copper Sky 2 of 2.mkv'],
    ['Copper Sky-1.mkv', 'Copper Sky-2.mkv'],
    ['Copper Sky a.mkv', 'Copper Sky b.mkv'],
    ['Copper Sky DVD1.mkv', 'Copper Sky DVD2.mkv'],
    ['Copper Sky (2020) Part 1.mkv', 'Copper Sky (2020) Part 2.mkv'],
    ['copper.sky.cd1.avi', 'copper.sky.cd2.avi'],
    ['copper.sky.2015.xvid-abc.cd1.avi', 'copper.sky.2015.xvid-abc.cd2.avi'],
    ['Copper Sky Teil 1.mkv', 'Copper Sky Teil 2.mkv'],
    ['Disc 1/film.mkv', 'Disc 2/film.mkv'],
    ['Copper Sky.mkv', 'Copper Sky 2.mkv'],
  ])('may be parts: %s, %s', (first, second) => {
    expect(judgeFiles(first, second)).toBe('part');
  });

  it.each([
    ['Copper Sky (2022).mkv', 'Copper Sky (2023).mkv'],
    ['Movies/Copper Sky.mkv', 'Movies 2/Copper Sky.mkv'],
    ['Copper Sky.mkv', 'Kupferhimmel.mkv'],
  ])('are copies: %s, %s', (first, second) => {
    expect(judgeFiles(first, second)).toBe('duplicate');
  });

  it.each([
    ['Granite Pass', 'Granite Pass (2011)/film', 'Granite Pass (2023)/film', 'year'],
    ['Granite Pass', 'Granite.Pass.2011.1080p', 'Granite.Pass.2.2014.1080p', 'part'],
    // A date is no year, but only one file has it
    ['Granite Pass', 'Granite Pass 2023-03-01', 'Granite Pass (2011)', 'part'],
    // One film, filed under two years by two sources
    ['Granite Pass', 'Granite Pass (2011)', 'Granite Pass (2012)', 'duplicate'],
    // Years of the title, and one that may be anything
    ['Harbor 2049', 'Harbor 2049', 'Harbor.2049.2017.1080p', 'duplicate'],
    ['2012', '2012', '2012 (2009)', 'duplicate'],
    ['2001: The Harbor', '2001 The Harbor', 'The Harbor (1968)', 'duplicate'],
    ['Granite Pass', 'Granite Pass (1998) 2023 Remux', 'Granite Pass (2011)', 'duplicate'],
  ])('of the name %s with the files %s and %s: %s', (title, first, second, result) => {
    const files = [first, second].map((file) => listing(`/films/${file}.mkv`, { title }));
    expect(judge('id', ...files)).toBe(result);
  });

  it('are doubted when the paths name two ids', () => {
    expect(judgeFiles('Copper Sky {tmdb-11}.mkv', 'Copper Sky {tmdb-12}.mkv')).toBe('name');
  });

  it('may differ in length by 10%, and two editions by 30%', () => {
    const lasting = (seconds: number, name = 'Copper Sky.mkv') => listing(name, { seconds });
    expect(judge('id', lasting(3600), lasting(3900))).toBe('duplicate');
    expect(judge('id', lasting(3600), lasting(4000))).toBe('length');
    expect(judge('id', lasting(3600), lasting(4500, 'Copper Sky Extended.mkv'))).toBe('version');
    expect(judge('id', lasting(3600), lasting(4800, 'Copper Sky Extended.mkv'))).toBe('length');
  });

  it('compete within 4K, below it, and one edition', () => {
    const [small, large] = [listing('Copper Sky.mkv'), listing('Copper Sky.mkv')];
    const best = listing('Copper Sky.mkv', uhd);
    expect(judge('id', small, best)).toBe('version');
    expect(judge('id', small, listing('Copper Sky Fan Cut.mkv'))).toBe('version');
    expect(judgeGroup({ match: 'id', listings: [best, large, small] })).toEqual({
      kind: 'duplicate',
      doubt: null,
      totalBytes: best.size! + large.size! + small.size!,
      countedSizes: [large.size, small.size],
      savingsBytes: small.size,
      uhdBytes: best.size,
    });
  });

  it('keep the better resolution, also where that is the smaller file', () => {
    const better = listing('Copper Sky.mkv', { size: 500 });
    const larger = listing('Copper Sky.mkv', {
      size: 900,
      resolutionRank: RESOLUTION_TIERS['720p'],
    });
    expect(judgeGroup({ match: 'id', listings: [larger, better] }).savingsBytes).toBe(900);
  });

  it('take the most that any server says about one file', () => {
    const file = listing('Copper Sky.mkv');
    const other = listing('Copper Sky.mkv');
    expect(judge('id', file, { ...file, ...uhd }, other)).toBe('version');
    expect(judge('id', file, { ...file, serverEdition: 'Fan Cut' }, other)).toBe('version');
    expect(judge('id', { ...file, serverEdition: 'Fan Cut' }, file, other)).toBe('version');
  });

  it('are of one edition when every file has the word', () => {
    expect(judgeFiles('Uncut Glass.mkv', 'Uncut.Glass.1080p.mkv')).toBe('duplicate');
    expect(judgeFiles('Uncut Glass.mkv', 'Uncut Glass Extended.mkv')).toBe('version');
  });
});

describe('files named after the usual guide for Radarr and Sonarr', () => {
  const film = (tag: string) =>
    `/m/Copper Sky (2015) {imdb-tt0000001}/Copper Sky (2015) ${tag}.mkv`;
  const FILMS = [
    '{imdb-tt0000001} - [MA][WEBDL-2160p][DTS-HD MA 5.1][DV HDR10][h265]-D4NNY',
    '{imdb-tt0000001} - [Hybrid][Remux-2160p][DTS-HD MA 5.1][DV HDR10][HEVC]-FraMeSToR',
    '{imdb-tt0000001} [Remux-2160p][DV HDR10][DTS-HD MA 5.1][HEVC]-FraMeSToR',
    '{imdb-tt0000001} - [Hybrid][Remux-2160p Proper][TrueHD Atmos 7.1][DV HDR10Plus][HEVC]-CiNEPHiLES',
    '{imdb-tt0000001} - [PCOK][WEBDL-2160p][EAC3 Atmos 5.1][DV HDR10][x265]-UnKn0wn',
    '{imdb-tt0000001} - [Remux-2160p][EAC3 5.1][HDR10][HEVC]-ByJames',
    '{tmdb-11} - [AMZN][WEBRip-2160p][EAC3 5.1][x265]-SA89',
    '[NF][WEBDL-2160p][DTS-X 7.1][10bit][x265]',
    '[DSNP][WEBDL-2160p][AAC 2.0][h265]-ABC',
  ].map(film);
  const show = (rest: string) =>
    `/tv/Harbor (2015) {tvdb-11}/Season 01/Harbor (2015) - ${rest}.mkv`;
  const EPISODES = [
    'S01E05 - Low Tide [AMZN WEBDL-1080p][EAC3 5.1][h264]-NTb',
    'S01E05 - Low Tide [NF WEBDL-1080p Proper][EAC3 Atmos 5.1][DV HDR10][h265]-D3FT0N3',
    'S01E05 - Low Tide [HDTV-720p][AAC 2.0][x264]-SA89',
    'S01E05 - Low Tide [Bluray-1080p Remux][DTS-HD MA 5.1][AVC]-ABC',
    'S01E05 - Low Tide [PCOK][WEBDL-1080p][10bit][x265]',
  ].map(show);
  const ANIME = [
    'S01E05 - 005 - Low Tide [HDTV-720p v2][8bit][x264][AAC 2.0]-ABC',
    'S01E05 - 005 - Low Tide [Bluray-1080p][10bit][x265][FLAC 2.0]-ABC',
  ].map(show);
  const DAILY = [
    '2023-10-30 - Low Tide [HDTV-1080p][AAC 2.0][x264]-ABC',
    '2023-10-30 - Low Tide [WEBDL-720p][EAC3 2.0][h264]-NTb',
  ].map(show);
  const withFirst = ([first = '', ...others]: string[]) => others.map((other) => [first, other]);

  it.each(withFirst(FILMS))('are copies by id and by name: %s, %s', async (first, second) => {
    const tags = [first, second].map((path) => path.slice(path.lastIndexOf(') ') + 2, -4));
    const listings = [first, second].map((path, index) =>
      listing(path, { ...uhd, serverEdition: tags[index] })
    );
    expect(judge('id', ...listings)).toBe('duplicate');

    const films = [first, second].map((path, index) => ({
      id: String(index),
      minSecs: 3600,
      maxSecs: 3600,
      sizes: [index],
      paths: [path],
    }));
    const title = { name: 'copper sky', mediaType: 'movie', year: 2015, numbers: ' ', digits: '' };
    const { certain } = await groupFilms([{ ...title, films }], []);
    // The ids in two paths are of two sources, so they don't contradict each other
    expect(certain).toHaveLength(1);
  });

  it.each([EPISODES, ANIME, DAILY].flatMap(withFirst))('are copies: %s, %s', (first, second) => {
    const files = [first, second].map((path) =>
      listing(path, { mediaType: 'episode', title: 'Low Tide', grandparentTitle: 'Harbor' })
    );
    expect(judge('id', ...files)).toBe('duplicate');
    expect(judge('name', ...files)).toBe('duplicate');
  });

  it('are versions when they name two editions', () => {
    const [theatrical, directors, extended] = [
      '- {edition-Theatrical Cut} [Remux-1080p][DTS-HD MA 5.1][AVC]-FraMeSToR',
      "- {edition-Director's Cut} [Remux-1080p][DTS-HD MA 5.1][AVC]-FraMeSToR",
      '- {edition-Extended Edition} [Remux-1080p][TrueHD Atmos 7.1][DV HDR10][HEVC]-CiNEPHiLES',
    ].map((tag) => listing(film(tag)));
    const plain = listing(film('[Remux-1080p][EAC3 5.1][HEVC]-ByJames'));
    expect(judge('id', theatrical!, directors!)).toBe('version');
    expect(judge('id', extended!, plain)).toBe('version');
  });
});

it('takes no difference from a file whose server sends no path', () => {
  const sequel = { title: 'Copper Sky 2' };
  const [pathless, named] = [listing(null, sequel), listing('/m/Copper Sky 2.mkv', sequel)];
  expect(judge('id', pathless, named)).toBe('duplicate');
  // One size is one file, and the server that knows its path speaks for it
  const other = listing('/m/Copper Sky 3.mkv', sequel);
  expect(judge('id', { ...named, path: null }, named, other)).toBe('part');
});

describe('episodes and tracks', () => {
  const episode = (path: string, facts: Partial<Listing> = {}) =>
    listing(path, { mediaType: 'episode', grandparentTitle: 'Harbor', ...facts });

  it.each([
    ['Harbor S01E05.mkv', 'Harbor S01E06.mkv'],
    ['Harbor Episode 5.mkv', 'Harbor Episode 6.mkv'],
    ['Harbor 105.mkv', 'Harbor 106.mkv'],
    ['Harbor - 013.mkv', 'Harbor - 014.mkv'],
    ['Harbor 1x01.mkv', 'Harbor 1x02.mkv'],
    ['Harbor 2023-03-01.mkv', 'Harbor 2023-03-02.mkv'],
    ['S01E01/video.mkv', 'S01E02/video.mkv'],
  ])('are doubted when the files name two episodes: %s, %s', (first, second) => {
    for (const match of ['id', 'name', 'similar'] as const) {
      expect(judge(match, episode(first), episode(second))).toBe('episode');
    }
  });

  it('are copies when one file holds the episode of the other', () => {
    const files = [episode('Harbor S01E05-E06.mkv'), episode('Harbor.1x06.720p.mkv')];
    expect(judge('id', ...files)).toBe('duplicate');
  });

  it.each([
    ['Harbor - 05.mkv', 'duplicate'],
    ['Harbor.105.hdtv-abc.mkv', 'duplicate'],
    ['05 - Low Tide.mkv', 'duplicate'],
    ['Harbor - 06.mkv', 'episode'],
    ['Harbor - 017.mkv', 'episode'],
  ])('are read by the number the server gives them: %s beside S01E05 is %s', (file, result) => {
    const position = { parentIndex: 1, itemIndex: 5 };
    const files = ['Harbor S01E05.mkv', file].map((path) => episode(path, position));
    expect(judge('id', ...files)).toBe(result);
  });

  it('of one id may differ in length by 30%', () => {
    const [first, second] = ['Harbor S01E05.mkv', 'Harbor S01E05.avi'];
    expect(judge('id', episode(first), episode(second, { seconds: 4600 }))).toBe('duplicate');
    expect(judge('id', episode(first), episode(second, { seconds: 4800 }))).toBe('length');
  });

  it('that only share a name need known lengths within 5% and files called the same', () => {
    const first = episode('/tv/Harbor/S01E05.mkv');
    const judged = (path: string, facts: Partial<Listing> = {}) =>
      judge('name', first, episode(path, facts));
    expect(judged('/tv2/Harbor/S01E05.avi')).toBe('duplicate');
    expect(judged('/tv/Harbor/S01E05.avi', { seconds: 3900 })).toBe('length');
    expect(judged('/tv/Harbor/S01E05.avi', { seconds: null })).toBe('unproven');
    expect(judged('/tv/Harbor UK/S01E05.avi')).toBe('unproven');

    const [old, remake] = ['1994', '2023'].map((year) =>
      episode(`/tv/Harbor (${year})/Season 01/S01E05.mkv`)
    );
    expect(judge('name', old!, remake!)).toBe('year');
  });

  it('in folders with other numbers are only possible without an id', () => {
    const track = (folder: string) =>
      listing(`/music/${folder}/Tides/01 Low Tide.flac`, {
        mediaType: 'track',
        title: 'Low Tide',
        grandparentTitle: 'Tides',
      });
    expect(judge('name', track('A'), track('B'))).toBe('duplicate');
    const [first, second] = ['Tides 1', 'Tides 2'].map((name) => ({
      ...track('A'),
      path: `/music/A/${name}/01 Low Tide.flac`,
    }));
    expect(judge('name', first!, second!)).toBe('unproven');
  });

  it('of one item are one title for its server, whatever the files are called', () => {
    const files = ['arrival.mkv', 'departure.mkv'].map((path) =>
      episode(path, { itemId: 'one', seconds: null })
    );
    expect(judge('name', ...files)).toBe('duplicate');
  });

  it('of one recording are not doubted', () => {
    const track = (path: string) => listing(path, { mediaType: 'track' });
    expect(judge('recording', track('01 Tides.flac'), track('1-01 Tides.mp3'))).toBe('duplicate');
  });
});

it('asks about similar names, and says so only where they differ', () => {
  const [first, same] = [listing('a.mkv'), listing('b.mkv')];
  expect(judge('similar', first, listing('c.mkv', { title: 'Copper Skies' }))).toBe('name');
  expect(judge('similar', first, same)).toBe('unproven');
});
