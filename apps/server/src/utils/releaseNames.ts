/**
 * Words that file names use about a release: resolution, source and codec, and the edition of a
 * film. One list for everything that reads names.
 */

import { withoutAccents } from './listQuery.js';

/** Resolutions and codecs with a number in them, for JavaScript and PostgreSQL alike */
export const NUMBERED_RELEASE_WORD =
  '\\d{3,4}[pi]|[48]k|hdr10|[xh][ .]?26[45]|av1|(?:8|10|12)[ -]?bit|\\d+ ?fps';
export const RELEASE_WORD =
  '\\d{3,4}[pi]|[48]k|uhd|blu ?ray|b[dr]rip|web ?(?:dl|rip)|hdtv|dvdrip|[xh] ?26[45]|hevc|av1|xvid|dts|aac|e?ac3|ddp?';
/** Short codes that can be words too, so they only count in front of the source: [NF][WEBDL-1080p] */
const STREAMING_SERVICE =
  '(?:nf|dsnp|hmax|max|pcok|atvp|pmtp|hulu|ma|it|cr|stan|now|ip|sho)(?= web)';
/** Words a file name may have besides. In a title they can mean something: "Web Design". */
const FILE_RELEASE_WORD = `dts (?:hd(?: ma| hra)?|x|es)|${NUMBERED_RELEASE_WORD}|${RELEASE_WORD}|\\d{3,4}x\\d{3,4}|(?:proper|repack)\\d?|remux|web|hdr|hdr10(?:\\+|p|plus)|ac3d|ddpa|dd\\+|\\d+ ?(?:[mk]bps|[mg]b)|vc ?1|vp9|mpeg ?[24]|mp[23]|dv|hlg|\\dch|avc|truehd|atmos|flac|opus|l?pcm|dvd|sdtv|hybrid|amzn|${STREAMING_SERVICE}`;
const FILE_RELEASE_END = new RegExp(` (?:${FILE_RELEASE_WORD})$`);
const RELEASE_ANYWHERE = new RegExp(` (?:${FILE_RELEASE_WORD})(?= |$)`, 'g');
/** The same in titles, which are compared strictly */
export const TITLE_RELEASE_GROUP = /((?:[xh]\.?26[45]|hevc|av1|xvid))-\w+$/i;

/**
 * Who made the file, as in "x264-ABC", "x264-[YTS.MX]" and "[x264]-D4N5". "x264-cd1" and "x264-2of2"
 * count something; behind a bracket a number is more often a part of the name. What follows a dot,
 * as in "xvid-abc.cd1", is no longer the group.
 */
const FILE_RELEASE_GROUP =
  /(?:(?<=\])-(?!(?:cd|dvd|dis[ck]|pt|part)?\d+(?:of\d+)?(?![a-z\d]))[a-z\d]{2,}|(?<=\S)-(?!\d|[a-z]*\d+(?![a-z\d]))[a-z\d]{2,}\]?)(?=[._][^-]*$|$)|(?<=\S)-\[(?!\d|[a-z]*\d+\])[a-z\d.]{2,}\]$/i;

const KNOWN_EDITION =
  'extended|theatrical|unrated|uncut|uncensored|remaster(?:ed)?|restor(?:ed|ation)|imax|redux|3d|h?sbs|hou|open ?matte|colou?ri[sz]ed|black and (?:white|chrome)|langfassung|kinofassung';
/** Whatever stands before cut or version names one: "International Cut" */
export const EDITION = new RegExp(
  ` (?:(${KNOWN_EDITION})(?: (?:cut|version|edition))?|([\\p{L}]+ (?:cut|version|edition|edit|fassung)))(?= |$)`,
  'gu'
);

/** Lower case words, each behind a space. Marks and signs stay: they tell कल from काल and C from C++ */
export function toWords(text: string): string {
  const lower = text.toLowerCase().replace(/['’]/g, '');
  // Plain ASCII has no accents to look for
  const plain = /[^ -~]/.test(lower) ? withoutAccents(lower) : lower;
  const words = plain.replace(/[^\p{L}\p{N}\p{M}\p{S}#]+/gu, ' ').trim();
  return words && ` ${words}`;
}

/** The words of a file or folder name without those about the release */
export function toFileWords(name: string): {
  words: string;
  isReleased: boolean;
  hasGroup: boolean;
} {
  const group = FILE_RELEASE_GROUP.exec(name);
  const start = group ? toWords(name.slice(0, group.index)) : '';
  const hasGroup =
    group !== null && name[group.index - 1] === ']'
      ? start.search(RELEASE_ANYWHERE) >= 0
      : FILE_RELEASE_END.test(start);
  const all =
    group && hasGroup ? start + toWords(name.slice(group.index + group[0].length)) : toWords(name);
  const words = all.replace(RELEASE_ANYWHERE, '');
  return { words, isReleased: words !== all, hasGroup };
}

/** Other spellings of one edition */
const EDITION_NAMES: [spelling: RegExp, name: string][] = [
  [/^(?:h?sbs|hou)$/, '3d'],
  [/^openmatte$/, 'open matte'],
  [/^remaster$/, 'remastered'],
  [/^restoration$/, 'restored'],
];

/** "Director S Cut", which had an apostrophe once, and DC beside the year or a release word */
const DIRECTORS_CUT = new RegExp(
  ` directors? s? ?cut|(?<= (?:19|20)\\d\\d) dc(?= |$)| dc(?= (?:(?:19|20)\\d\\d|${RELEASE_WORD})(?: |$))`,
  'g'
);

/** The editions that words name, each once and in one order */
export function findEditions(words: string): string[] {
  const editions = [...words.replace(DIRECTORS_CUT, ' directors cut').matchAll(EDITION)].map(
    ([, known, named]) => {
      const edition = known ?? named ?? '';
      return EDITION_NAMES.find(([spelling]) => spelling.test(edition))?.[1] ?? edition;
    }
  );
  return [...new Set(editions)].sort();
}

/** 'fan cut', written as servers do */
export function editionLabel(editions: string[]): string | undefined {
  const label = editions
    .map((edition) =>
      /^(?:imax|3d)$/.test(edition)
        ? edition.toUpperCase()
        : edition.replace(/(?<=^| )\p{L}/gu, (letter) => letter.toUpperCase())
    )
    .join(', ');
  return label || undefined;
}
