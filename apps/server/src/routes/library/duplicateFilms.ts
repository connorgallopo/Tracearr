/**
 * Groups films without external ids into two lists. In the first are films that are one title for
 * all that is known: equal names that say something, lengths within 5%, and files that are called
 * the same. Everything else that looks alike is in the second, for a person to judge.
 *
 * For the second list films of one name start as one group. Names that contain one another go
 * first ("Copper Sky", "Copper Sky Extended"), then the most similar ones. A name that resembles
 * more than a handful of others is part of a series, and its likeness says nothing. Two groups
 * become one unless a film of the one contradicts a film of the other. When neither name contains
 * the other, at least half of the films across the two groups also have to resemble each other.
 * Ids have no say, so a library gives the same groups whatever its ids are.
 */

import { createPause } from '../../lib/eventLoopPause.js';
import { readFilmName, type FilmName } from './duplicateNames.js';
import {
  areYearsApart,
  isCalledTheSame,
  nameSeveralIds,
  readPath,
  type PathFacts,
} from './duplicatePaths.js';

export interface Film {
  id: string;
  /** Length of the shortest and the longest file, null unless every file's length is known */
  minSecs: number | null;
  maxSecs: number | null;
  sizes: (number | null)[] | null;
  paths: (string | null)[] | null;
}

/** The films of one title, year and media type */
export interface FilmTitle {
  name: string;
  mediaType: string;
  year: number;
  /** The numbers that tell one title from another: ' 3 12 ' */
  numbers: string;
  digits: string;
  films: Film[];
}

/** Places of two titles in the list and their similarity, 60 to 100 */
export type SimilarTitles = [first: number, second: number, confidence: number];

export interface FilmGroup {
  key: string;
  confidence: number;
  ids: string[];
}

const SERIES_SIZE = 5;
/** The least confidence of names that are equal but for their ending: what is shown by default */
const EQUAL_START = 70;

interface Member extends Film {
  title: FilmTitle;
  name: Name;
  /** Of each of its files; empty for a film whose name no other has */
  facts: PathFacts[];
  numbers: string;
  day: string | null;
}

/** Titles that are equal but for case, punctuation, year and release words */
interface Name extends FilmName {
  titles: FilmTitle[];
  links: Map<Name, { confidence: number; contained: boolean }>;
  groups: Set<Group>;
  /** A daily or weekly show; two dates can be one program recorded twice */
  recurring: boolean;
  /** Its files are numbered, so another number is another video */
  numbered: boolean;
}

interface Group {
  films: Member[];
  confidence: number;
}

function numbersDiffer(a: FilmTitle, b: FilmTitle): boolean {
  return !(a.numbers.includes(b.numbers) || b.numbers.includes(a.numbers) || a.digits === b.digits);
}

function episodesOrDaysDiffer(a: Member, b: Member): boolean {
  const [first, second] = [a.facts[0]?.episodes, b.facts[0]?.episodes];
  if (first && second) return Math.max(first[0], second[0]) > Math.min(first[1], second[1]);
  if (a.day === null || b.day === null || a.day === b.day) return false;
  return a.name.recurring || b.name.recurring;
}

function isOneFile(a: Film, b: Film): boolean {
  return a.sizes?.some((size) => size !== null && b.sizes?.includes(size)) ?? false;
}

/** How much longer the one is than the other, 1 for equal lengths. Null when one is unknown. */
function lengthRatio(a: Film, b: Film): { least: number; most: number } | null {
  if (a.minSecs === null || a.maxSecs === null || b.minSecs === null || b.maxSecs === null) {
    return null;
  }
  return {
    least: Math.max(a.minSecs, b.minSecs) / Math.min(a.maxSecs, b.maxSecs),
    most: Math.max(a.maxSecs, b.maxSecs) / Math.min(a.minSecs, b.minSecs),
  };
}

function contradict(a: Member, b: Member): boolean {
  if (numbersDiffer(a.title, b.title) || episodesOrDaysDiffer(a, b)) return true;
  if (a.name === b.name && a.name.numbered && a.numbers !== b.numbers) return true;
  // Two servers can report two bitrates for one file
  return (lengthRatio(a, b)?.least ?? 1) > 1.3 && !isOneFile(a, b);
}

function isCertain(a: Member, b: Member): boolean {
  if (isOneFile(a, b)) return true;
  return (
    a.name.saysSomething &&
    a.facts.every((file) =>
      b.facts.every(
        (other) =>
          isCalledTheSame(file, other) &&
          !areYearsApart(file, other) &&
          !nameSeveralIds([file, other])
      )
    ) &&
    (lengthRatio(a, b)?.most ?? Infinity) <= 1.05
  );
}

