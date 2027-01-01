/**
 * Library Duplicates Route
 *
 * GET /duplicates - titles with two or more DISTINCT physical files (distinct
 * byte size, the same mirror heuristic the storage totals use), in three lists.
 * Mirror-only groups never ship, which keeps mirrored multi-server deployments
 * from drowning real duplicates in zero-savings noise.
 *
 * A title is a duplicate when two of its files compete: both 4K and up or both
 * below it, and of one edition. Only those files count; reclaimable is all of
 * them but the best of each class. Without such files the group is a version: a
 * 4K file beside a lower one, or two editions. Whatever is in doubt is possible
 * and frees nothing.
 *
 * Items match by imdb, else tmdb, else tvdb id, a track by its MusicBrainz id,
 * and without any by name; one item with several files is a group as well. An
 * episode's key also carries its season and episode number: Plex's agents attach
 * another episode's id to an item often enough that the id alone pairs two
 * different episodes (#1223). An id is doubted when the file names differ in a
 * number, the years in the paths by more than one, or the lengths by too much.
 *
 * Names only count for items with no external ID, and make a title only where
 * the lengths are known and within 5% and the files are called the same. Films
 * are compared within one year, episodes within one show and episode number.
 * A track's MusicBrainz id names one track of one release, so it groups the
 * same album's track and never a song's appearances on other albums. Untagged
 * tracks are compared within one artist, one album or its other editions, and
 * one track number; their year is often missing and differs by edition.
 *
 * duplicateList.ts finds the groups. Its whole result is cached, a page is a
 * slice of it, and only that slice is hydrated - building every group in Node
 * exceeded postgres's 65535 bind-parameter cap on large mirrored installs.
 */

