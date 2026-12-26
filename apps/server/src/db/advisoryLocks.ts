/**
 * Every fixed advisory lock number, as Postgres has one space of them for the whole database. Keep
 * a number for good: an instance of an older version can run beside this one and only shares a lock
 * with it by the number.
 */
export const ADVISORY_LOCKS = {
  aggregateBackfill: 875_100_001,
  schemaMigrations: 875_100_002,
  destinationsMigration: 875_100_003,
  automationModelMigration: 875_100_004,
  automationTemplates: 875_100_005,
  systemEventsMigration: 875_100_006,
  pushDelivery: 875_100_007,
  librarySnapshotCleanupSwitch: 875_100_008,
  expiredLibrarySnapshots: 875_100_009,
  librarySnapshotCleanupOff: 875_100_010,
  databaseDump: 875_100_011,
} as const;
