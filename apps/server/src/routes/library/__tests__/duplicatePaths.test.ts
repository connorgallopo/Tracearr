import { describe, it, expect } from 'vitest';
import { isCalledTheSame, nameSeveralIds, readEditions, readPath } from '../duplicatePaths.js';

const read = (path: string) => readPath(path, ['Copper Sky']);

describe('isCalledTheSame', () => {
  it.each([
    ['/m/Copper Sky (2023).mkv', '/d/Copper.Sky.2023.720p.BluRay.x264-ABC.mkv'],
    [
      'Copper.Sky.2023.PROPER.1080p.WEB.H264-ABC.mkv',
      'Copper.Sky.2023.REPACK.1080p.WEB.H264-D3F.mkv',
    ],
    [
      'Copper.Sky.2023.1080p.AMZN.WEB-DL.DDP5.1.H.264-ABC.mkv',
      'Copper Sky (2023) Bluray-1080p.mkv',
    ],
    [
      'Copper.Sky.2023.REMUX.AVC.DTS-HD.MA.5.1-ABC.mkv',
      'Copper.Sky.2023.1080p.BluRay.x264-DEF.mkv',
    ],
    ['Copper.Sky.2023.2160p.x265.10bit.HDR.TrueHD.7.1.Atmos-ABC.mkv', 'Copper Sky (2023).mkv'],
    ['/m/Copper Sky (2023) {tmdb-11}.mkv', '/m/Copper Sky (2023) [imdbid-tt0000012].mkv'],
    ['/m/Copper Sky.mkv', '/m/copper_sky.avi'],
    ['/m/Copper Sky (2023)/a.mkv', '/d/Copper Sky (2023)/a.avi'],
  ])('%s and %s', (first, second) => {
    expect(isCalledTheSame(read(first), read(second))).toBe(true);
  });

  it.each([
    ['/m/Copper Sky.mkv', '/m/Copper Sky - 013.mkv'],
    ['/m/Copper.Sky.2023.1080p.mkv', '/m/Copper.Sky.2023.Lisbon.1080p.mkv'],
    ['/m/Copper Sky 2023-07-14.ts', '/m/Copper Sky 2023-07-15.ts'],
    ['/m/2023-03-01/Copper Sky.mkv', '/m/2023-03-02/Copper Sky.mkv'],
    ['/m/Glass Harbor/Introduction.mkv', '/m/Paper Tides/Introduction.mkv'],
    ['/c/Glass/Module 1/Introduction.mkv', '/c/Wood/Module 1/Introduction.mkv'],
    ['/m/Glass Harbor (2023)/Extras/Interview.mkv', '/m/Tides (2023)/Extras/Interview.mkv'],
    ['/m/Glass Harbor (2023)/Trailer 1080p.mkv', '/m/Tides (2023)/Trailer 1080p.mkv'],
    ['/m/01 Glass/Copper Sky (2023).mkv', '/m/02 Glass/Copper Sky (2023).mkv'],
    ['/m/Copper Sky x264-cd1.mkv', '/m/Copper Sky x264-cd2.mkv'],
  ])('not %s and %s', (first, second) => {
    expect(isCalledTheSame(read(first), read(second))).toBe(false);
  });
});