/** Expects the titles in an order that does not come from ids: it decides between equal pairs */
export async function groupFilms(
  titles: FilmTitle[],
  similar: SimilarTitles[]
): Promise<{ certain: FilmGroup[]; possible: FilmGroup[] }> {
  const pause = createPause();
  const names = new Map<string, Name>();
  const nameOf: Name[] = [];
  for (const title of titles) {
    await pause();
    const { key, saysSomething } = readFilmName(title.name, title.year);
    const id = `${title.mediaType}|${title.year}|${key}`;
    const name: Name = names.get(id) ?? {
      key,
      saysSomething,
      titles: [],
      links: new Map(),
      groups: new Set(),
      recurring: false,
      numbered: false,
    };
    name.titles.push(title);
    names.set(id, name);
    nameOf.push(name);
  }

  const certain: Member[][] = [];
  for (const name of names.values()) {
    await pause();
    const films = readFilms(name);
    const units: Member[][] = [];
    for (const film of films) {
      await pause();
      const unit = units.find((others) => others.every((other) => isCertain(film, other)));
      if (unit) unit.push(film);
      else units.push([film]);

      const group = [...name.groups].find((g) => !g.films.some((other) => contradict(film, other)));
      if (group) {
        group.films.push(film);
        group.confidence = 100;
      } else {
        name.groups.add({ films: [film], confidence: 0 });
      }
    }
    certain.push(...units);
  }

  for (const [first, second, confidence] of similar)
    link(nameOf[first], nameOf[second], confidence);
  for (const { a, b, confidence, contained } of pairsOf([...names.values()])) {
    await pause();
    for (const from of Array.from(b.groups)) {
      const into = [...a.groups].find((g) => g === from || belongTogether(g, from, contained));
      if (!into) continue;
      if (into !== from) merge(into, from);
      into.confidence = Math.max(into.confidence, confidence);
    }
  }

  const unitOf = new Map(certain.flatMap((unit) => unit.map((film) => [film, unit])));
  const groups = new Set([...names.values()].flatMap((name) => [...name.groups]));
  return {
    certain: certain.filter((unit) => unit.length > 1).map((unit) => toGroup('fuzzy', unit, 100)),
    possible: [...groups]
      .filter(({ films }) => new Set(films.map((film) => unitOf.get(film))).size > 1)
      .map(({ films, confidence }) => toGroup('similar', films, confidence)),
  };
}

function readFilms(name: Name): Member[] {
  // Their files only matter where there is something to compare
  const isAlone = name.titles.reduce((sum, { films }) => sum + films.length, 0) === 1;
  const films = name.titles.flatMap((title) =>
    title.films.map((film): Member => {
      const facts = isAlone
        ? []
        : (film.paths ?? []).map((path) => readPath(path ?? '', [title.name]));
      const numbers = facts.map((file) => file.numbers).join(' ');
      const day = facts.find((file) => file.day !== null)?.day ?? null;
      return { ...film, title, name, facts, numbers, day };
    })
  );
  name.recurring = new Set(films.flatMap(({ day }) => day ?? [])).size >= 3;
  name.numbered = new Set(films.map(({ numbers }) => numbers)).size > SERIES_SIZE;
  return films;
}

/** Whether two names are equal up to their last word, such as "HD" and "Remastered" */
function startAlike(a: string, b: string): boolean {
  const start = a.slice(0, a.lastIndexOf(' '));
  return start.split(' ').length >= 3 && start === b.slice(0, b.lastIndexOf(' '));
}

function link(a: Name | undefined, b: Name | undefined, similarity: number): void {
  if (!a || !b || a === b || (a.links.get(b)?.confidence ?? 0) >= similarity) return;
  const contained = a.key.includes(b.key) || b.key.includes(a.key);
  // A long ending costs similarity, although all the rest is equal
  const confidence =
    contained || startAlike(a.key, b.key) ? Math.max(similarity, EQUAL_START) : similarity;
  const both = { confidence, contained };
  a.links.set(b, both);
  b.links.set(a, both);
}

/** Every link once, the best first, without those of a series */
function pairsOf(names: Name[]) {
  const inSeries = new Set(names.filter(({ links }) => links.size > SERIES_SIZE));
  const inContainedSeries = new Set(
    [...inSeries].filter(
      ({ links }) => [...links.values()].filter((l) => l.contained).length > SERIES_SIZE
    )
  );
  const seen = new Set<Name>();
  const pairs = names.flatMap((a) => {
    seen.add(a);
    return [...a.links].flatMap(([b, { confidence, contained }]) => {
      const series = contained ? inContainedSeries : inSeries;
      return seen.has(b) || series.has(a) || series.has(b) ? [] : [{ a, b, confidence, contained }];
    });
  });
  // Films of one name are a match already, so what belongs to them goes before two single films
  const hasMatch = ({ a, b }: { a: Name; b: Name }) =>
    [a, b].some(({ groups }) => [...groups].some(({ films }) => films.length > 1));
  return pairs
    .map((pair) => ({ ...pair, matched: hasMatch(pair) }))
    .sort(
      (p, q) =>
        Number(q.contained) - Number(p.contained) ||
        Number(q.matched) - Number(p.matched) ||
        q.confidence - p.confidence
    );
}

function belongTogether(a: Group, b: Group, contained: boolean): boolean {
  let alike = 0;
  for (const film of a.films) {
    for (const other of b.films) {
      if (contradict(film, other)) return false;
      if (film.name.links.has(other.name)) alike++;
    }
  }
  return contained || alike * 2 >= a.films.length * b.films.length;
}

function merge(into: Group, from: Group): void {
  for (const film of from.films) {
    into.films.push(film);
    film.name.groups.delete(from);
    film.name.groups.add(into);
  }
  into.confidence = Math.max(into.confidence, from.confidence);
}

function toGroup(prefix: 'fuzzy' | 'similar', films: Member[], confidence: number): FilmGroup {
  const [first] = films;
  return {
    key: `${prefix}:${first?.title.name}:${first?.id}`,
    confidence,
    ids: films.map((film) => film.id),
  };
}
