/**
 * Shared formatting for a server that answers again.
 */

import { TIME_MS } from '@tracearr/shared';
import type { ServerContext } from '../types.js';

/** The two largest units, such as "11m", "20h 55m" or "3d 4h"; seconds only under a minute. */
export function formatDownFor(ms: number): string {
  const days = Math.floor(ms / TIME_MS.DAY);
  const hours = Math.floor((ms % TIME_MS.DAY) / TIME_MS.HOUR);
  const minutes = Math.floor((ms % TIME_MS.HOUR) / TIME_MS.MINUTE);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(ms / TIME_MS.SECOND)}s`;
}

export function formatServerUpMessage(
  ctx: Pick<ServerContext, 'serverName' | 'downDurationMs'>
): string {
  return ctx.downDurationMs == null
    ? `${ctx.serverName} is back online`
    : `${ctx.serverName} is back online after ${formatDownFor(ctx.downDurationMs)}`;
}
