import '../../../test/ownTmpdir.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat, utimes } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import {
  JELLYSTAT_UPLOAD_DIR,
  JellystatUploadMissingError,
  JellystatUploadTooLargeError,
  clearJellystatUploads,
  deleteWaitingJellystatUpload,
  removeJellystatUpload,
  returnJellystatUpload,
  saveJellystatUpload,
  startJellystatUpload,
  startedJellystatUpload,
  sweepJellystatUploads,
  waitingJellystatUpload,
} from '../jellystatUpload.js';

const save = (text: string) => saveJellystatUpload(Readable.from([text]));

const TWO_HOURS_AGO = new Date(Date.now() - 2 * 60 * 60 * 1000);

describe('jellystatUpload', () => {
  afterEach(async () => {
    await clearJellystatUploads();
  });

  it('writes the upload to disk and finds it by its id', async () => {
    const uploadId = await saveJellystatUpload(Readable.from(['[{"a":', '1}]']));

    expect(await readFile(await waitingJellystatUpload(uploadId), 'utf-8')).toBe('[{"a":1}]');
  });

  it('replaces an upload that was never started, and keeps a started one', async () => {
    const started = await startJellystatUpload(await save('started'));
    const waiting = await save('waiting');
    const latest = await save('latest');

    await expect(waitingJellystatUpload(waiting)).rejects.toBeInstanceOf(
      JellystatUploadMissingError
    );
    expect(await readFile(await waitingJellystatUpload(latest), 'utf-8')).toBe('latest');
    expect(await readFile(started, 'utf-8')).toBe('started');
  });

  it('keeps the previous upload when the new one fails or is cut off at the limit', async () => {
    const waiting = await save('waiting');
    const broken = Readable.from(
      (function* () {
        yield 'half';
        throw new Error('connection lost');
      })()
    );
    await expect(saveJellystatUpload(broken)).rejects.toThrow('connection lost');
    const truncated = Object.assign(Readable.from(['too much']), { truncated: true });
    await expect(saveJellystatUpload(truncated)).rejects.toBeInstanceOf(
      JellystatUploadTooLargeError
    );

    expect(existsSync(await waitingJellystatUpload(waiting))).toBe(true);
    expect(await readdir(JELLYSTAT_UPLOAD_DIR)).toHaveLength(1);
  });

  it('starts an upload once, and gives it back when no import took it', async () => {
    const uploadId = await save('backup');
    const path = await startJellystatUpload(uploadId);

    await expect(startJellystatUpload(uploadId)).rejects.toBeInstanceOf(
      JellystatUploadMissingError
    );
    expect(await startedJellystatUpload(path)).toBe(path);
    await returnJellystatUpload(path);
    expect(await startJellystatUpload(uploadId)).toBe(path);
  });

  it('deletes a waiting upload and leaves a started one alone', async () => {
    const started = await save('started');
    const path = await startJellystatUpload(started);
    const waiting = await save('waiting');

    await deleteWaitingJellystatUpload(started);
    await deleteWaitingJellystatUpload(waiting);
    await deleteWaitingJellystatUpload(waiting);

    expect(existsSync(path)).toBe(true);
    expect(await readdir(JELLYSTAT_UPLOAD_DIR)).toHaveLength(1);
  });

  it('reports a missing upload, and a path outside the upload folder, as missing', async () => {
    const path = await startJellystatUpload(await save('x'));
    await removeJellystatUpload(path);

    await expect(startedJellystatUpload(path)).rejects.toBeInstanceOf(JellystatUploadMissingError);
    await expect(startedJellystatUpload('/etc/hosts')).rejects.toBeInstanceOf(
      JellystatUploadMissingError
    );
    await expect(waitingJellystatUpload(randomUUID())).rejects.toBeInstanceOf(
      JellystatUploadMissingError
    );
  });

  it('sweeps old uploads no job points at and keeps the rest', async () => {
    const orphan = await startJellystatUpload(await save('orphan'));
    const queued = await startJellystatUpload(await save('queued'));
    const fresh = await startJellystatUpload(await save('fresh'));
    const waiting = await waitingJellystatUpload(await save('waiting'));
    for (const path of [orphan, queued, waiting]) {
      await utimes(path, TWO_HOURS_AGO, TWO_HOURS_AGO);
    }

    expect(await sweepJellystatUploads(new Set([queued]))).toBe(2);
    expect([orphan, queued, fresh, waiting].map((path) => existsSync(path))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it('counts the hour of a started upload from its start', async () => {
    const uploadId = await save('late start');
    await utimes(await waitingJellystatUpload(uploadId), TWO_HOURS_AGO, TWO_HOURS_AGO);

    const path = await startJellystatUpload(uploadId);
    expect(Date.now() - (await stat(path)).mtimeMs).toBeLessThan(60_000);
  });
});
