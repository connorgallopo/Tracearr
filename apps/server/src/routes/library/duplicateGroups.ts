/**
 * What the files of one group are to each other: copies that compete, versions kept side by side,
 * or files nobody can be sure about. A file is a byte size, whatever each server says about it.
 *
 * Files compete within a class: 4K and up or below it, and per edition.
 */

import { RESOLUTION_TIERS, type DuplicateDoubt, type DuplicateKind } from '@tracearr/shared';
import {
  isCalledTheSame,
  nameSeveralIds,
  readEditions,
  readPath,
  type PathFacts,
} from './duplicatePaths.js';

/** One file as one item lists it */
export interface Listing {
  itemId: string;
  mediaType: string;
  title: string;
  /** Show or artist */
  grandparentTitle: string | null;
  /** Season or album */
  parentTitle: string | null;
  /** Season and episode as the server numbers them */
  parentIndex: number | null;
  itemIndex: number | null;
  size: number | null;
  resolutionRank: number;
  seconds: number | null;
  path: string | null;
  serverEdition: string | null;
}

export interface GroupBasis {
  /** by id, by equal names, or only by similar ones */
  match: 'id' | 'recording' | 'name' | 'similar';
  listings: Listing[];
}

export interface Judgment {
  kind: DuplicateKind;
  doubt: DuplicateDoubt | null;
  totalBytes: number;
  /** Files that compete with each other */
  countedSizes: number[];
  savingsBytes: number;
  /** Bytes in 4K and up */
  uhdBytes: number;
}

interface PhysicalFile {
  size: number;
  rank: number;
  minSeconds: number | null;
  maxSeconds: number | null;
  /** The listing that speaks for the file, chosen without looking at ids */
  listing: Listing;
  editions: string[];
}

export const isUhd = (rank: number) => rank >= RESOLUTION_TIERS['4K'];
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const differ = (values: string[]) => new Set(values).size > 1;

/** Two servers may name one file differently; the choice must not depend on their order */
function saysMore(editions: string[], others: string[]): boolean {
  return (editions.length - others.length || (editions.join() > others.join() ? 1 : 0)) > 0;
}

function toFiles(listings: Listing[]): PhysicalFile[] {
  const files = new Map<number, PhysicalFile>();
  for (const listing of listings) {
    const { size, resolutionRank, seconds } = listing;
    if (size === null) continue;
    const editions =
      listing.mediaType === 'movie' ? readEditions(listing.path ?? '', listing.serverEdition) : [];
    const file = files.get(size);
    if (!file) {
      files.set(size, {
        size,
        rank: resolutionRank,
        minSeconds: seconds,
        maxSeconds: seconds,
        listing,
        editions,
      });
      continue;
    }
    file.rank = Math.max(file.rank, resolutionRank);
    if (saysMore(editions, file.editions)) file.editions = editions;
    if (seconds !== null) {
      file.minSeconds = Math.min(file.minSeconds ?? seconds, seconds);
      file.maxSeconds = Math.max(file.maxSeconds ?? seconds, seconds);
    }
    const { path } = file.listing;
    if (listing.path && (!path || listing.path < path)) file.listing = listing;
  }
  return [...files.values()];
}

/** Editions that every file has are part of the title: "Uncut Gems" */
export function sharedEditions(editions: string[][]): Set<string> {
  const [first = [], ...others] = editions;
  return new Set(first.filter((edition) => others.every((list) => list.includes(edition))));
}

function lengthsDiffer(files: PhysicalFile[], limit: number): boolean {
  const known = files.filter(({ minSeconds }) => minSeconds !== null);
  const longest = Math.max(...known.map(({ minSeconds }) => minSeconds ?? 0));
  const shortest = Math.min(...known.map(({ maxSeconds }) => maxSeconds ?? Infinity));
  return longest > shortest * limit;
}

/** "05" and "105" are a code too where the server has the file as season 1, episode 5 */
function readEpisodes(
  file: PathFacts | undefined,
  { parentIndex, itemIndex }: Listing
): PathFacts['episodes'] {
  if (!file || file.episodes) return file?.episodes ?? null;
  if (parentIndex === null || itemIndex === null || !/^\d+$/.test(file.numbers)) return null;
  if (![itemIndex, parentIndex * 100 + itemIndex].includes(Number(file.numbers))) return null;
  const code = parentIndex * 10000 + itemIndex;
  return [code, code];
}