import type { FastifyPluginAsync } from 'fastify';
import { sql } from 'drizzle-orm';
import {
  REDIS_KEYS,
  CACHE_TTL,
  LEGACY_VERSION_SENTINEL,
  libraryDuplicatesQuerySchema,
  type LibraryDuplicatesQueryInput,
  type DuplicateItem,
  type DuplicateItemVersion,
  type DuplicateGroup,
  type DuplicateKind,
  type DuplicatesResponse,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import { resolveServerIds } from '../../utils/serverFiltering.js';
import { serverCacheSegment } from '../../lib/scope.js';
import { realEdition } from '../../services/mediaServer/shared/versionUtils.js';
import { editionLabel } from '../../utils/releaseNames.js';
import { sharedEditions } from './duplicateGroups.js';
import {
  findDuplicates,
  secondsSql,
  type DuplicateList,
  type SavedGroup,
} from './duplicateList.js';
import { readEditions } from './duplicatePaths.js';
import { buildLibraryCacheKey, withComputeSingleFlight } from './utils.js';

/** Raw item details row */
interface ItemDetailsRow {
  id: string;
  server_id: string;
  server_name: string;
  library_id: string | null;
  library_name: string | null;
  title: string;
  year: number | null;
  media_type: string;
  grandparent_title: string | null;
  parent_title: string | null;
  parent_index: number | null;
  item_index: number | null;
  file_size: string | null;
  video_resolution: string | null;
}

interface VersionRow {
  library_item_id: string;
  server_version_key: string;
  video_resolution: string | null;
  video_codec: string | null;
  audio_codec: string | null;
  audio_channels: number | null;
  duration_seconds: number | null;
  edition_title: string | null;
  file_size: string | null;
  file_path: string | null;
}

/** Shows the edition a path names where the server names none, but no word that every file has */
function withEditions(items: DuplicateItem[]): DuplicateItem[] {
  const read = (version: DuplicateItemVersion) =>
    readEditions(version.filePath ?? '', version.editionTitle);
  const films = items.filter(({ mediaType }) => mediaType === 'movie');
  const shared = sharedEditions(films.flatMap(({ versions }) => versions.map(read)));
  return items.map((item) => ({
    ...item,
    versions: item.versions.map((version) => ({
      ...version,
      editionTitle:
        realEdition(version.editionTitle) ??
        (item.mediaType === 'movie'
          ? (editionLabel(read(version).filter((edition) => !shared.has(edition))) ?? null)
          : null),
    })),
  }));
}

/** The order of one list. Groups without a value go last either way, and equal ones by title. */
function orderOf(
  kind: DuplicateKind,
  sortBy: LibraryDuplicatesQueryInput['sortBy'],
  sortOrder: LibraryDuplicatesQueryInput['sortOrder']
): (a: SavedGroup, b: SavedGroup) => number {
  const sizeAt = kind === 'duplicate' ? 3 : kind === 'possible' ? 2 : 6;
  const valueAt = sortBy === 'title' ? 8 : sortBy === 'plays' ? 7 : sizeAt;
  const direction = sortOrder === 'asc' ? 1 : -1;
  return (a, b) => {
    const [x, y] = [a[valueAt], b[valueAt]];
    if (x === null || y === null) return Number(x === null) - Number(y === null) || a[8] - b[8];
    return (x - y) * direction || a[8] - b[8];
  };
}

export const libraryDuplicatesRoute: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: LibraryDuplicatesQueryInput }>(
    '/duplicates',
    { preHandler: [app.requirePermission('insights', 'read')] },
    async (request, reply) => {
      const query = libraryDuplicatesQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.badRequest('Invalid query parameters');
      }

      const { serverIds, kind, sortBy, sortOrder, page, pageSize } = query.data;
      const resolvedIds = resolveServerIds(request.user, undefined, serverIds);
      const cacheKey = buildLibraryCacheKey(
        REDIS_KEYS.LIBRARY_DUPLICATES,
        serverCacheSegment(resolvedIds)
      );

      let list: DuplicateList | undefined;
      const cached = await app.redis.get(cacheKey);
      if (cached) {
        try {
          list = JSON.parse(cached) as DuplicateList;
        } catch {
          // Fall through to compute
        }
      }

      const computeList = async (): Promise<DuplicateList> => {
        // A sync clears every key that starts like this one, and then the list is outdated
        const startedKey = `${cacheKey}:started`;
        await app.redis.setex(startedKey, CACHE_TTL.LIBRARY_DUPLICATES, '1').catch(() => undefined);
        const computed = await findDuplicates(
          async (query) => (await db.execute(query)).rows,
          resolvedIds
        );
        // Redis refusing must not cost the caller a result that took this long
        if (await app.redis.get(startedKey).catch(() => null)) {
          await app.redis
            .setex(cacheKey, CACHE_TTL.LIBRARY_DUPLICATES, JSON.stringify(computed))
            .catch(() => undefined);
        }
        return computed;
      };

      list ??= await withComputeSingleFlight(
        app.redis,
        cacheKey,
        computeList,
        (raw) => JSON.parse(raw) as DuplicateList
      );
      const pageGroups = list.groups[kind]
        .toSorted(orderOf(kind, sortBy, sortOrder))
        .slice((page - 1) * pageSize, page * pageSize);

      // Hydrate details for this page's items only
      const pageItemIds = Array.from(new Set(pageGroups.flatMap(([, itemIds]) => itemIds)));
      const itemDetailsMap = new Map<string, ItemDetailsRow>();
      const versionsByItem = new Map<string, DuplicateItemVersion[]>();
      if (pageItemIds.length > 0) {
        const idsArray = `{${pageItemIds.join(',')}}`;

        const itemsResult = await db.execute(sql`
          SELECT
            li.id,
            li.server_id,
            s.name AS server_name,
            li.library_id,
            l.name AS library_name,
            li.title,
            li.year,
            li.media_type,
            li.grandparent_title,
            li.parent_title,
            li.parent_index,
            li.item_index,
            li.file_size::text AS file_size,
            li.video_resolution
          FROM library_items li
          JOIN servers s ON li.server_id = s.id
          LEFT JOIN libraries l ON l.server_id = li.server_id AND l.library_id = li.library_id
          WHERE li.id = ANY(${idsArray}::uuid[])
            AND li.removed_at IS NULL
        `);
        for (const row of itemsResult.rows as unknown as ItemDetailsRow[]) {
          itemDetailsMap.set(row.id, row);
        }

        // Sentinel rows count too: they carry the real file's size and path
        // for items not yet re-scanned into observed versions
        const versionsResult = await db.execute(sql`
          SELECT
            v.library_item_id,
            v.server_version_key,
            v.video_resolution,
            v.video_codec,
            v.audio_codec,
            v.audio_channels,
            ROUND(${secondsSql(sql`v.file_size`, sql`v.bitrate`)})::int AS duration_seconds,
            v.edition_title,
            v.file_size::text AS file_size,
            v.file_path
          FROM library_item_versions v
          WHERE v.library_item_id = ANY(${idsArray}::uuid[])
            AND v.removed_at IS NULL
          ORDER BY v.file_size DESC NULLS LAST, v.server_version_key ASC
        `);
        for (const row of versionsResult.rows as unknown as VersionRow[]) {
          const list = versionsByItem.get(row.library_item_id) ?? [];
          list.push({
            serverVersionKey: row.server_version_key,
            resolution: row.video_resolution,
            videoCodec: row.video_codec,
            audioCodec: row.audio_codec,
            audioChannels: row.audio_channels ?? null,
            durationSeconds: row.duration_seconds ?? null,
            editionTitle: row.edition_title || null,
            fileSize: row.file_size ? parseInt(row.file_size, 10) : null,
            filePath: row.file_path,
          });
          versionsByItem.set(row.library_item_id, list);
        }
      }

      /** The one file of an item that has no version rows yet */
      const onlyFile = (details: ItemDetailsRow): DuplicateItemVersion => ({
        serverVersionKey: LEGACY_VERSION_SENTINEL,
        resolution: details.video_resolution,
        videoCodec: null,
        audioCodec: null,
        audioChannels: null,
        durationSeconds: null,
        editionTitle: null,
        fileSize: details.file_size ? parseInt(details.file_size, 10) : null,
        filePath: null,
      });

      const toDuplicateItem = (details: ItemDetailsRow): DuplicateItem => ({
        id: details.id,
        serverId: details.server_id,
        serverName: details.server_name,
        libraryId: details.library_id,
        libraryName: details.library_name,
        title: details.title,
        year: details.year,
        mediaType: details.media_type,
        grandparentTitle: details.grandparent_title,
        parentTitle: details.parent_title,
        seasonNumber: details.parent_index,
        episodeNumber: details.item_index,
        fileSize: details.file_size ? parseInt(details.file_size, 10) : null,
        resolution: details.video_resolution,
        versions: versionsByItem.get(details.id) ?? [onlyFile(details)],
      });

      const buildGroup = (group: SavedGroup, items: DuplicateItem[]): DuplicateGroup => {
        const [matchKey, , totalBytes, savingsBytes, doubt, countedSizes, uhdBytes, uhdPlays] =
          group;
        // One size is one file: a second listing of it is a mirror
        const seenSizes = new Set<number>();
        const flaggedItems = items.map((item) => ({
          ...item,
          versions: item.versions.map((version) => {
            const { fileSize } = version;
            const isMirror = fileSize !== null && seenSizes.has(fileSize);
            if (fileSize !== null) seenSizes.add(fileSize);
            return {
              ...version,
              ...(isMirror && { isMirror }),
              isCounted: fileSize !== null && countedSizes.includes(fileSize),
            };
          }),
        }));

        return {
          matchKey,
          kind,
          doubt,
          items: withEditions(flaggedItems),
          totalStorageBytes: totalBytes,
          countedFiles: countedSizes.length,
          countedBytes: countedSizes.reduce((sum, size) => sum + size, 0),
          potentialSavingsBytes: savingsBytes,
          uhd: uhdBytes === null ? null : { bytes: uhdBytes, plays: uhdPlays },
        };
      };

      const duplicateGroups = pageGroups.map((group) =>
        buildGroup(
          group,
          group[1]
            .map((id) => itemDetailsMap.get(id))
            .filter((details): details is ItemDetailsRow => details !== undefined)
            .map(toDuplicateItem)
        )
      );

      return {
        duplicates: duplicateGroups,
        summary: list.summary,
        pagination: { page, pageSize, total: list.summary.groupsByKind[kind] },
      } satisfies DuplicatesResponse;
    }
  );
};
