#!/usr/bin/env node
/**
 * Fails when a backup from the all-in-one image would not restore in the published compose setup,
 * or when the Helm chart runs another database image than that setup.
 * Needs Docker and a built @tracearr/shared.
 * Usage: node scripts/check-restore-versions.ts [database image to check instead]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { PUBLISHED_DATABASE_IMAGE } from '../apps/web/src/components/settings/data/databaseImage.ts';
import { pickRestoreVersion } from '../packages/shared/dist/restoreVersions.js';

const DOCKERFILE = 'docker/Dockerfile.supervised';
const COMPOSE = 'docker/examples/docker-compose.pg18.yml';
const CHART = 'docker/helm/tracearr/values.yaml';
const REPOSITORY = 'https://packagecloud.io/timescale/timescaledb/debian';
const POSTGRESQL = 18;
const PACKAGE = `timescaledb-2-postgresql-${POSTGRESQL}`;

function find(file: string, pattern: RegExp): string {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const match = pattern.exec(text)?.[1];
  if (!match) throw new Error(`${file} has nothing that matches ${pattern}`);
  return match;
}

function inImage(image: string, command: string, input?: Buffer): string {
  return execFileSync(
    'docker',
    ['run', '--rm', '-i', '--network=none', '--entrypoint', 'bash', image, '-ec', command],
    { input: input ?? '', maxBuffer: 64 * 1024 ** 2, stdio: ['pipe', 'pipe', 'inherit'] }
  ).toString();
}

async function download(path: string): Promise<Buffer> {
  const response = await fetch(`${REPOSITORY}/${path}`);
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** The package that Dockerfile.supervised installs, as published for amd64. */
async function supervisedPackage(packageVersion: string): Promise<Buffer> {
  const index = gunzipSync(await download('dists/bookworm/main/binary-amd64/Packages.gz'));
  const entry = index
    .toString()
    .split('\n\n')
    .find(
      (text) =>
        text.startsWith(`Package: ${PACKAGE}\n`) && text.includes(`\nVersion: ${packageVersion}\n`)
    );
  const field = (name: string) => new RegExp(`^${name}: (\\S+)$`, 'm').exec(entry ?? '')?.[1];
  const filename = field('Filename');
  if (!filename) throw new Error(`${REPOSITORY} has no ${PACKAGE} ${packageVersion}`);
  const deb = await download(filename);
  if (createHash('sha256').update(deb).digest('hex') !== field('SHA256')) {
    throw new Error(`${filename} does not match its checksum`);
  }
  return deb;
}

function fail(message: string): never {
  console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : `FAILED: ${message}`);
  process.exit(1);
}

const packageVersion = find(DOCKERFILE, /^ARG TIMESCALEDB_VERSION=(\S+)$/m);
const version = packageVersion.replace(/~.*/, '');
const composeImage = find(COMPOSE, /^\s+image: (timescale\/\S+)$/m);
const chartImage = `timescale/timescaledb-ha:${find(CHART, /^\s+repository: timescale\/timescaledb-ha\n\s+tag: ([^\s@]+)/m)}`;
if (chartImage !== composeImage) {
  fail(`${CHART} has the database image ${chartImage}, and ${COMPOSE} has ${composeImage}`);
}
const image = process.argv[2] ?? composeImage;
console.log(`all-in-one: TimescaleDB ${version}`);
console.log(`compose:    ${image}`);

const available = inImage(image, 'ls "$(pg_config --sharedir)/extension"')
  .split('\n')
  .flatMap((file) => /^timescaledb--(\d+\.\d+\.\d+)\.sql$/.exec(file)?.[1] ?? []);
console.log(`it has:     ${available.join(', ')}`);

const pick = pickRestoreVersion(version, available);
if (!pick.ok) {
  fail(`a backup from the all-in-one image (TimescaleDB ${version}) is refused: ${pick.reason}`);
}
console.log(`loads at:   ${pick.loadAt}`);

/**
 * What a backup fills or leans on when it loads: the tables, sequences and types of an install
 * script, and which of them a dump carries. Functions and views come with the server.
 */
const internalTables = (sql: string) =>
  sql.match(
    /^(?:CREATE (?:TABLE|TYPE|SEQUENCE|(?:UNIQUE )?INDEX)|ALTER (?:TABLE|TYPE|SEQUENCE)|SELECT pg_catalog\.pg_extension_config_dump)\b[^;]*;/gm
  ) ?? [];

const theirs = internalTables(
  inImage(
    image,
    `dpkg-deb --fsys-tarfile - | tar -xO ./usr/share/postgresql/${POSTGRESQL}/extension/timescaledb--${version}.sql`,
    await supervisedPackage(packageVersion)
  ).replaceAll(version, 'VERSION')
);
const ours = internalTables(
  inImage(
    image,
    `cat "$(pg_config --sharedir)/extension/timescaledb--${pick.loadAt}.sql"`
  ).replaceAll(pick.loadAt, 'VERSION')
);
if (theirs.length === 0) throw new Error(`Found no tables in the install script of ${version}`);
const differs = theirs.findIndex((statement, i) => statement !== ours[i]);
if (differs !== -1 || theirs.length !== ours.length) {
  const at = differs === -1 ? Math.min(theirs.length, ours.length) : differs;
  console.error(`${version}: ${theirs[at]}\n${pick.loadAt}: ${ours[at]}`);
  fail(
    `the internal tables of ${version} and ${pick.loadAt} differ, so one may not load the other`
  );
}
console.log(`the internal tables are identical, ${theirs.length} statements`);

if (image === composeImage || image === PUBLISHED_DATABASE_IMAGE.name) {
  const named = [PUBLISHED_DATABASE_IMAGE.name, ...PUBLISHED_DATABASE_IMAGE.timescaleVersions];
  const byName = (a: string, b: string) => a.localeCompare(b);
  if ([image, ...available].sort(byName).join() !== [...named].sort(byName).join()) {
    fail('apps/web/src/components/settings/data/databaseImage.ts does not describe this image');
  }
}