function findDoubt({ match, listings }: GroupBasis, files: PhysicalFile[]): DuplicateDoubt | null {
  const mediaType = listings[0]?.mediaType;
  const names = listings.map((l) =>
    [l.title, l.grandparentTitle, l.parentTitle].join('\n').toLowerCase()
  );
  if (match === 'similar' && differ(names)) return 'name';
  if (match === 'recording') return null;

  // One item of several files is one title for its server
  const isNamed =
    match === 'similar' || (match === 'name' && differ(listings.map((l) => l.itemId)));
  // Silo sends no paths, and a missing one says nothing
  const named = files.flatMap(({ listing }) =>
    listing.path ? [{ ...listing, path: listing.path }] : []
  );
  // Most copies are called the same, and then there is nothing to read. A show is two folders up.
  const depth = isNamed ? -3 : -2;
  const isSameName = !differ(named.map(({ path }) => path.split(/[\\/]/).slice(depth).join('/')));
  const facts = isSameName
    ? []
    : named.map(({ path, title, grandparentTitle }) => readPath(path, [title, grandparentTitle]));

  if (nameSeveralIds(facts)) return 'name';
  if (mediaType === 'episode') {
    const codes = named.flatMap((listing, index) => {
      const code = readEpisodes(facts[index], listing);
      return code ? [code] : [];
    });
    const first = Math.max(...codes.map(([episode]) => episode));
    if (first > Math.min(...codes.map(([, episode]) => episode))) return 'episode';
    if (codes.length < facts.length && differ(facts.map(({ numbers }) => numbers)))
      return 'episode';
  } else if (
    differ(facts.map(({ numbers }) => numbers)) ||
    // "Disc 1/film.mkv", and not "Movies 2/Copper Sky.mkv"
    (!facts.some((file) => file.hasTitle) && differ(facts.map((file) => file.folderNumbers)))
  ) {
    return 'part';
  }
  if (mediaType === 'movie' || isNamed) {
    const years = facts.flatMap(({ year }) => year ?? []);
    if (Math.max(...years) - Math.min(...years) > 1) return 'year';
  }

  // Films of equal names were compared when they were grouped
  const isOnlyNamed = isNamed && mediaType !== 'movie';
  // Two editions, or an episode with a long lead-in, may differ by more than two copies of a film
  if (lengthsDiffer(files, isOnlyNamed ? 1.05 : 1.3)) return 'length';
  if (mediaType === 'movie' && byEdition(files).some((list) => lengthsDiffer(list, 1.1))) {
    return 'length';
  }
  if (match === 'similar') return 'unproven';
  if (!isOnlyNamed) return null;
  const [one, ...others] = facts;
  const isUnproven =
    files.some(({ minSeconds }) => minSeconds === null) ||
    (named.length > 0 && named.length < files.length) ||
    (one && others.some((file) => !isCalledTheSame(one, file)));
  return isUnproven ? 'unproven' : null;
}

function byEdition(files: PhysicalFile[]): PhysicalFile[][] {
  return [...Map.groupBy(files, ({ editions }) => editions.join('|')).values()];
}

/** Expects listings of at least two sizes */
export function judgeGroup(basis: GroupBasis): Judgment {
  const files = toFiles(basis.listings);
  const classes = byEdition(files).flatMap((list) => [
    list.filter(({ rank }) => isUhd(rank)),
    list.filter(({ rank }) => !isUhd(rank)),
  ]);
  const competing = classes.filter((list) => list.length > 1);
  const counted = competing.flat();
  const kept = competing.map((list) =>
    list.reduce((best, file) =>
      (file.rank - best.rank || file.size - best.size) > 0 ? file : best
    )
  );
  const doubt = findDoubt(basis, files);
  const sizes = files.map(({ size }) => size);
  const kind = doubt ? 'possible' : counted.length > 0 ? 'duplicate' : 'version';
  return {
    kind,
    doubt,
    totalBytes: sum(sizes),
    countedSizes: kind === 'duplicate' ? counted.map(({ size }) => size) : doubt ? sizes : [],
    savingsBytes:
      kind === 'duplicate'
        ? sum(counted.map(({ size }) => size)) - sum(kept.map(({ size }) => size))
        : 0,
    uhdBytes: sum(files.filter(({ rank }) => isUhd(rank)).map(({ size }) => size)),
  };
}