describe('readPath', () => {
  it.each([
    ['Copper Sky 1 of 2.mkv', '1 2'],
    ['Copper Sky-1.mkv', '1'],
    ['Copper Sky a.mkv', 'a'],
    ['Copper Sky DVD1.mkv', 'dvd1'],
    ['Copper Sky Vol 1.mkv', '1'],
    ['Copper Sky Part Two.mkv', 'two'],
    ['Copper Sky 105 1080p.mkv', '105'],
    ['C:\\m\\Copper Sky cd1.avi', 'cd1'],
    ['Copper.Sky.2023.2160p.HDR10.DDP5.1.H.265.10bit-D3F.mkv', ''],
    ['Copper Sky [Bluray-2160p][DV HDR10Plus][DTS-X 7.1][VC1]-ABC.mkv', ''],
    ['Copper Sky (2023) [MPEG2][DTS-X].mkv', ''],
    ['Copper Sky [EAC3 5.1].mkv', ''],
    ['Copper Sky [1080p][x265]-SA89.mkv', ''],
    ['Copper Sky [1080p][x265]-cd1.mkv', 'cd1'],
    ['copper.sky.2015.dvdrip.xvid-abc.cd1.avi', 'cd1'],
    ['copper.sky.2015.dvdrip.xvid-abc.part2.avi', 'part2'],
    ['copper.sky.2015.dvdrip.xvid-abc.2.avi', '2'],
    ['copper.sky.2015.dvdrip.xvid-abc.b.avi', 'b'],
    ['copper.sky.2015.dvdrip.xvid-D3F_cd2.avi', 'cd2'],
    ['Copper Sky [1080p][x264]-ABC.cd2.mkv', 'cd2'],
    ['Copper.Sky.2015.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4', ''],
    ['Copper.Sky.2015.1080p.BluRay.DTS-ES.6.1.x264-ABC.mkv', ''],
    ['Copper.Sky.2015.1080p.BluRay.DTS-HD.HRA.7.1.x264-ABC.mkv', ''],
    ['Copper.Sky.2015.German.AC3D.5.1.DL.1080p.BluRay-ABC.mkv', ''],
    ['Copper.Sky.2015.REPACK2.1080p.x264.23.976fps.mkv', ''],
    ['Copper Sky (2015) - 1080p 10Mbps.mkv', ''],
    ['Copper Sky 2015 1080p 1.4GB.mkv', ''],
    ['Copper Sky {edition-50th Anniversary}.mkv', ''],
    ['Copper Sky - 05v2 [1080p][1A2B3C4D].mkv', '05'],
    ['', ''],
  ])('finds what counts in %s', (path, numbers) => {
    expect(read(path).numbers).toBe(numbers);
  });

  it.each([
    ['/tv/Copper Sky/S03E04.mkv', [30004, 30004]],
    ['/tv/Copper Sky/s03e04-e06 1080p.mkv', [30004, 30006]],
    ['/tv/Copper Sky/Copper Sky 3x04.mkv', [30004, 30004]],
    ['/tv/Copper.Sky.S03E04.720p/abc.mkv', [30004, 30004]],
    ['/tv/Copper Sky S01E01-E10/Copper Sky 7.mkv', null],
    ['/tv/Copper Sky 1920x1080.mkv', null],
  ])('reads the episode of %s', (path, episodes) => {
    expect(read(path).episodes).toEqual(episodes);
  });

  it.each([
    ['/m/Copper Sky (2020)/film.mkv', 2020],
    ['/m/Best of 2019/Copper Sky.mkv', null],
    ['/m/Copper Sky (2020)/Copper Sky (2023).mkv', null],
    ['/m/Copper Sky 2023-07-14.ts', null],
  ])('reads the year of %s', (path, year) => {
    expect(read(path).year).toBe(year);
  });

  it('does not take a year in the title for that of its release', () => {
    expect(readPath('/m/Winter 1984 (2001).mkv', ['Winter 1984']).year).toBe(2001);
  });
});

describe('readEditions', () => {
  it.each([
    ["Copper Sky Director's Cut.mkv", ['directors cut']],
    ['Copper Sky Director’s Cut.mkv', ['directors cut']],
    ['Copper Sky International Cut.mkv', ['international cut']],
    ['Copper Sky (Extended Edition).mkv', ['extended']],
    ['Copper Sky HSBS.mkv', ['3d']],
    ['Copper.Sky.2020.3D.1080p.mkv', ['3d']],
    ['Copper Sky Redux.mkv', ['redux']],
    ['Copper Sky (2020) Extended/film.mkv', ['extended']],
    ['Copper Sky Colorized.mkv', ['colorized']],
    ['Copper Sky {edition-Festival}/Copper Sky.mkv', ['festival']],
    ['Copper Sky IMAX/Copper Sky.mkv', ['imax']],
    ['Copper.Sky.2015.DC.1080p.BluRay.mkv', ['directors cut']],
    ['Copper Sky (2015) - Noir.mkv', ['noir']],
    ['Copper Sky (2015) {imdb-tt0000001} - Noir.mkv', ['noir']],
    ['Copper Sky (2015) - 1080p.mkv', []],
    ['Copper Sky (2015) - Copy.mkv', []],
    ['Copper Sky (2015) - Copy (1).mkv', []],
    ['Copper Sky (2015) {imdb-tt0000001} - [Hybrid][Remux-2160p][German DL][HEVC]-ABC.mkv', []],
    ['DC/Copper Sky (2015).mkv', []],
    ['Copper Sky.mkv', []],
  ])('%s', (path, editions) => {
    expect(readEditions(path, null)).toEqual(editions);
  });

  it('knows other spellings of one edition', () => {
    expect(readEditions('', 'Director S Cut')).toEqual(readEditions('', "Director's Cut"));
    expect(readEditions('', 'Openmatte')).toEqual(readEditions('', 'Open Matte'));
    expect(readEditions('', 'DC')).toEqual(readEditions('', "Director's Cut"));
    expect(readEditions('', 'Criterion Blu-ray')).toEqual(readEditions('', 'Criterion'));
    expect(readEditions('', 'Extended Imax')).toEqual(['extended', 'imax']);
  });

  it('goes by what the server says first, unless that is a release tag', () => {
    const film = '/m/Copper Sky {edition-Fan Cut} [Remux-2160p][HEVC]-ABC.mkv';
    expect(readEditions(film, '[Remux-2160p][HEVC]-ABC')).toEqual(['fan cut']);
    expect(readEditions('Copper Sky Extended.mkv', 'Theatrical Cut')).toEqual(['theatrical']);
  });
});

it('only compares ids of one source', () => {
  const severalIds = (...paths: string[]) => nameSeveralIds(paths.map(read));
  expect(severalIds('/m/Copper Sky {tmdb-11}.mkv', '/m/Copper Sky {tvdb-12}.mkv')).toBe(false);
  expect(severalIds('/m/Copper Sky {tmdb-11}.mkv', '/m/Copper Sky [tmdbid=12].mkv')).toBe(true);
});
