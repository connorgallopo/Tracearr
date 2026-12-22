/** Rows and runs shared by the media announce and flush tests. */

import type { MediaQuality } from '../../automations/types.js';
import type {
  CollectedChange,
  MediaAnnounceRun,
  PriorMediaRow,
  SyncedMediaRow,
} from '../mediaAnnounce.js';

export const server = { id: 'server-1', name: 'Basement', type: 'plex' as const };
export const firstSeen = new Date('2026-08-21T12:00:00Z');
const earlier = new Date('2026-01-01T00:00:00Z');

export const quality = (overrides: Partial<MediaQuality> = {}): MediaQuality => ({
  resolution: '1080p',
  dynamicRange: 'sdr',
  videoCodec: 'H264',
  audioCodec: 'AC3',
  audioChannels: 6,
  fileSize: 8_000_000_000,
  ...overrides,
});

export const synced = (overrides: Partial<SyncedMediaRow> = {}): SyncedMediaRow => ({
  id: 'item-1',
  ratingKey: 'rk-1',
  mediaId: null,
  firstSeenAt: earlier,
  title: 'Cars',
  grandparentTitle: null,
  parentTitle: null,
  grandparentRatingKey: null,
  parentRatingKey: null,
  parentIndex: null,
  itemIndex: null,
  mediaType: 'movie',
  year: 2006,
  imdbId: null,
  tmdbId: null,
  tvdbId: null,
  thumbPath: null,
  quality: quality(),
  ...overrides,
});

export const collectedOf = (rows: SyncedMediaRow[]): CollectedChange[] =>
  rows.map((row) => ({
    change: { kind: 'added' as const, row },
    libraryId: '1',
    libraryName: 'Shows',
  }));

export const priorOf = (rows: Array<[string, PriorMediaRow]>) => new Map(rows);

export const both = { added: true, upgraded: true };

export const runWithBudget = (remaining: number): MediaAnnounceRun => ({
  server,
  budget: { remaining, suppressed: 0 },
  collected: [],
});

export const announceFor = (run: MediaAnnounceRun, listening = both) => ({
  server,
  libraryName: 'Movies',
  budget: run.budget,
  run,
  listening,
});
