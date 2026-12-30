import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as HttpModule from '../../../../utils/http.js';
import { PlexClient } from '../client.js';
import plex from '../../../../test/mediaServerResponses/plex.json' with { type: 'json' };

vi.mock('../../../../utils/http.js', async (importOriginal) => ({
  ...(await importOriginal<typeof HttpModule>()),
  fetchJson: vi.fn(),
  plexHeaders: vi.fn().mockReturnValue({ 'X-Plex-Token': 'test-token' }),
}));

import { fetchJson } from '../../../../utils/http.js';

const mockFetchJson = vi.mocked(fetchJson);

function plexSession(opts: { sessionKey: string; ratingKey: string; transcoding: boolean }) {
  return {
    sessionKey: opts.sessionKey,
    ratingKey: opts.ratingKey,
    type: 'movie',
    title: `Movie ${opts.ratingKey}`,
    User: { id: '1', title: 'User1' },
    Player: { title: 'TV', machineIdentifier: `dev-${opts.sessionKey}`, state: 'playing' },
    ...(opts.transcoding && {
      TranscodeSession: { videoDecision: 'transcode', audioDecision: 'copy' },
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PlexClient.getSessions with a session key', () => {
  it('fetches metadata only for the requested session', async () => {
    mockFetchJson.mockResolvedValueOnce({
      MediaContainer: {
        Metadata: [
          plexSession({ sessionKey: '7', ratingKey: '70', transcoding: true }),
          plexSession({ sessionKey: '8', ratingKey: '80', transcoding: false }),
        ],
      },
    });
    const client = new PlexClient({ url: 'http://plex.local:32400', token: 'test-token' });

    const sessions = await client.getSessions('8');

    expect(mockFetchJson).toHaveBeenCalledTimes(1);
    expect(sessions.map((s) => s.sessionKey)).toEqual(['8']);
  });
});

describe('PlexClient.getSessions with sessions that convert', () => {
  const [, recorded] = plex.sessions.MediaContainer.Metadata;
  const [original] = plex.sessionMetadata.MediaContainer.Metadata;
  if (!recorded || !original) throw new Error('no recorded transcode');
  const AAC_STEREO = {
    id: 30001,
    streamType: 2,
    codec: 'aac',
    channels: 2,
    language: 'Spanish',
    audioChannelLayout: 'stereo',
    bitrate: 128,
  };
  /** The recorded file with a second audio track, which the library does not mark as selected */
  const twoTracks = {
    MediaContainer: {
      Metadata: [
        {
          ...original,
          Media: original.Media.map((media) => ({
            ...media,
            Part: media.Part.map((part) => ({ ...part, Stream: [...part.Stream, AAC_STEREO] })),
          })),
        },
      ],
    },
  };
  /** The recorded transcode, playing the audio track with this id */
  const playing = (sessionKey: string, audioId: string) => ({
    ...recorded,
    sessionKey,
    Media: recorded.Media.map((media) => ({
      ...media,
      Part: media.Part.map((part) => ({
        ...part,
        Stream: part.Stream.map((stream) =>
          stream.streamType === 2 ? { ...stream, id: audioId } : stream
        ),
      })),
    })),
  });
  const answer = (sessions: unknown[]) =>
    mockFetchJson.mockImplementation(async (url) =>
      url.endsWith('/status/sessions') ? { MediaContainer: { Metadata: sessions } } : twoTracks
    );
  const client = new PlexClient({ url: 'http://plex.local:32400', token: 'test-token' });

  it('describes the audio track each session plays, from one read of the file', async () => {
    answer([playing('1', '20022'), playing('2', '30001'), playing('3', '99999')]);

    const sessions = await client.getSessions();

    const selected = [6, 'English', '5.1(side)', 518];
    expect(
      sessions.map(({ quality }) => [
        quality.sourceAudioChannels,
        quality.sourceAudioDetails?.language,
        quality.sourceAudioDetails?.channelLayout,
        quality.sourceAudioDetails?.bitrate,
      ])
    ).toEqual([selected, [2, 'Spanish', 'stereo', 128], selected]);
    expect(mockFetchJson).toHaveBeenCalledTimes(2);
  });

  it('reads the original of a remux once and of a direct play never', async () => {
    const decided = (decision: string) => ({
      ...recorded,
      TranscodeSession: { videoDecision: decision, audioDecision: decision },
    });

    answer([decided('copy')]);
    await client.getSessions();
    expect(mockFetchJson).toHaveBeenCalledTimes(2);

    mockFetchJson.mockClear();
    answer([decided('directplay')]);
    await client.getSessions();
    expect(mockFetchJson).toHaveBeenCalledTimes(1);
  });
});

describe('PlexClient.getSessions with a live session that names no channel', () => {
  const liveSession = {
    sessionKey: '7',
    ratingKey: '10123913',
    guid: 'plex://episode/5d9c0874ffd9ef001e99607a',
    type: 'episode',
    live: '1',
    title: 'Episode 14',
    grandparentTitle: 'Friends',
    User: { id: '1', title: 'User1' },
    Player: { title: 'TV', machineIdentifier: 'dev-7', state: 'playing' },
    Media: [{ channelCallSign: 'KXAS', channelIdentifier: '2319' }],
  };

  it('takes the channel from the first guide that lists the program', async () => {
    mockFetchJson
      .mockResolvedValueOnce({ MediaContainer: { Metadata: [liveSession] } })
      .mockResolvedValueOnce({
        MediaContainer: { Dvr: [{ epgIdentifier: 'guide:1' }, { epgIdentifier: 'guide:2' }] },
      })
      .mockResolvedValueOnce({ MediaContainer: { size: 0 } })
      .mockResolvedValueOnce({
        MediaContainer: {
          Metadata: [
            {
              thumb: 'http://plex.tmsimg.com/assets/p183931_b_v8_ac.jpg',
              Media: [{ channelTitle: 'NBC 5', channelCallSign: 'KXAS' }],
            },
          ],
        },
      });
    const client = new PlexClient({ url: 'http://plex.local:32400', token: 'test-token' });

    const [session] = await client.getSessions();

    expect(mockFetchJson.mock.calls.map(([url]) => url)).toEqual([
      'http://plex.local:32400/status/sessions',
      'http://plex.local:32400/livetv/dvrs',
      'http://plex.local:32400/guide:1/metadata/plex%3A%2F%2Fepisode%2F5d9c0874ffd9ef001e99607a',
      'http://plex.local:32400/guide:2/metadata/plex%3A%2F%2Fepisode%2F5d9c0874ffd9ef001e99607a',
    ]);
    expect(session?.live).toMatchObject({ channelTitle: 'NBC 5', channelIdentifier: '2319' });
    expect(session?.media.thumbPath).toBe('http://plex.tmsimg.com/assets/p183931_b_v8_ac.jpg');
  });

  it('reads the guide once for a program that stays on', async () => {
    mockFetchJson.mockImplementation(async (url) => {
      if (url.endsWith('/status/sessions')) return { MediaContainer: { Metadata: [liveSession] } };
      if (url.endsWith('/livetv/dvrs')) {
        return { MediaContainer: { Dvr: [{ epgIdentifier: 'guide:1' }] } };
      }
      return { MediaContainer: { Metadata: [{ Media: [{ channelTitle: 'NBC 5' }] }] } };
    });
    const poll = () =>
      new PlexClient({ url: 'http://plex-steady.local:32400', token: 'test-token' }).getSessions();

    await poll();
    await poll();

    expect(mockFetchJson.mock.calls.map(([url]) => url)).toEqual([
      'http://plex-steady.local:32400/status/sessions',
      'http://plex-steady.local:32400/livetv/dvrs',
      'http://plex-steady.local:32400/guide:1/metadata/plex%3A%2F%2Fepisode%2F5d9c0874ffd9ef001e99607a',
      'http://plex-steady.local:32400/status/sessions',
    ]);
  });

  it('asks the guide again on the next read when it did not answer', async () => {
    const guideRead = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue({
        MediaContainer: { Metadata: [{ Media: [{ channelTitle: 'NBC 5' }] }] },
      });
    mockFetchJson.mockImplementation(async (url) => {
      if (url.endsWith('/status/sessions')) return { MediaContainer: { Metadata: [liveSession] } };
      if (url.endsWith('/livetv/dvrs')) {
        return { MediaContainer: { Dvr: [{ epgIdentifier: 'guide:1' }] } };
      }
      return guideRead();
    });
    const poll = () =>
      new PlexClient({ url: 'http://plex-flaky.local:32400', token: 'test-token' }).getSessions();

    const [first] = await poll();
    const [second] = await poll();

    expect(first?.live?.channelTitle).toBe('KXAS');
    expect(second?.live?.channelTitle).toBe('NBC 5');
  });

  it('leaves the session as it is when the server has no guide', async () => {
    mockFetchJson
      .mockResolvedValueOnce({ MediaContainer: { Metadata: [liveSession] } })
      .mockRejectedValueOnce(new Error('404'));
    const client = new PlexClient({ url: 'http://plex-no-guide.local:32400', token: 'test-token' });

    const [session] = await client.getSessions();

    expect(session?.media.type).toBe('live');
    expect(session?.live?.channelTitle).toBe('KXAS');
  });
});
