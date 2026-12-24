/**
 * What a sync writes for items it has stored before, on real Postgres: nothing for one that still
 * matches the server, and the whole row for one that differs in any column taken from the server.
 *
 * Run with: pnpm --filter @tracearr/server test:integration librarySyncUnchangedRows
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { eq, getTableColumns, sql } from 'drizzle-orm';
import { createTestServer } from '@tracearr/test-utils/factories';
import { db } from '../../src/db/client.js';
import { libraryItems } from '../../src/db/schema.js';
import { librarySyncService } from '../../src/services/librarySync.js';
import type { MediaLibraryItem } from '../../src/services/mediaServer/index.js';

const LIBRARY_ID = 'tv';

/** Columns the server has no say in, or that follow another column */
const NOT_FROM_SERVER = new Set([
  'id',
  'serverId',
  'ratingKey',
  'firstSeenAt',
  'updatedAt',
  'removedSource',
  'replacesLibraryItemId',
  'dominantColor',
  'versionCount',
]);

function episode(ratingKey: string, overrides: Partial<MediaLibraryItem> = {}): MediaLibraryItem {
  return {
    ratingKey,
    title: 'Good\u0000 News \ud83d About Hell',
    mediaType: 'episode',
    year: 2022,
    addedAt: new Date('2026-11-05T20:00:00.123Z'),
    imdbId: 'tt11650328',
    tmdbId: 1982883,
    tvdbId: 8921394,
    plexGuid: 'plex://episode/60ec62ab2a0c2f0b4cd3b1d6',
    videoResolution: '4k',
    videoCodec: 'hevc',
    videoDynamicRange: 'dolby vision',
    audioCodec: 'eac3',
    audioChannels: 6,
    fileSize: 9_007_199_254_740_991,
    versionsFingerprint: 'fingerprint-1',
    versions: [{ serverVersionKey: 'v1', partCount: 1, fileSize: 9_007_199_254_740_991 }],
    filePath: '/tv/Severance/Season 01/S01E01 "Pilot".mkv',
    grandparentTitle: 'Severance',
    grandparentRatingKey: 'severance',
    parentTitle: 'Season 1',
    parentRatingKey: 'severance-s1',
    parentIndex: 1,
    itemIndex: 1,
    genres: ['Drama', 'Sci-Fi, "weird"'],
    ...overrides,
  };
}

const e2 = (overrides: Partial<MediaLibraryItem> = {}) =>
  episode('e2', {
    title: 'Half Loop',
    imdbId: 'tt11650330',
    tmdbId: 3376884,
    tvdbId: 8921395,
    plexGuid: 'plex://episode/60ec62ab2a0c2f0b4cd3b1d7',
    itemIndex: 2,
    ...overrides,
  });

const show: MediaLibraryItem = {
  ratingKey: 'severance',
  title: 'Severance',
  mediaType: 'show',
  addedAt: new Date('2026-11-05T20:00:00Z'),
  thumbPath: '/library/metadata/severance/thumb/1',
};

describe('library sync of items it has stored before', () => {
  let serverId: string;
  const upsert = (...items: MediaLibraryItem[]) =>
    librarySyncService.upsertItems(serverId, LIBRARY_ID, items);

  /** xmax is set on a row an upsert locked, even one it then left as it was */
  async function rows() {
    const result = await db.execute(sql`
      SELECT rating_key, xmin::text, xmax::text FROM library_items
      WHERE server_id = ${serverId} ORDER BY rating_key
    `);
    return result.rows as { rating_key: string; xmin: string; xmax: string }[];
  }

  beforeEach(async () => {
    serverId = (await createTestServer({ type: 'plex' })).id;
    await upsert(show);
    await upsert(episode('e1'), e2());
  });

  it('does not touch the rows of items that did not change', async () => {
    const before = await rows();

    await upsert(show);
    await upsert(episode('e1'), e2());

    expect(await rows()).toEqual(before);
  });

  it('writes only the item that changed, and stores a new one next to it', async () => {
    const before = await rows();

    await upsert(
      episode('e1'),
      e2({ title: 'Half Loop (Extended)' }),
      episode('e3', { imdbId: undefined, tmdbId: 3376885, tvdbId: undefined, itemIndex: 3 })
    );

    const after = await rows();
    expect(after.map((row) => row.rating_key)).toEqual(['e1', 'e2', 'e3', 'severance']);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]?.xmin).not.toBe(before[1]?.xmin);
  });

  it('puts back every column that comes from the server', async () => {
    const readItem = async () =>
      (await db.select().from(libraryItems).where(eq(libraryItems.ratingKey, 'e1')))[0];
    const stored = await readItem();
    const other = { string: 'other', number: 7, date: new Date(0), array: ['other'] };
    const left: string[] = [];

    for (const [name, column] of Object.entries(getTableColumns(libraryItems))) {
      if (NOT_FROM_SERVER.has(name)) continue;
      const kind = column.dataType.split(' ')[0] as keyof typeof other;
      // An item keeps the media row it is linked to, so only a missing link is made good
      const value = name === 'mediaId' ? null : other[kind];
      await db
        .update(libraryItems)
        .set({ [name]: value })
        .where(eq(libraryItems.ratingKey, 'e1'));

      await upsert(episode('e1'));

      const now = await readItem();
      const same = (key: string) =>
        JSON.stringify(now?.[key as keyof typeof now]) ===
        JSON.stringify(stored?.[key as keyof typeof stored]);
      if (!same(name)) left.push(name);
    }

    expect(left).toEqual([]);
  });
});
