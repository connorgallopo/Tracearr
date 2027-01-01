/**
 * The database image in docker/examples/docker-compose.pg18.yml and the TimescaleDB versions it
 * can run. scripts/check-restore-versions.ts fails when either no longer matches.
 */
export const PUBLISHED_DATABASE_IMAGE = {
  name: 'timescale/timescaledb-ha:pg18.7-ts2.32.3',
  timescaleVersions: [
    '2.23.0',
    '2.23.1',
    '2.27.0',
    '2.27.1',
    '2.27.2',
    '2.27.3',
    '2.28.0',
    '2.28.1',
    '2.28.2',
    '2.28.3',
    '2.28.5',
    '2.29.0',
    '2.29.1',
    '2.29.2',
    '2.29.3',
    '2.30.0',
    '2.30.1',
    '2.30.2',
    '2.30.3',
    '2.31.0',
    '2.31.2',
    '2.32.0',
    '2.32.1',
    '2.32.2',
    '2.32.3',
  ],
} as const;
