/**
 * Reads what a file's path says about it, so that the files of one group can be compared with each
 * other. What two paths have in common says nothing, so no title has to be found in them.
 */

import { realEdition } from '../../services/mediaServer/shared/versionUtils.js';
import { EDITION, findEditions, toFileWords, toWords } from '../../utils/releaseNames.js';

export interface PathFacts {
  /** The file name without years, release words and extension */
  words: string;
  /** Whether the title is among them */
  hasTitle: boolean;
  /** The same for its folders, up to the one that names the film or show and two at most */
  folders: string;
  /** Everything in `words` that counts, in order, and a single letter behind other words */
  numbers: string;
  folderNumbers: string;
  /** Whether the file name has a year or a release word, as a film from a release does */
  isReleased: boolean;
  /** "Trailer" in the folder "Winter Harbor (2023)" */
  isInOtherFilm: boolean;
  /** The one year of the film, or null where a path has none or two */
  year: number | null;
  /** First and last episode of S03E04-E06, season * 10000 + episode */
  episodes: [first: number, last: number] | null;
  /** '20230301' */
  day: string | null;
  /** What the path names itself: {tmdb: 1234} */
  externalIds: Record<string, number>;
}

const EXTENSION = /\.[a-z0-9]{2,4}$/i;
/** {tmdb-1234}, [imdbid=tt0123456] or a bare tt0123456 */
const EXTERNAL_ID = /\b(?:(imdb|tmdb|tvdb)(?:id)?[-= ]?(?:tt)?|tt(?=\d{7}))(\d+)/gi;
/** DDP5.1, DTS-HD.MA.7.1 or [5.1] */
const CHANNELS =
  /(aac|e?ac3|ac3d|ddp?a?\+?|dts(?:[ .-](?:hd|x|es))?(?:[ .-](?:ma|hra))?|mp3|truehd|flac|l?pcm|opus|atmos)[ .-]?[12567]\.[01]\b|\[[2567]\.[01]\]/gi;
/** 23.976fps and 1.4GB, whose decimals are no number of their own */
const DECIMALS = /\b(\d{1,2})\.(?:\d(?= ?(?:[mk]bps|gb)\b)|\d{2,3}(?= ?fps\b))/gi;
const DATE =
  /(?<!\d)(?:((?:19|20)\d\d)[-._ ]?([01]\d)[-._ ]?([0-3]\d)|([0-3]\d)[-._]([01]\d)[-._]((?:19|20)\d\d))(?!\d)/g;
/** S03E04, S03E04-E06, S03E04E05 or 3x04 */
const EPISODE_CODE =
  /(?:s(\d{1,3})[ ._-]?e|(?<!\d)(\d{1,2})x(?=\d\d))(\d{1,4})((?:(?:[-+& ]*e|[-+])\d{1,3}(?![\dpi]))*)/i;
const YEAR = / ((?:19|20)\d\d)(?= |$)/g;
const NUMBER = /\d|^(?:one|two|three|four|five|eins|zwei|drei|vier|i{1,3}|iv|vi{0,3}|ix)$/;
const SEASON_FOLDER = /^(?:season|staffel|series|s) ?\d+$|^specials$/i;

const NAMED_EDITION = /\{edition-([^}]+)\}/i;
/** [1A2B3C4D] at the end of a fansub, and the 2 of "05v2" or "720p v2" */
const CHECKSUM_OR_REVISION = /\[(?=[^\]]*[a-f])[\da-f]{8}\]|(?<=\d|\dp )v\d\b/gi;

/** "Copper Sky (2015) - Noir": how Jellyfin has the versions of a film named */
const VERSION_LABEL = /\((?:19|20)\d\d\)(?: ?(?:\[[^\]]*\]|\{[^}]*\}))* - ([^[\]{}]+)$/;
const COPY = /^(?: (?:copy|kopie|copie|copia|backup|\d+))+$/;

function readLabel(fileName: string): string[] {
  const [, label = ''] = VERSION_LABEL.exec(fileName) ?? [];
  const { words, isReleased } = toFileWords(label);
  return words === '' || isReleased || COPY.test(words) ? [] : [words.trim()];
}

/** What the server calls the edition counts before what the path says */
export function readEditions(path: string, serverEdition: string | null): string[] {
  const named = realEdition(serverEdition) ?? NAMED_EDITION.exec(path)?.[1];
  if (named) {
    // A folder of this name is a publisher's
    const words = toWords(named).replace(/^ dc$/, ' directors cut');
    const editions = findEditions(words);
    return editions.length > 0 ? editions : [(toFileWords(named).words || words).trim()];
  }
  const segments = path.replace(EXTENSION, '').split(/[\\/]/).slice(-3);
  const editions = new Set(segments.flatMap((segment) => findEditions(toWords(segment))));
  return editions.size > 0 ? [...editions].sort() : readLabel(segments.at(-1) ?? '');
}

