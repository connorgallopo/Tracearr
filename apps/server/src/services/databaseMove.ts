/**
 * How the all-in-one image's move to a newer PostgreSQL went. Its entrypoint writes the file
 * before the server starts. New installs never have it. Another kind of install can, when its
 * /data/tracearr comes from an all-in-one one, and there it means nothing.
 */

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { DatabaseMove, DatabaseMoveNotice } from '@tracearr/shared';
import { isSupervisedImage } from './storageCheck.js';

const MOVE_FILE = '/data/tracearr/database-move.json';

const moveSchema: z.ZodType<DatabaseMove> = z.union([
  z.object({ state: z.literal('done') }),
  z.object({ state: z.literal('stayed'), reason: z.literal('failed') }),
  z.object({
    state: z.literal('stayed'),
    reason: z.literal('space'),
    neededBytes: z.number().nonnegative(),
    freeBytes: z.number().nonnegative(),
  }),
]);

interface DatabaseMoveDeps {
  readFile: () => Promise<string>;
  isDirectory?: (path: string) => Promise<boolean>;
}

const defaultDeps: DatabaseMoveDeps = { readFile: () => readFile(MOVE_FILE, 'utf8') };

let dismissed = false;

export async function readDatabaseMove(deps = defaultDeps): Promise<DatabaseMove | null> {
  if (!(await isSupervisedImage(deps.isDirectory))) return null;
  try {
    return moveSchema.parse(JSON.parse(await deps.readFile()));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[DatabaseMove] could not read ${MOVE_FILE}:`, err);
    }
    return null;
  }
}

export async function getDatabaseMove(deps = defaultDeps): Promise<DatabaseMoveNotice> {
  return { move: await readDatabaseMove(deps), dismissed };
}

export function dismissDatabaseMove(): void {
  dismissed = true;
}
