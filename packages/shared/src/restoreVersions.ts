import { compareVersions } from './releaseVersion.js';

/**
 * TimescaleDB versions whose internal tables are identical, so a backup made at one member loads
 * at another. Being in the same minor line is not enough: the tables changed inside 2.18, 2.20
 * and 2.26. Add a version only after comparing its install script with the rest of the group. The
 * all-in-one image has one version of each group (KEEP_TIMESCALEDB in docker/Dockerfile.supervised).
 */
const SAME_INTERNAL_TABLES: readonly (readonly string[])[] = [
  ['2.25.0', '2.25.1', '2.25.2'],
  ['2.26.0', '2.26.1', '2.26.2'],
  ['2.26.3', '2.26.4'],
  ['2.27.0', '2.27.1', '2.27.2', '2.27.3'],
  ['2.28.0', '2.28.1', '2.28.2', '2.28.3', '2.28.5'],
  ['2.29.0', '2.29.1', '2.29.2', '2.29.3'],
  ['2.32.0', '2.32.1', '2.32.2', '2.32.3'],
];

export type RestoreVersionPick =
  | { ok: true; loadAt: string }
  | {
      ok: false;
      reason: 'unreadable' | 'too_new' | 'not_loadable';
      /** Newest TimescaleDB version the database server can run, or null when it has none. */
      newest: string | null;
    };

/** Which TimescaleDB version a backup made at `backup` has to be loaded at on this server. */
export function pickRestoreVersion(
  backup: string,
  available: readonly string[]
): RestoreVersionPick {
  const isRelease = (version: string) => /^\d+\.\d+\.\d+$/.test(version);
  const releases = available.filter(isRelease).sort(compareVersions);
  const newest = releases.at(-1) ?? null;

  if (!isRelease(backup)) return { ok: false, reason: 'unreadable', newest };
  if (releases.includes(backup)) return { ok: true, loadAt: backup };

  const group = SAME_INTERNAL_TABLES.find((versions) => versions.includes(backup)) ?? [];
  const loadable = releases.filter((version) => group.includes(version));
  const loadAt =
    loadable.filter((version) => compareVersions(version, backup) < 0).at(-1) ?? loadable[0];
  if (loadAt) return { ok: true, loadAt };

  const tooNew = newest !== null && compareVersions(backup, newest) > 0;
  return { ok: false, reason: tooNew ? 'too_new' : 'not_loadable', newest };
}
