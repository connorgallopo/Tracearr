/**
 * Our database image, timescale/timescaledb-ha on PostgreSQL 18, has no TimescaleDB 2.24 to 2.26 any
 * more, and backups from those versions load at no other. This older one still has them, and a data
 * folder made with it goes on under the newer image.
 */
const OLD_BACKUP_IMAGE = {
  name: 'timescale/timescaledb-ha:pg18.6-ts2.32.0',
  timescaleVersions: [
    '2.24.0',
    '2.25.0',
    '2.25.1',
    '2.25.2',
    '2.26.0',
    '2.26.1',
    '2.26.2',
    '2.26.3',
    '2.26.4',
  ],
} as const;

/**
 * TimescaleDB's -ha images are built on Ubuntu and keep their data in another folder than the plain
 * ones, so an owner can only change between images of this kind and keep the data. A PostgreSQL 18
 * from Ubuntu's own packages looks the same.
 */
export const runsHaImageOn18 = (serverPgVersion: string) => /^18\b.*Ubuntu/.test(serverPgVersion);

/** The image to restore a backup on that this server has no TimescaleDB version for, if there is one. */
export function imageForOldBackup(backupVersion: string, serverPgVersion: string): string | null {
  const { name, timescaleVersions } = OLD_BACKUP_IMAGE;
  return runsHaImageOn18(serverPgVersion) &&
    timescaleVersions.some((version) => version === backupVersion)
    ? name
    : null;
}
