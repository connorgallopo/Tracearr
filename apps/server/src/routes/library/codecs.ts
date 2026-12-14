/**
 * Library Codecs Route
 *
 * GET /codecs - Codec distribution for library items
 *
 * Returns video and audio codec breakdowns grouped by media type:
 * - Movies/Episodes: Both video and audio codecs
 * - Music (tracks): Audio codecs only
 */

import type { FastifyPluginAsync } from 'fastify';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  REDIS_KEYS,
  CACHE_TTL,
  uuidSchema,
  type CodecBreakdown,
  type CodecEntry,
  type LibraryCodecsResponse,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import {
  validateServerAccess,
  resolveServerIds,
  buildMultiServerFragment,
} from '../../utils/serverFiltering.js';
import {
  normalizeVideoCodec,
  normalizeAudioCodec,
  normalizeAudioChannels,
} from '../../utils/codecNormalizer.js';
import { buildLibraryCacheKey } from './utils.js';
import { serverCacheSegment } from '../../lib/scope.js';

/** Query schema for codecs endpoint */
const codecsQuerySchema = z.object({
  serverId: uuidSchema.optional(),
});

type CodecsQueryInput = z.infer<typeof codecsQuerySchema>;

interface CodecRow {
  codec: string | null;
  count: number;
  media_type?: string;
}

/**
 * Aggregate and normalize codec counts, returning top entries plus "Other".
 * A title with versions in two codecs counts under both, so `total` is the
 * section's distinct title count and percentages may sum past 100.
 */
function aggregateCodecs(
  rows: CodecRow[],
  normalizer: (codec: string | null) => string,
  total: number,
  topN: number = 7
): CodecBreakdown {
  // Group by normalized codec name; rows carrying media_type also split movies from episodes
  const codecMap = new Map<string, { count: number; movies: number; episodes: number }>();
  const byType = rows.some((row) => row.media_type !== undefined);

  for (const row of rows) {
    const normalized = normalizer(row.codec);
    const entry = codecMap.get(normalized) ?? { count: 0, movies: 0, episodes: 0 };
    entry.count += row.count;
    if (row.media_type === 'movie') entry.movies += row.count;
    if (row.media_type === 'episode') entry.episodes += row.count;
    codecMap.set(normalized, entry);
  }

  // Sort by count descending
  const sorted = Array.from(codecMap.entries())
    .map(([codec, entry]) => ({ codec, ...entry }))
    .sort((a, b) => b.count - a.count);

  // Take top N, aggregate rest as "Other"
  const topCodecs: Array<(typeof sorted)[number] & { includes?: string[] }> = sorted.slice(0, topN);
  const rest = sorted.slice(topN);
  if (rest.length > 0) {
    topCodecs.push({
      codec: 'Other',
      count: rest.reduce((sum, item) => sum + item.count, 0),
      movies: rest.reduce((sum, item) => sum + item.movies, 0),
      episodes: rest.reduce((sum, item) => sum + item.episodes, 0),
      includes: rest.map((item) => item.codec),
    });
  }

  const codecs: CodecEntry[] = topCodecs.map((item) => ({
    codec: item.codec,
    count: item.count,
    percentage: total > 0 ? Math.round((item.count / total) * 1000) / 10 : 0,
    ...(byType && { movies: item.movies, episodes: item.episodes }),
    ...(item.includes && { includes: item.includes }),
  }));

  return { codecs, total };
}

export const libraryCodecsRoute: FastifyPluginAsync = async (app) => {
  /**
   * GET /codecs - Codec distribution
   *
   * Returns video and audio codec breakdowns for movies/episodes and music.
   */
  app.get<{ Querystring: CodecsQueryInput }>(
    '/codecs',
    { preHandler: [app.requirePermission('insights', 'read')] },
    async (request, reply) => {
      const query = codecsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.badRequest('Invalid query parameters');
      }

      const { serverId } = query.data;
      const authUser = request.user;

      // Validate server access
      if (serverId) {
        const error = validateServerAccess(authUser, serverId);
        if (error) {
          return reply.forbidden(error);
        }
      }

      const resolvedIds = resolveServerIds(authUser, serverId, undefined, { strict: false });

      // Build cache key
      const cacheKey = buildLibraryCacheKey(
        REDIS_KEYS.LIBRARY_CODECS ?? 'library:codecs',
        serverCacheSegment(resolvedIds)
      );

      // Try cache first
      const cached = await app.redis.get(cacheKey);
      if (cached) {
        try {
          return JSON.parse(cached) as LibraryCodecsResponse;
        } catch {
          // Fall through to compute
        }
      }

      const serverFilter = buildMultiServerFragment(resolvedIds);

      const section = async (
        column: SQL,
        mediaTypeFilter: SQL,
        splitByType: boolean
      ): Promise<{ rows: CodecRow[]; total: number }> => {
        const from = sql`
          FROM library_items
          JOIN library_item_versions v
            ON v.library_item_id = library_items.id AND v.removed_at IS NULL
          WHERE ${mediaTypeFilter}
            AND ${column} IS NOT NULL
            AND library_items.removed_at IS NULL
            ${serverFilter}
        `;
        const typeColumn = splitByType ? sql`, media_type` : sql``;
        const [grouped, distinct] = await Promise.all([
          db.execute(sql`
            SELECT ${column} AS codec${typeColumn}, COUNT(DISTINCT library_items.id)::int AS count
            ${from}
            GROUP BY ${column}${typeColumn}
          `),
          db.execute(sql`SELECT COUNT(DISTINCT library_items.id)::int AS total ${from}`),
        ]);
        const totalRow = distinct.rows[0] as { total: number } | undefined;
        return { rows: grouped.rows as unknown as CodecRow[], total: totalRow?.total ?? 0 };
      };

      const moviesAndEpisodes = sql`media_type IN ('movie', 'episode')`;
      const [videoCodecs, audioCodecs, channels, musicCodecs] = await Promise.all([
        section(sql`v.video_codec`, moviesAndEpisodes, true),
        section(sql`v.audio_codec`, moviesAndEpisodes, true),
        section(sql`v.audio_channels::text`, moviesAndEpisodes, true),
        section(sql`v.audio_codec`, sql`media_type = 'track'`, false),
      ]);

      const response: LibraryCodecsResponse = {
        video: aggregateCodecs(videoCodecs.rows, normalizeVideoCodec, videoCodecs.total),
        audio: aggregateCodecs(audioCodecs.rows, normalizeAudioCodec, audioCodecs.total),
        channels: aggregateCodecs(
          channels.rows,
          (ch) => normalizeAudioChannels(ch ? parseInt(ch, 10) : null),
          channels.total
        ),
        music: aggregateCodecs(musicCodecs.rows, normalizeAudioCodec, musicCodecs.total),
      };

      // Cache for 5 minutes
      await app.redis.setex(cacheKey, CACHE_TTL.LIBRARY_CODECS ?? 300, JSON.stringify(response));

      return response;
    }
  );
};
