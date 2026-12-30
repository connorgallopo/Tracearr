/**
 * Compares the names of films without an external id. It does not try to understand a name: two are
 * equal or they are not, and any word, number or sign that only one of them has is a difference.
 * Case, spaces, punctuation, accents on Latin letters, the film's own year and a few release words
 * are all that is left out.
 */

import { RELEASE_WORD, TITLE_RELEASE_GROUP, toWords } from '../../utils/releaseNames.js';

const RELEASE_END = new RegExp(`(?: (?:${RELEASE_WORD}))+$`);

/** Names cameras give, and words that only count something */
const SAYS_NOTHING =
  /^(?:.*\d.*|[^\p{L}\p{S}]*|img|mvi|mov|vid|dsc[nf]?|pxl|gopr|video|clip|film|movie|untitled|part|pt|teil|chapter|kapitel|episode|folge|lesson|lektion|scene|track|disc|disk|cd|vol|volume|no|nr|one|two|three|eins|zwei|drei)$/u;

/** Leaves a year alone that is part of a date */
function withoutYear(words: string, year: number): string {
  return words.replace(
    new RegExp(`(?<! \\d\\d? \\d\\d?) ${year}(?! \\d\\d?(?: |$))(?= |$)`, 'g'),
    ''
  );
}

export interface FilmName {
  /** Equal for two names that differ in nothing but the above */
  key: string;
  /** False for IMG_1234, "Chapter 3" or a date, which many videos share */
  saysSomething: boolean;
}

export function readFilmName(title: string, year: number): FilmName {
  const words = toWords(title.replace(TITLE_RELEASE_GROUP, '$1'));
  const key = (withoutYear(words, year).replace(RELEASE_END, '') || words || title).trim();
  return { key, saysSomething: key.split(' ').some((word) => !SAYS_NOTHING.test(word)) };
}