function readName(name: string) {
  const externalIds: Record<string, number> = {};
  let day: string | null = null;
  const plain = name
    .replace(EXTERNAL_ID, (_, source: string | undefined, id: string) => {
      externalIds[source?.toLowerCase() ?? 'imdb'] = Number(id);
      return ' ';
    })
    .replace(NAMED_EDITION, ' ')
    .replace(CHECKSUM_OR_REVISION, ' ')
    .replace(CHANNELS, ' $1')
    .replace(DECIMALS, '$1')
    .replace(
      DATE,
      (_, y?: string, m?: string, d?: string, d2?: string, m2?: string, y2?: string) => {
        day = `${y ?? y2}${m ?? m2}${d ?? d2}`;
        return ` ${day} `;
      }
    );
  const { words, isReleased } = toFileWords(plain);
  const years = [...words.matchAll(YEAR)].map(([, year]) => Number(year));
  const rest = words.replace(YEAR, '');
  const counted = rest.replace(EDITION, '').split(' ');
  const numbers = counted.filter(
    (word, index) =>
      NUMBER.test(word) || (index > 1 && index === counted.length - 1 && /^[a-z]$/.test(word))
  );
  return { words: rest, numbers: numbers.join(' '), years, day, isReleased, externalIds };
}

function readCode(name: string): PathFacts['episodes'] {
  const code = EPISODE_CODE.exec(name);
  if (!code) return null;
  const season = Number(code[1] ?? code[2]) * 10000;
  const last = code[4]?.match(/\d+/g)?.at(-1);
  return [season + Number(code[3]), season + Math.max(Number(code[3]), Number(last ?? 0))];
}

/** `names` are the title and the show: their years are no release years */
export function readPath(path: string, names: (string | null)[]): PathFacts {
  const [fileName = '', ...folders] = path.split(/[\\/]/).reverse();
  const file = readName(fileName.replace(EXTENSION, ''));
  const [folderName = '', parentName = ''] = folders.filter((name) => !SEASON_FOLDER.test(name));
  const [folder, parent] = [readName(folderName), readName(parentName)];

  const known = names.flatMap((name) => (name ? [toWords(name)] : []));
  const isNamed = ({ words }: { words: string }) => known.some((name) => words.includes(name));
  // "Best of 2019" is no folder of the film
  const isOwnFolder = isNamed(folder);
  // A film's folder has its year, and "Introduction/Introduction.mp4" is in many courses
  const isEnough = isOwnFolder && (known.length > 1 || folder.years.length > 0);
  const years = new Set(
    [...file.years, ...(isOwnFolder ? folder.years : [])].filter(
      (year) => !known.some((name) => name.includes(` ${year}`))
    )
  );
  const [year = null] = years;
  return {
    words: file.words,
    hasTitle: isNamed(file),
    folders: isEnough ? folder.words : `${parent.words}/${folder.words}`,
    numbers: file.numbers,
    folderNumbers: folder.numbers,
    isReleased: file.isReleased || file.years.length > 0,
    isInOtherFilm: [folder, parent].some(
      (name) => name.years.length > 0 && name.words !== '' && !isNamed(name)
    ),
    year: years.size === 1 ? year : null,
    // The folder of a whole season has a code too, so it only speaks for a file without numbers
    episodes: readCode(fileName) ?? (file.numbers === '' ? readCode(folderName) : null),
    day: file.day,
    externalIds: { ...folder.externalIds, ...file.externalIds },
  };
}

/** Whether two files are called the same, for names that no id confirms */
export function isCalledTheSame(a: PathFacts, b: PathFacts): boolean {
  return (
    a.words === b.words &&
    a.folderNumbers === b.folderNumbers &&
    // "Introduction" in the folders of two courses
    (a.folders === b.folders ||
      ((a.isReleased || b.isReleased) && !a.isInOtherFilm && !b.isInOtherFilm))
  );
}

/** Whether the paths name two films, whatever their server matched them to */
export function nameSeveralIds(files: PathFacts[]): boolean {
  const ids = files.flatMap(({ externalIds }) => Object.entries(externalIds));
  return new Set(ids.map(String)).size > new Set(ids.map(([source]) => source)).size;
}

export function areYearsApart(a: PathFacts, b: PathFacts): boolean {
  return a.year !== null && b.year !== null && Math.abs(a.year - b.year) > 1;
}
