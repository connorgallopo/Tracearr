/**
 * The database image in docker/examples/docker-compose.pg18.yml and the TimescaleDB versions it
 * can run. scripts/check-restore-versions.ts fails when either no longer matches.
 */
export const PUBLISHED_DATABASE_IMAGE = {
  name: 'timescale/timescaledb-ha:pg18.4-ts2.29.1',
  timescaleVersions: [
    '2.23.0',
    '2.23.1',
    '2.24.0',
    '2.25.0',
    '2.25.1',
    '2.25.2',
    '2.26.0',
    '2.26.1',
    '2.26.2',
    '2.26.3',
    '2.26.4',
    '2.27.0',
    '2.27.1',
    '2.27.2',
    '2.28.0',
    '2.28.1',
    '2.28.2',
    '2.28.3',
    '2.29.0',
    '2.29.1',
  ],
} as const;
