/**
 * The Devices page: plays by device type and video format, the devices whose video is transcoded,
 * the devices behind one format with what changed, and hours played by what was transcoded.
 *
 * The hours hold every counted play but trailers. The matrix and its cells hold those with a known
 * video format, the list those whose video was transcoded. A transcode that does not say whether it
 * was the video is in the hours alone.
 */

import { sql, type SQL } from 'drizzle-orm';
import {
  RESOLUTION_LABELS,
  type DeviceChange,
  type DeviceFormatPlays,
  type FormatDevice,
  type PlaybackDevice,
  type PlaybackHoursPoint,
  type ServerProfile,
  type TranscodingDevice,
} from '@tracearr/shared';
import { db } from '../../db/client.js';
import {
  countedSessionSql,
  deviceKeySql,
  historyMediaTypeDefault,
} from '../../db/sessions/rules.js';
import {
  SERIES_BUCKET_INTERVAL,
  localBucketSql,
  rangeBucket,
  type DateRange,
} from '../../routes/stats/utils.js';
import { playbackDecisionSql, subtitleBurnInSql } from '../../utils/playbackDecisionSql.js';
import { personNameSql, personPictureJoinSql } from '../../utils/representativeAccount.js';
import { dimensionTierSql } from '../../utils/resolutionBuckets.js';
import { serverTypesSql } from '../import/keyRuleSql.js';

export interface DeviceStatsParams {
  dateRange: DateRange;
  /** Starts with AND and reads the sessions alias `s` */
  serverFilter: SQL;
  /** A name databaseZone returned */
  timezone: string;
}

/** What every read but the hours needs. */
type PlaysRange = Omit<DeviceStatsParams, 'timezone'>;

const KNOWN_FORMAT = sql`s.source_video_codec IS NOT NULL`;

const SOURCE_TIER = dimensionTierSql(sql`s.source_video_width`, sql`s.source_video_height`);
const OUTPUT_TIER = dimensionTierSql(
  sql`(s.stream_video_details->>'width')::numeric`,
  sql`(s.stream_video_details->>'height')::numeric`
);

/** 1 for the best tier, so a larger place is a smaller picture. */
const tierPlace = (tier: SQL): SQL =>
  sql`array_position(${sql.raw(`ARRAY[${RESOLUTION_LABELS.map((label) => `'${label}'`).join(', ')}]`)}, ${tier})`;

const SOURCE_KBPS = sql`NULLIF((s.source_video_details->>'bitrate')::numeric, 0)`;
const OUTPUT_KBPS = sql`NULLIF((s.stream_video_details->>'bitrate')::numeric, 0)`;

const provedBy = (proof: ServerProfile['lowerBitrateProof']): SQL => sql`s.server_id IN (
  SELECT id FROM servers
  WHERE type = ANY(${sql.raw(serverTypesSql((profile) => profile.lowerBitrateProof === proof))})
)`;

// Null, not false, where the server left out one of the two they compare
const SMALLER_PICTURE = sql`${tierPlace(OUTPUT_TIER)} > ${tierPlace(SOURCE_TIER)}`;
const OTHER_FORMAT = sql`lower(s.stream_video_codec) <> lower(s.source_video_codec)`;
const underSource = (kbps: SQL): SQL => sql`${kbps} < 0.95 * ${SOURCE_KBPS}`;

/**
 * A transcode that does not say whether it was the video. Tautulli, Jellystat and tofa can keep one
 * decision for both streams, which an import stores twice. Such a play proves a video transcode only
 * by another format, a smaller picture or a lower bitrate of the video track. Where Tracearr read
 * both decisions itself they stand.
 */
const LEAVES_VIDEO_OPEN = sql`(
  s.video_decision = 'transcode' AND s.audio_decision = 'transcode'
  AND (
    NOT ${KNOWN_FORMAT}
    OR (
      s.external_session_id IS NOT NULL
      AND (
        ${OTHER_FORMAT}
        OR ${SMALLER_PICTURE}
        OR (${provedBy('videoTrack')} AND ${underSource(OUTPUT_KBPS)})
      ) IS NOT TRUE
    )
  )
)`;

