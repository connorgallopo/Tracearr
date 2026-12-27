import type { LibraryStatusResponse } from '@/lib/api';

/** The library has no numbers to show yet. A status that has not loaded says nothing either way. */
export function libraryNeedsSetup(status: LibraryStatusResponse | undefined): boolean {
  return !!status && (!status.isSynced || status.needsBackfill || status.isBackfillRunning);
}
