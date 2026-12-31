/**
 * Live TV viewers that a server lists apart from its playback sessions, as tofa and Silo do
 */

import { SESSION_LIMITS } from '@tracearr/shared';

/** Prefixes the session key of such a viewer. Neither server can stop one by its session. */
const LIVE_VIEWER_PREFIX = 'viewer:';

export const liveViewerKey = (viewerId: string) => `${LIVE_VIEWER_PREFIX}${viewerId}`;

export const isLiveViewer = (sessionKey: string) => sessionKey.startsWith(LIVE_VIEWER_PREFIX);

const VIEWERS_KEPT_MS = SESSION_LIMITS.STALE_SESSION_TIMEOUT_SECONDS * 1000;

/**
 * The viewers each server last listed, by server URL. They stand in while the list cannot be
 * read, so its outage does not stop them, for no longer than the poller keeps a session it does
 * not see.
 */
export class LastLiveViewers<T> {
  private readonly lists = new Map<string, { viewers: T[]; readAt: number }>();

  remember(url: string, viewers: T[]): void {
    this.lists.set(url, { viewers, readAt: Date.now() });
  }

  isFresh(url: string, maxAgeMs: number): boolean {
    return Date.now() - (this.lists.get(url)?.readAt ?? -Infinity) <= maxAgeMs;
  }

  recall(url: string): T[] {
    const last = this.lists.get(url);
    return last && Date.now() - last.readAt <= VIEWERS_KEPT_MS ? last.viewers : [];
  }
}
