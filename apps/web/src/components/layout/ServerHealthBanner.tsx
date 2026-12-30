import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useSocket, type UnhealthyServer } from '@/hooks/useSocket';
import { timeOrDateLabel } from '@/lib/dateFormat';
import { LayoutBanner } from './LayoutBanner';

/** More names than this make the sentence a wall of text; Connections has every server. */
const MOST_NAMED = 3;

function unreachableText(servers: UnhealthyServer[], t: TFunction<'settings'>): string {
  const count = servers.length;
  // Those without a recorded start go last, so that no other time seems to be theirs
  const inOrder = [...servers].sort((a, b) =>
    a.since && b.since ? a.since.localeCompare(b.since) : Number(!a.since) - Number(!b.since)
  );
  const [first] = inOrder;
  const time = first?.since ? timeOrDateLabel(first.since) : null;

  if (count > MOST_NAMED) {
    // One without a start may have gone before all others
    return time && servers.every(({ since }) => since)
      ? t('serverHealth.manyUnreachableSince', { count, time })
      : t('serverHealth.manyUnreachable', { count });
  }
  if (count === 1) {
    const serverName = first?.serverName;
    return time
      ? t('serverHealth.unreachableSince', { serverName, time })
      : t('serverHealth.unreachable', { serverName });
  }
  if (!time) {
    return t('serverHealth.multipleUnreachable', {
      count,
      serverNames: servers.map(({ serverName }) => serverName).join(', '),
    });
  }
  return t('serverHealth.multipleUnreachableSince', {
    count,
    servers: inOrder
      .map(({ serverName, since }) =>
        since
          ? t('serverHealth.serverSince', { serverName, time: timeOrDateLabel(since) })
          : serverName
      )
      .join(', '),
  });
}

function tokenRejectedText(
  { serverName, since }: UnhealthyServer,
  t: TFunction<'settings'>
): string {
  return since
    ? t('serverHealth.tokenRejectedSince', { serverName, time: timeOrDateLabel(since) })
    : t('serverHealth.tokenRejected', { serverName });
}

/**
 * Banner that displays when one or more servers are unreachable or refuse the token.
 * Updates in real-time via WebSocket events.
 */
export function ServerHealthBanner() {
  const { t } = useTranslation('settings');
  const { unhealthyServers } = useSocket();

  if (unhealthyServers.length === 0) {
    return null;
  }

  const refused = unhealthyServers.filter(({ reason }) => reason === 'unauthorized');
  const unreachable = unhealthyServers.filter(({ reason }) => reason !== 'unauthorized');
  const playing = unreachable.reduce((sum, server) => sum + server.playing, 0);

  return (
    <LayoutBanner variant="destructive">
      {unreachable.length > 0 && (
        <p>
          {unreachableText(unreachable, t)}
          {playing > 0 && ` ${t('serverHealth.streamsWerePlaying', { count: playing })}`}
        </p>
      )}
      {refused.map((server) => (
        <p key={server.serverId}>{tokenRejectedText(server, t)}</p>
      ))}
    </LayoutBanner>
  );
}
