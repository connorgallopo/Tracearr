import type { ActiveSession, NonMainProfile, ViolationWithDetails } from '@tracearr/shared';
import { createMockActiveSession } from '../../../test/fixtures.js';
import type { MediaEventPayload, NotificationEvent } from '../events.js';

export const violation: ViolationWithDetails = {
  id: 'violation-123',
  ruleId: 'rule-456',
  serverUserId: 'user-789',
  sessionId: 'session-123',
  severity: 'high',
  data: { reason: 'test violation' },
  acknowledgedAt: null,
  createdAt: new Date('2026-01-02T03:04:05.000Z'),
  user: {
    id: 'user-789',
    username: 'testuser',
    serverId: 'server-id',
    thumbUrl: null,
    identityName: 'Test User',
  },
  rule: { id: 'rule-456', name: 'Test Rule', type: 'concurrent_streams' },
};

/** Two readings that need the owner's units and rounding, as a policy run queues them. */
export const measuredViolation: ViolationWithDetails = {
  ...violation,
  rule: { ...violation.rule, type: null },
  data: {
    evidence: [
      {
        groupIndex: 0,
        matched: true,
        conditions: [
          {
            field: 'travel_speed_kmh',
            operator: 'gt',
            threshold: 500,
            actual: 912.35,
            matched: true,
          },
          {
            field: 'current_pause_minutes',
            operator: 'gt',
            threshold: 20,
            actual: 23.456789,
            matched: true,
          },
        ],
      },
    ],
  },
};
export const MEASURED =
  'Traveled at 567 mph (limit 311 mph), Paused for 23 minutes (limit 20 minutes)';

/** Plays by what names them: the title, the second line, and the Discord field that holds it. */
export const namedPlays: {
  play: Partial<ActiveSession>;
  title: string;
  subtitle: string | null;
  field?: string;
}[] = [
  {
    play: {
      mediaType: 'track',
      mediaTitle: 'Hurt',
      artistName: 'Johnny Cash',
      albumName: 'American IV',
      year: 2002,
    },
    title: 'Hurt',
    subtitle: 'Johnny Cash · American IV',
    field: 'Artist',
  },
  {
    play: { mediaType: 'live', mediaTitle: 'News at 3', channelTitle: 'NBC 5', year: null },
    title: 'News at 3',
    subtitle: 'NBC 5',
    field: 'Channel',
  },
  {
    play: { mediaType: 'live', mediaTitle: 'CNN', channelTitle: 'CNN', year: null },
    title: 'CNN',
    subtitle: null,
  },
  {
    play: {
      mediaType: 'episode',
      mediaTitle: 'Our First Show',
      grandparentTitle: 'Top Gear',
      seasonNumber: 0,
      episodeNumber: 3,
    },
    title: 'Top Gear',
    subtitle: 'S00 E03 · Our First Show',
    field: 'Episode',
  },
  {
    play: {
      mediaType: 'episode',
      mediaTitle: 'Our First Show',
      grandparentTitle: 'Top Gear',
      seasonNumber: null,
      episodeNumber: null,
    },
    title: 'Top Gear',
    subtitle: 'Our First Show',
    field: 'Episode',
  },
];

export const session = createMockActiveSession({ durationMs: 3_725_000 });

export const KIDS: NonMainProfile = { name: 'Kids', thumbUrl: null, removed: false };

export const kidsSession = createMockActiveSession({
  mediaTitle: 'Bluey',
  durationMs: 3_725_000,
  user: { id: 'su-1', username: 'connor', thumbUrl: null, identityName: null },
  server: { id: 'server-1', name: 'Living Room', type: 'tofa' },
  nonMainProfile: KIDS,
});

const media: MediaEventPayload = {
  serverId: 'server-1',
  serverName: 'Basement',
  serverType: 'plex',
  libraryItemId: 'item-1',
  ratingKey: 'rk-1',
  mediaId: null,
  parentTitle: null,
  grandparentRatingKey: null,
  parentRatingKey: null,
  parentIndex: null,
  itemIndex: null,
  imdbId: null,
  tmdbId: null,
  tvdbId: null,
  thumbPath: null,
  title: 'Cars',
  grandparentTitle: null,
  mediaType: 'movie',
  year: 2006,
  libraryName: 'Movies',
  to: {
    resolution: '4k',
    dynamicRange: 'hdr10',
    videoCodec: 'HEVC',
    audioCodec: 'TRUEHD',
    audioChannels: 8,
    fileSize: 42_000_000_000,
  },
};

export const mediaUpgraded: NotificationEvent = {
  type: 'media_upgraded',
  payload: {
    ...media,
    from: {
      resolution: '1080p',
      dynamicRange: 'sdr',
      videoCodec: 'H264',
      audioCodec: 'AC3',
      audioChannels: 6,
      fileSize: 8_000_000_000,
    },
    changed: ['resolution'],
  },
};

export const mediaAdded: NotificationEvent = { type: 'media_added', payload: media };

/** Six specials that arrived together, sent as one episode event led by the lowest number. */
export const mergedEpisodes: MediaEventPayload = {
  ...media,
  libraryItemId: 'episode-5',
  ratingKey: 'episode-5-rk',
  mediaId: 'episode-5-media',
  title: 'Season 0',
  grandparentTitle: 'Lycoris Recoil',
  parentTitle: 'Specials',
  grandparentRatingKey: 'show-rk',
  parentRatingKey: 'season-0-rk',
  parentIndex: 0,
  itemIndex: 5,
  mediaType: 'episode',
  year: 2022,
  imdbId: 'tt-episode-5',
  libraryName: 'Anime',
  addedEpisodeCount: 6,
  addedEpisodeNumbers: [5, 6, 7, 8, 9, 10],
  seasonMediaId: 'season-media',
};

export const mergedEpisodesAdded: NotificationEvent = {
  type: 'media_added',
  payload: mergedEpisodes,
};

/** Back after eleven minutes, as an automation hands it over. */
export const serverUpAfterOutage: NotificationEvent = {
  type: 'server_up',
  payload: {
    serverName: 'Plex Server',
    serverId: 's1',
    downSince: '2026-12-30T08:18:00.000Z',
    downDurationMs: 11 * 60_000,
  },
};

/** Back after a refused token: the server was never down, so there is no length. */
export const serverUpAfterRefusedToken: NotificationEvent = {
  type: 'server_up',
  payload: { serverName: 'Plex Server', serverId: 's1', downSince: null, downDurationMs: null },
};

export const severityEvents: NotificationEvent[] = [
  { type: 'violation', payload: violation },
  { type: 'session_started', payload: session },
  { type: 'server_down', payload: { serverName: 'Plex Server', serverId: 's1' } },
  { type: 'server_up', payload: { serverName: 'Plex Server', serverId: 's1' } },
];