/** What a play transcoded. Only its sound where it is music, whatever was stored. */
const TRANSCODED = sql`CASE ${playbackDecisionSql('s')}
  WHEN 'audio_transcode' THEN 'audio'
  WHEN 'transcode' THEN CASE
    WHEN s.media_type = 'track' THEN 'audio'
    WHEN ${LEAVES_VIDEO_OPEN} THEN 'either'
    ELSE 'video'
  END
  ELSE 'nothing'
END`;

/**
 * The columns of every counted play but trailers, or of those that `which` names, and what each
 * transcoded. The OFFSET keeps Postgres from working that out again wherever a read names it.
 */
function countedPlays(
  { dateRange, serverFilter }: PlaysRange,
  columns: SQL,
  which = sql`true`
): SQL {
  const from = dateRange.start ? sql`AND s.started_at >= ${dateRange.start}` : sql``;
  return sql`
    FROM (
      SELECT ${columns}, ${TRANSCODED} AS transcoded
      FROM sessions s
      WHERE ${which}
        AND ${historyMediaTypeDefault('s')}
        AND ${countedSessionSql('s')}
        ${from}
        AND s.started_at < ${dateRange.end}
        ${serverFilter}
      OFFSET 0
    ) s`;
}

/**
 * For the reads of a page load, which run at once. At the usual price for starting workers Postgres
 * starts them on a normal history too, where they gain a read nothing and slow the other two.
 */
