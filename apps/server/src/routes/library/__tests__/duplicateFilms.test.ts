import { describe, it, expect } from 'vitest';
import {
  groupFilms,
  type Film,
  type FilmGroup,
  type FilmTitle,
  type SimilarTitles,
} from '../duplicateFilms.js';

/** An hour long unless said otherwise */
function film(id: string, facts: Partial<Film> = {}): Film {
  return { id, minSecs: 3600, maxSecs: 3600, sizes: null, paths: null, ...facts };
}

const lasting = (id: string, secs: number | null, size: number) =>
  film(id, { minSecs: secs, maxSecs: secs, sizes: [size] });

function title(name: string, ...films: Film[]): FilmTitle {
  const digits = name.replace(/\D+/g, '');
  const numbers = digits ? ` ${digits} ` : ' ';
  return { name, mediaType: 'movie', year: 2021, digits, numbers, films };
}

const ids = (groups: FilmGroup[]) =>
  groups.map((group) => [...group.ids].sort()).sort((a, b) => a.join().localeCompare(b.join()));

async function group(titles: FilmTitle[], similar: SimilarTitles[] = []) {
  const { certain, possible } = await groupFilms(titles, similar);
  return { certain: ids(certain), possible: ids(possible) };
}

describe('groupFilms', () => {
  it('is certain about equal names, lengths and files, whatever the case or the resolution', async () => {
    expect(
      await group([
        title('copper sky', film('a'), film('b')),
        title('copper.sky.2021.720p', film('c')),
        title('tides', film('d')),
      ])
    ).toEqual({ certain: [['a', 'b', 'c']], possible: [] });
  });

  it.each([
    ['lengths within 5%', film('a'), lasting('b', 3720, 6)],
    [
      'years next to each other in the paths',
      film('a', { paths: ['/m/Copper Sky (2021).mkv'] }),
      film('b', { paths: ['/m/Copper Sky (2022).mkv'] }),
    ],
  ])('is certain about equal names with %s', async (_, first, second) => {
    expect(await group([title('copper sky', first, second)])).toEqual({
      certain: [['a', 'b']],
      possible: [],
    });
  });

  it.each([
    ['lengths more than 5% apart', film('a'), lasting('b', 3800, 6)],
    ['an unknown length', film('a'), lasting('b', null, 6)],
    [
      'numbers in the file names',
      film('a', { paths: ['/m/Copper Sky - 13.mkv'] }),
      film('b', { paths: ['/m/Copper Sky - 14.mkv'] }),
    ],
    [
      'numbers behind a release word',
      film('a', { paths: ['/m/Copper Sky 2021 1080p 210.mkv'] }),
      film('b', { paths: ['/m/Copper Sky 2021 1080p 211.mkv'] }),
    ],
    [
      'other words in the file names',
      film('a', { paths: ['/m/Copper.Sky.2021.Lisbon.1080p.mkv'] }),
      film('b', { paths: ['/m/Copper.Sky.2021.Porto.1080p.mkv'] }),
    ],
    [
      'dates for folders',
      film('a', { paths: ['/m/2021-03-01/Copper Sky.mkv'] }),
      film('b', { paths: ['/m/2021-08-09/Copper Sky.mkv'] }),
    ],
    [
      'nothing of the name in the file names',
      film('a', { paths: ['/m/arrival.mkv'] }),
      film('b', { paths: ['/m/departure.mkv'] }),
    ],
    [
      'a word in one file name',
      film('a', { paths: ['/m/Copper Sky.mkv'] }),
      film('b', { paths: ['/m/Copper Sky Semi.mkv'] }),
    ],
    [
      'files in the folders of two films',
      film('a', { paths: ['/m/Glass Harbor/Copper Sky.mkv'] }),
      film('b', { paths: ['/m/Paper Tides/Copper Sky.mkv'] }),
    ],
    [
      'years far apart in the paths',
      film('a', { paths: ['/m/Copper Sky (2018).mkv'] }),
      film('b', { paths: ['/m/Copper Sky (2021).mkv'] }),
    ],
    [
      'the ids of two films',
      film('a', { paths: ['/m/Copper Sky (2021) {tmdb-11}.mkv'] }),
      film('b', { paths: ['/m/Copper Sky (2021) {tmdb-12}.mkv'] }),
    ],
    [
      'two dates',
      film('a', { paths: ['/m/Copper Sky 2021-03-01.ts'] }),
      film('b', { paths: ['/m/Copper Sky 2021-09-11.ts'] }),
    ],
  ])('asks about equal names with %s', async (_, first, second) => {
    expect(await group([title('copper sky', first, second)])).toEqual({
      certain: [],
      possible: [['a', 'b']],
    });
  });

  it('asks about names that many videos share', async () => {
    const clips = title('img_1234', film('a'), film('b'));
    expect(await group([clips])).toEqual({ certain: [], possible: [['a', 'b']] });
  });

  it('knows one file by its size, whatever two servers say about it', async () => {
    const clips = title('img_1234', lasting('a', 100, 5), lasting('b', 200, 5));
    expect(await group([clips])).toEqual({ certain: [['a', 'b']], possible: [] });
  });

  it('lists the certain two of three films, and all three as possible', async () => {
    const titles = [title('copper sky', film('a'), film('b'), lasting('c', 4000, 6))];
    expect(await group(titles)).toEqual({ certain: [['a', 'b']], possible: [['a', 'b', 'c']] });
  });

  it('drops different episodes, days of a daily show, long series and other lengths', async () => {
    const nothing = { certain: [], possible: [] };
    const stamped = (stamp: string) => film(stamp, { paths: [`/m/${stamp}.ts`] });
    const numbered = (number: number) =>
      film(String(number), { paths: [`/m/Evening Brief - ${number}.mkv`] });

    for (const films of [
      [stamped('s01e01'), stamped('s01e02')],
      ['20210301', '20210302', '20210303'].map(stamped),
      [210, 211, 212, 213, 214, 215].map(numbered),
      [lasting('a', 100, 5), lasting('b', 131, 6)],
    ]) {
      expect(await group([title('evening brief', ...films)])).toEqual(nothing);
    }
  });

  it('takes the confidence of the best pair, also one found after the titles were joined', async () => {
    const titles = [
      title('copper sky', film('a')),
      title('copper sky returns', film('b')),
      title('copper sky returns home', film('c')),
    ];
    const { possible } = await groupFilms(titles, [
      [0, 1, 70],
      [0, 2, 65],
      [1, 2, 88],
    ]);

    expect(possible).toHaveLength(1);
    expect(possible[0]).toMatchObject({ confidence: 88 });
    expect(possible[0]!.ids).toHaveLength(3);
  });

  it('shows names that differ only in their ending, however long that is', async () => {
    const confidenceOf = async (first: string, second: string) => {
      const titles = [title(first, film('a')), title(second, film('b'))];
      return (await groupFilms(titles, [[0, 1, 61]])).possible.map((g) => g.confidence);
    };

    expect(await confidenceOf('copper sky', "copper sky collector's edition")).toEqual([70]);
    expect(await confidenceOf('garden in lisbon hd', 'garden in lisbon remastered')).toEqual([70]);
    expect(await confidenceOf('copper sky', 'copper sea')).toEqual([61]);
  });

  it('puts a film with two of another name before a more similar single one', async () => {
    const titles = [
      title('golden garden', film('garden')),
      title('golden tower hd', film('hd')),
      title('the golden tower uncut', film('a'), lasting('b', 4200, 6)),
    ];
    const { possible } = await groupFilms(titles, [
      [0, 1, 65],
      [1, 2, 60],
    ]);

    expect(possible.map((g) => [[...g.ids].sort(), g.confidence])).toEqual([
      [['a', 'b', 'hd'], 100],
    ]);
  });

  it('never joins two numbers through a title without one', async () => {
    const titles = [
      title('travel report', film('plain')),
      title('travel report 1', film('1a'), film('1b')),
      title('travel report 2', film('2a'), film('2b')),
    ];
    const similar: SimilarTitles[] = [
      [0, 1, 88],
      [0, 2, 88],
    ];

    expect(await group(titles, similar)).toEqual({
      certain: [
        ['1a', '1b'],
        ['2a', '2b'],
      ],
      possible: [['1a', '1b', 'plain']],
    });
  });

  it('prefers an edition of the same film to the same edition of another', async () => {
    const titles = [
      title('golden letter', film('a')),
      title('golden letter remastered', film('b')),
      title('silent letter', film('c')),
      title('silent letter remastered', film('d')),
    ];
    const { possible } = await group(titles, [
      [0, 1, 62],
      [1, 3, 76],
      [2, 3, 62],
    ]);

    expect(possible).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('leaves out a series, whose titles all resemble each other', async () => {
    const towns = ['lisbon', 'porto', 'lyon', 'cork', 'riga', 'oslo', 'bath'];
    const possibleOf = async (count: number) => {
      const titles = towns
        .slice(0, count)
        .map((town) => title(`harbour towns: ${town}`, film(town)));
      const pairs = titles.flatMap((_, a) =>
        titles.slice(a + 1).map((__, b): SimilarTitles => [a, a + 1 + b, 75])
      );
      return (await group(titles, pairs)).possible;
    };

    expect(await possibleOf(7)).toEqual([]);
    expect(await possibleOf(2)).toEqual([['lisbon', 'porto']]);
  });
});
