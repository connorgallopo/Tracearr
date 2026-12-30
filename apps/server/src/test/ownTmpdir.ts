/**
 * Gives a test file a temporary folder of its own. Uploaded backups share one folder under it,
 * and a new upload removes the ones that wait there. Import it before the code under test.
 */
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const folder = mkdtempSync(join(tmpdir(), 'tracearr-test-'));
process.env.TMPDIR = folder;

afterAll(() => rm(folder, { recursive: true, force: true }));
