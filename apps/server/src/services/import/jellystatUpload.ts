/**
 * Uploaded Jellystat backups wait on disk, first for the owner to start the import and then for
 * the import worker. Which of the two shows in the file name, so it holds across a restart and
 * an upload starts only once. Job data holds the path only: BullMQ serializes job data into Redis
 * and loads it back on every status lookup, which a backup of several hundred MB cannot afford.
 */

import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

export const JELLYSTAT_UPLOAD_DIR = join(tmpdir(), 'tracearr-jellystat-uploads');

const PARTIAL = '.part';
const WAITING = '.upload';
const STARTED = '.backup';

const STALE_UPLOAD_AGE_MS = 60 * 60 * 1000;

export class JellystatUploadMissingError extends Error {
  constructor(cause?: unknown) {
    super('The uploaded Jellystat backup is no longer on the server. Upload it again.', { cause });
    this.name = 'JellystatUploadMissingError';
  }
}

export class JellystatUploadTooLargeError extends Error {
  constructor() {
    super('Backup file is larger than 500 MB');
    this.name = 'JellystatUploadTooLargeError';
  }
}

const uploadPath = (uploadId: string, state: string) =>
  join(JELLYSTAT_UPLOAD_DIR, `${uploadId}${state}`);

function isUploadPath(path: string): boolean {
  return dirname(resolve(path)) === JELLYSTAT_UPLOAD_DIR;
}

async function orMissing<T>(step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new JellystatUploadMissingError(error);
    }
    throw error;
  }
}

/** Saves an upload, in place of any other that was never started, and returns its id */
export async function saveJellystatUpload(
  file: Readable & { truncated?: boolean }
): Promise<string> {
  await mkdir(JELLYSTAT_UPLOAD_DIR, { recursive: true });
  const uploadId = randomUUID();
  const partial = uploadPath(uploadId, PARTIAL);
  try {
    await pipeline(file, createWriteStream(partial, { mode: 0o600 }));
    if (file.truncated) throw new JellystatUploadTooLargeError();
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  for (const name of await readdir(JELLYSTAT_UPLOAD_DIR)) {
    if (name.endsWith(WAITING)) await rm(join(JELLYSTAT_UPLOAD_DIR, name), { force: true });
  }
  await rename(partial, uploadPath(uploadId, WAITING));
  return uploadId;
}

/** The path of an upload whose import was not started */
export async function waitingJellystatUpload(uploadId: string): Promise<string> {
  const path = uploadPath(uploadId, WAITING);
  await orMissing(access(path));
  return path;
}

/** Takes an upload for an import and returns the path the import reads */
export async function startJellystatUpload(uploadId: string): Promise<string> {
  const path = uploadPath(uploadId, STARTED);
  await orMissing(rename(uploadPath(uploadId, WAITING), path));
  const now = new Date();
  await utimes(path, now, now);
  return path;
}

/** Gives back an upload taken for an import that was then refused */
export async function returnJellystatUpload(path: string): Promise<void> {
  await rename(path, uploadPath(basename(path, STARTED), WAITING));
}

/** The path of a started upload, checked to be one that is still there */
export async function startedJellystatUpload(path: string): Promise<string> {
  if (!path || !isUploadPath(path)) throw new JellystatUploadMissingError();
  await orMissing(access(path));
  return path;
}

export async function deleteWaitingJellystatUpload(uploadId: string): Promise<void> {
  await rm(uploadPath(uploadId, WAITING), { force: true });
}

export async function removeJellystatUpload(path: string | undefined): Promise<void> {
  if (!path || !isUploadPath(path)) return;
  await rm(path, { force: true });
}

export async function clearJellystatUploads(): Promise<void> {
  await rm(JELLYSTAT_UPLOAD_DIR, { recursive: true, force: true });
}

/**
 * Removes uploads no queued job points at. An upload is on disk before its
 * job exists, so anything written or started in the last hour is left alone.
 */
export async function sweepJellystatUploads(inUse: ReadonlySet<string>): Promise<number> {
  const names = await readdir(JELLYSTAT_UPLOAD_DIR).catch(() => []);
  let removed = 0;
  for (const name of names) {
    const path = join(JELLYSTAT_UPLOAD_DIR, name);
    if (inUse.has(path)) continue;
    const info = await stat(path).catch(() => null);
    if (!info || Date.now() - info.mtimeMs < STALE_UPLOAD_AGE_MS) continue;
    await rm(path, { force: true });
    removed++;
  }
  return removed;
}