async function readPlays<Row extends Record<string, unknown>>(
  query: SQL,
  settings: SQL[] = []
): Promise<Row[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL parallel_setup_cost = 10000`);
    for (const setting of settings) await tx.execute(setting);
    return (await tx.execute<Row>(query)).rows as Row[];
  });
}

const VIDEO_TRANSCODED = sql`s.transcoded = 'video'`;

/** Over the parts of one play: false when a part leaves open whether the video was transcoded. */
const TELLS_VIDEO = sql`(BOOL_OR(${VIDEO_TRANSCODED}) OR NOT BOOL_OR(s.transcoded = 'either'))`;

const PLAY_ID = sql`COALESCE(s.reference_id, s.id)`;

const PLATFORM = sql`COALESCE(s.platform, 'Unknown')`;

// ============================================================================
// Plays by device type and format
// ============================================================================

/** The matrix. A resumed play counts once in each cell it has a part in. */
export async function queryDeviceFormats(params: PlaysRange): Promise<DeviceFormatPlays[]> {
  return readPlays<DeviceFormatPlays & Record<string, unknown>>(
    sql`
      SELECT
        platform,
        codec,
        COUNT(*)::int AS plays,
        COUNT(*) FILTER (WHERE video)::int AS "videoTranscoded",
        COUNT(*) FILTER (WHERE audio AND NOT video)::int AS "audioOnly"
      FROM (
        SELECT
          ${PLATFORM} AS platform,
          s.source_video_codec AS codec,
          BOOL_OR(${VIDEO_TRANSCODED}) AS video,
          BOOL_OR(s.transcoded = 'audio') AS audio
        ${countedPlays(params, sql`s.platform, s.source_video_codec, s.reference_id, s.id`, KNOWN_FORMAT)}
        GROUP BY 1, 2, ${PLAY_ID}
        HAVING ${TELLS_VIDEO}
      ) p
      GROUP BY 1, 2
      ORDER BY plays DESC, platform, codec
    `,
    // Postgres expects far more rows than the read ends in, and at its usual price for passing
    // rows between processes it would keep a long history on one core
    [sql`SET LOCAL parallel_tuple_cost = 0`]
  );
}

// ============================================================================
// What a transcode changed
// ============================================================================

// In the order they are looked for: a play takes the first that fits any of its transcoded parts
const CHANGES = ['subtitles', 'resolution', 'bitrate', 'sameQuality', 'unknown'] as const;
type Change = (typeof CHANGES)[number];

/**
 * Everything sent, sound included. A live play keeps it on the session. An imported play is not
 * read there: its importer puts the total beside the video details, and without one the session
 * holds some other bitrate.
 */
const TOTAL_KBPS = sql`COALESCE(
  ${OUTPUT_KBPS},
  CASE WHEN s.external_session_id IS NULL THEN NULLIF(s.bitrate, 0) END
)`;

/** The usual ceiling of lossy surround sound */
const LOSSY_SURROUND_MAX_KBPS = 640;

/**
 * The most the sound alone could be: as much as the source's when it is copied. Jellyfin leaves
 * the video out of its total when the player asked for no video limit.
 */
const SOUND_MAX_KBPS = sql`GREATEST(
  ${sql.raw(String(LOSSY_SURROUND_MAX_KBPS))},
  (s.source_audio_details->>'bitrate')::numeric
)`;

/** The bitrate that proves a lower one when it is under the source video's. */
const PROOF_KBPS = sql`CASE
  WHEN ${provedBy('videoTrack')} THEN ${OUTPUT_KBPS}
  WHEN ${provedBy('totalSent')} AND ${TOTAL_KBPS} > ${SOUND_MAX_KBPS} THEN ${TOTAL_KBPS}
END`;

const change = (name: Change): SQL => sql.raw(String(CHANGES.indexOf(name)));

/** The change's place in CHANGES, then for a resolution the places of both tiers. */
const CHANGE_CODE = sql`CASE
  WHEN ${subtitleBurnInSql('s')} THEN ARRAY[${change('subtitles')}]
  WHEN ${SMALLER_PICTURE}
    THEN ARRAY[${change('resolution')}, ${tierPlace(SOURCE_TIER)}, ${tierPlace(OUTPUT_TIER)}]
  WHEN ${underSource(PROOF_KBPS)} THEN ARRAY[${change('bitrate')}]
  WHEN ${provedBy('videoTrack')} AND ${OTHER_FORMAT} AND ${OUTPUT_KBPS} >= 0.95 * ${SOURCE_KBPS}
    THEN ARRAY[${change('sameQuality')}]
  ELSE ARRAY[${change('unknown')}]
END`;

function readChange(code: number[], plays: number): DeviceChange | null {
  const [place = -1, from = 0, to = 0] = code;
  const kind = CHANGES[place];
  if (!kind) return null;
  if (kind !== 'resolution') return { kind, plays };
  const [fromTier, toTier] = [RESOLUTION_LABELS[from - 1], RESOLUTION_LABELS[to - 1]];
  return fromTier && toTier ? { kind, from: fromTier, to: toTier, plays } : null;
}

// ============================================================================
// Devices
// ============================================================================

const PLAYER_NAME = sql`NULLIF(s.player_name, '')`;
const PRODUCT = sql`NULLIF(s.product, '')`;

/** What DEVICE_COLUMNS reads. */
const DEVICE_SOURCE = sql`
  s.server_user_id, s.device_id, s.player_name, s.product, s.started_at`;

const DEVICE_COLUMNS = sql`
  s.server_user_id,
  ${deviceKeySql('s')} AS device_key,
  MAX(NULLIF(s.device_id, '')) AS device_id,
  last(${PLAYER_NAME}, s.started_at) FILTER (WHERE ${PLAYER_NAME} IS NOT NULL) AS known_name,
  MAX(s.started_at) FILTER (WHERE ${PLAYER_NAME} IS NOT NULL) AS known_name_at,
  last(${PRODUCT}, s.started_at) FILTER (WHERE ${PRODUCT} IS NOT NULL) AS known_product,
  MAX(s.started_at) FILTER (WHERE ${PRODUCT} IS NOT NULL) AS known_product_at`;

type Instant = Date | string | null;

interface DeviceRow extends Record<string, unknown> {
  server_user_id: string;
  device_key: string;
  device_id: string | null;
  last_transcoded_at: Instant;
  /** The name and app of the last transcoded play, where the read holds other plays too */
  device_name?: string | null;
  product?: string | null;
  /** The latest name and app any play that was read has */
  known_name: string | null;
  known_name_at: Instant;
  known_product: string | null;
  known_product_at: Instant;
}

interface AccountRow extends Record<string, unknown> {
  server_user_id: string;
  user_id: string;
  name: string;
  thumb_url: string | null;
  picture_server_id: string | null;
}

/** The accounts the rows name, with their person. */
async function queryAccounts(rows: DeviceRow[]): Promise<Map<string, AccountRow>> {
  const ids = [...new Set(rows.map((row) => row.server_user_id))];
  const result = await db.execute<AccountRow>(sql`
    SELECT
      su.id AS server_user_id,
      u.id AS user_id,
      ${personNameSql()} AS name,
      u.thumbnail AS thumb_url,
      pic.server_id AS picture_server_id
    FROM server_users su
    JOIN users u ON u.id = su.user_id
    ${personPictureJoinSql()}
    WHERE su.id = ANY(${sql.param(ids)}::uuid[])
  `);
  return new Map(result.rows.map((row) => [row.server_user_id, row]));
}

/** The row whose `at` is latest, or undefined when none has one. */
function latestBy<Row>(rows: Row[], at: (row: Row) => Instant): Row | undefined {
  const time = (row: Row) => new Date(at(row) ?? 0).getTime();
  return rows
    .filter((row) => at(row) !== null)
    .reduce<Row | undefined>(
      (latest, row) => (latest && time(latest) >= time(row) ? latest : row),
      undefined
    );
}

/**
 * Rows by person and device, a person's linked accounts together, described by the device's last
 * transcoded play. A device with none is left out.
 */
async function byPersonDevice<Row extends DeviceRow>(
  rows: Row[]
): Promise<{ device: PlaybackDevice; rows: Row[] }[]> {
  const accounts = await queryAccounts(rows);
  const groups = Map.groupBy(rows, (row) =>
    JSON.stringify([accounts.get(row.server_user_id)?.user_id, row.device_key])
  );
  return [...groups.values()].flatMap((group) => {
    const last = latestBy(group, (row) => row.last_transcoded_at);
    const account = last && accounts.get(last.server_user_id);
    if (!last?.last_transcoded_at || !account) return [];
    const device = {
      person: {
        userId: account.user_id,
        serverUserId: last.server_user_id,
        serverUserIds: [...new Set(group.map((row) => row.server_user_id))],
        name: account.name,
        thumbUrl: account.thumb_url,
        serverId: account.picture_server_id,
      },
      deviceKey: last.device_key,
      deviceId: last.device_id,
      deviceName:
        last.device_name ?? latestBy(group, (row) => row.known_name_at)?.known_name ?? null,
      product:
        last.product ?? latestBy(group, (row) => row.known_product_at)?.known_product ?? null,
      lastTranscodedAt: new Date(last.last_transcoded_at).toISOString(),
    };
    return [{ device, rows: group }];
  });
}

/** Devices by the time their video was transcoded. Only transcoded plays are read. */
export async function queryTranscodingDevices(params: PlaysRange): Promise<TranscodingDevice[]> {
  const transcodes = await readPlays<DeviceRow & { transcoded_ms: string | number }>(sql`
      SELECT
        ${DEVICE_COLUMNS},
        MAX(s.started_at) AS last_transcoded_at,
        SUM(s.duration_ms)::bigint AS transcoded_ms
      ${countedPlays(params, sql`${DEVICE_SOURCE}, s.duration_ms`, sql`s.is_transcode`)}
      WHERE ${VIDEO_TRANSCODED}
      GROUP BY 1, 2
      HAVING SUM(s.duration_ms) > 0
    `);
  return (await byPersonDevice(transcodes))
    .map(({ device, rows }) => ({
      ...device,
      transcodedMs: rows.reduce((sum, row) => sum + Number(row.transcoded_ms), 0),
    }))
    .toSorted((a, b) => b.transcodedMs - a.transcodedMs);
}

interface CellRow extends DeviceRow {
  /** Null for the plays whose video was not transcoded */
  change: number[] | null;
  plays: number;
}

function changesOf(rows: CellRow[]): DeviceChange[] {
  const byCode = Map.groupBy(
    rows.filter((row) => row.change !== null),
    (row) => row.change?.join()
  );
  return [...byCode.values()]
    .map((same) =>
      readChange(
        same[0]?.change ?? [],
        same.reduce((sum, row) => sum + row.plays, 0)
      )
    )
    .filter((entry) => entry !== null)
    .toSorted((a, b) => b.plays - a.plays);
}

/**
 * The devices behind one cell of the matrix. A play resumed on another device counts for each of
 * them, since each played it.
 */
export async function queryFormatDevices(
  params: PlaysRange & { platform: string; codecs: string[] }
): Promise<FormatDevice[]> {
  const { rows: cell } = await db.execute<CellRow>(sql`
      SELECT
        server_user_id,
        device_key,
        change,
        MAX(device_id) AS device_id,
        last(device_name, last_transcoded_at) AS device_name,
        last(product, last_transcoded_at) AS product,
        MAX(last_transcoded_at) AS last_transcoded_at,
        last(known_name, known_name_at) AS known_name,
        MAX(known_name_at) AS known_name_at,
        last(known_product, known_product_at) AS known_product,
        MAX(known_product_at) AS known_product_at,
        COUNT(*)::int AS plays
      FROM (
        SELECT
          ${DEVICE_COLUMNS},
          last(${PLAYER_NAME}, s.started_at) FILTER (WHERE ${VIDEO_TRANSCODED}) AS device_name,
          last(${PRODUCT}, s.started_at) FILTER (WHERE ${VIDEO_TRANSCODED}) AS product,
          MAX(s.started_at) FILTER (WHERE ${VIDEO_TRANSCODED}) AS last_transcoded_at,
          MIN(s.change_code) FILTER (WHERE ${VIDEO_TRANSCODED}) AS change
        ${countedPlays(
          params,
          sql`${DEVICE_SOURCE}, s.reference_id, s.id, ${CHANGE_CODE} AS change_code`,
          sql`${PLATFORM} = ${params.platform} AND s.source_video_codec = ANY(${sql.param(params.codecs)}::text[])`
        )}
        GROUP BY 1, 2, ${PLAY_ID}
        HAVING ${TELLS_VIDEO}
      ) p
      GROUP BY 1, 2, 3
    `);
  return (await byPersonDevice(cell))
    .map(({ device, rows }) => {
      const changes = changesOf(rows);
      return {
        ...device,
        plays: rows.reduce((sum, row) => sum + row.plays, 0),
        videoTranscoded: changes.reduce((sum, entry) => sum + entry.plays, 0),
        changes,
      };
    })
    .toSorted((a, b) => b.videoTranscoded - a.videoTranscoded || b.plays - a.plays);
}

// ============================================================================
// Hours
// ============================================================================

interface HoursRow extends Record<string, unknown> {
  date: string;
  video_ms: string | number;
  audio_only_ms: string | number;
  either_ms: string | number;
  other_ms: string | number;
}

/**
 * Watch time per bucket of the range, empty buckets as zeros, or nothing at all when the range
 * has no plays. A play's time counts where each of its parts started.
 */
export async function queryPlaybackHours(params: DeviceStatsParams): Promise<PlaybackHoursPoint[]> {
  const { dateRange, timezone } = params;
  const bucketInterval = SERIES_BUCKET_INTERVAL[rangeBucket(dateRange)];
  const interval = sql`${bucketInterval}::interval`;
  const bucketOf = (instant: SQL) => localBucketSql(instant, bucketInterval, timezone);
  const firstBucket = dateRange.start
    ? bucketOf(sql`${dateRange.start}::timestamptz`)
    : sql`(SELECT MIN(bucket) FROM played)`;
  const lastBucket = bucketOf(sql`(${dateRange.end}::timestamptz - interval '1 microsecond')`);

  // An hour the clocks skip would share its instant with the next, so it is left out
  const hours = await readPlays<HoursRow>(sql`
    WITH played AS (
      SELECT
        ${bucketOf(sql`s.started_at`)} AS bucket,
        SUM(s.duration_ms) FILTER (WHERE ${VIDEO_TRANSCODED}) AS video_ms,
        SUM(s.duration_ms) FILTER (WHERE s.transcoded = 'audio') AS audio_only_ms,
        SUM(s.duration_ms) FILTER (WHERE s.transcoded = 'either') AS either_ms,
        SUM(s.duration_ms) FILTER (WHERE s.transcoded = 'nothing') AS other_ms
      ${countedPlays(params, sql`s.started_at, s.duration_ms`)}
      GROUP BY 1
    )
    SELECT
      bucket::text AS date,
      COALESCE(video_ms, 0)::bigint AS video_ms,
      COALESCE(audio_only_ms, 0)::bigint AS audio_only_ms,
      COALESCE(either_ms, 0)::bigint AS either_ms,
      COALESCE(other_ms, 0)::bigint AS other_ms
    FROM generate_series(${firstBucket}, ${lastBucket}, ${interval}) AS bucket
    LEFT JOIN played USING (bucket)
    WHERE EXISTS (SELECT 1 FROM played)
      AND bucket AT TIME ZONE ${timezone} < (bucket + ${interval}) AT TIME ZONE ${timezone}
    ORDER BY bucket
  `);

  return hours.map((row) => ({
    date: row.date,
    videoMs: Number(row.video_ms),
    audioOnlyMs: Number(row.audio_only_ms),
    eitherMs: Number(row.either_ms),
    otherMs: Number(row.other_ms),
  }));
}
