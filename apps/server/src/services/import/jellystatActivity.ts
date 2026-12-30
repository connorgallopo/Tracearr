/** What a Jellystat activity row says about its play, the same for an import and a look at the file */

import type { JellystatPlaybackActivity } from '@tracearr/shared';
import { nonNegativeSeconds } from './runtimeBound.js';
import type { TimeBounds } from './deduplication.js';

// Plugin-origin rows (imported === true) carry ActivityDateInserted in the
// plugin's database timezone, so the true UTC start is only known to within
// this margin around it. A play is stored at that value as it is.
const PLUGIN_ORIGIN_UNCERTAINTY_MS = 27 * 60 * 60 * 1000;

/** Jellystat copied the row from the Playback Reporting plugin, whose rowid is its Id */
export function isPluginOrigin(activity: JellystatPlaybackActivity): boolean {
  return activity.imported === true;
}

/**
 * When a play ran. ActivityDateInserted is the end of a play Jellystat recorded itself and the
 * start of one it copied from the Playback Reporting plugin.
 */
export function activitySpan(activity: JellystatPlaybackActivity): {
  startedAt: Date;
  stoppedAt: Date;
  durationMs: number;
} {
  const durationMs = nonNegativeSeconds(activity.PlaybackDuration) * 1000;
  const recordedAt = new Date(activity.ActivityDateInserted);
  return isPluginOrigin(activity)
    ? {
        startedAt: recordedAt,
        stoppedAt: new Date(recordedAt.getTime() + durationMs),
        durationMs,
      }
    : {
        startedAt: new Date(recordedAt.getTime() - durationMs),
        stoppedAt: recordedAt,
        durationMs,
      };
}

/**
 * Where the same play can start under another id or in another source. The plugin's times can be
 * off by its time zone, and earlier imports stored a plugin row its duration before its start.
 */
export function pluginPlayBounds({
  startedAt,
  durationMs,
}: {
  startedAt: Date;
  durationMs: number;
}): TimeBounds {
  const start = startedAt.getTime();
  return {
    minTime: new Date(start - Math.max(durationMs, PLUGIN_ORIGIN_UNCERTAINTY_MS)),
    maxTime: new Date(start + PLUGIN_ORIGIN_UNCERTAINTY_MS),
  };
}

/** Whether a play that started then can be the one the plugin has */
export function isNearPluginPlay(
  pluginPlay: { startedAt: Date; durationMs: number },
  startedAt: Date
): boolean {
  const { minTime, maxTime } = pluginPlayBounds(pluginPlay);
  return startedAt >= minTime && startedAt <= maxTime;
}

/** The runtime Jellystat 2 stores with a play, null when it had none */
export function storedRuntimeMs(activity: JellystatPlaybackActivity): number | null {
  return activity.RuntimeTicks ? activity.RuntimeTicks / 10_000 : null;
}

/** Whether the play may have started since the server was added, which Tracearr has recorded itself */
export function isAfterCutoff(
  activity: JellystatPlaybackActivity,
  startedAt: Date,
  cutoff: Date
): boolean {
  const margin = isPluginOrigin(activity) ? PLUGIN_ORIGIN_UNCERTAINTY_MS : 0;
  return startedAt.getTime() + margin >= cutoff.getTime();
}

/** The name each account last played under. Plugin rows can lack the name other rows have. */
export function createNewestNames() {
  const latest = new Map<string, { name: string; at: number }>();
  return {
    add({ UserId, UserName, ActivityDateInserted }: JellystatPlaybackActivity): void {
      if (!UserName?.trim()) return;
      const at = Date.parse(ActivityDateInserted);
      const known = latest.get(UserId);
      if (!known || at > known.at) latest.set(UserId, { name: UserName, at });
    },
    get: (userId: string): string | undefined => latest.get(userId)?.name,
  };
}

const EPISODE_NAME_RE = /^(.+?) - s(\d{1,3})e(\d{1,4}) - (.+)$/i;

/** An episode as the Playback Reporting plugin names it */
export function parseEpisodeItemName(
  name: string
): { series: string; season: number; episode: number; title: string } | null {
  const match = EPISODE_NAME_RE.exec(name);
  if (!match) return null;
  return {
    series: match[1] ?? '',
    season: Number(match[2]),
    episode: Number(match[3]),
    title: match[4] ?? '',
  };
}
