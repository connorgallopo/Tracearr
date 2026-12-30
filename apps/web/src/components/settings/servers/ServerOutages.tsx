import { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { Server, ServerOutage } from '@tracearr/shared';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import type { UnhealthyServer } from '@/hooks/useSocket';
import {
  DATE_TIME_OPTIONS,
  formatClock,
  formatDate,
  formatDuration,
  formatHourOfDay,
  timeOrDateLabel,
} from '@/lib/dateFormat';
import { formatList } from '@/lib/listFormat';
import { findRepeat, isShortOutage, togetherWith, type OutageRepeat } from '@/lib/serverOutages';

type Translate = TFunction<['settings', 'pages', 'common']>;
/** What is known while the server is down; `since` is null without a recorded outage. */
export type DownNow = Pick<UnhealthyServer, 'reason' | 'since' | 'playing'>;

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;
/** A row names up to this many servers that went down with it, and counts more than that. */
const MOST_NAMED = 3;
/** What fits before the list scrolls inside itself. */
const ROWS_IN_VIEW = 20;

function lengthOf({ startedAt, endedAt }: ServerOutage): string {
  const end = endedAt === null ? Date.now() : Date.parse(endedAt);
  return formatDuration(end - Date.parse(startedAt), { style: 'compactDays' });
}

function downText({ reason, since, playing }: DownNow, t: Translate): string {
  if (!since) {
    return reason === 'unauthorized'
      ? t('pages:dashboard.resources.tokenRejected')
      : t('common:states.unreachable');
  }
  const time = timeOrDateLabel(since);
  // With a refused token the server is up, so its streams went on
  if (reason === 'unauthorized') return t('servers.outages.tokenRejectedSince', { time });
  const sentence = t('servers.outages.unreachableSince', { time });
  return playing > 0
    ? `${sentence} ${t('serverHealth.streamsWerePlaying', { count: playing })}`
    : sentence;
}

function repeatText({ every, at, times }: OutageRepeat, t: Translate): string {
  const options = {
    count: times,
    time:
      at.getMinutes() === 0
        ? formatHourOfDay(at.getHours())
        : formatClock(`${at.getHours()}:${at.getMinutes()}`),
  };
  return every === 'day'
    ? t('servers.outages.daily', options)
    : t(`servers.outages.weekly.${WEEKDAYS[at.getDay()] ?? 'sunday'}`, options);
}

function lastText(outage: ServerOutage, t: Translate): string {
  const options = {
    date: formatDate(new Date(outage.startedAt), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }),
    duration: lengthOf(outage),
  };
  if (outage.reason === 'unauthorized') {
    return outage.endSeen
      ? t('servers.outages.lastTokenRejected', options)
      : t('servers.outages.lastTokenRejectedAtMost', options);
  }
  return outage.endSeen
    ? t('servers.outages.last', options)
    : t('servers.outages.lastAtMost', options);
}

function pastText(
  last: ServerOutage | undefined,
  repeat: OutageRepeat | null,
  t: Translate
): string | null {
  if (repeat) return repeatText(repeat, t);
  return last ? lastText(last, t) : null;
}

function outagesOf(serverId: string, outages: ServerOutage[]) {
  const own = outages.filter((outage) => outage.serverId === serverId);
  const past = own.filter((outage) => outage.endedAt !== null);
  const last = past.find((outage) => !isShortOutage(outage));
  return { own, past, last, repeat: findRepeat(past, new Date()) };
}

/** One line about a server's outages, and the list of the last 30 days behind a button. */
export function ServerOutages({
  serverId,
  down,
  outages,
  servers,
}: {
  serverId: string;
  down?: DownNow;
  /** Of every server, newest first: the list says which others went down at the same time. */
  outages: ServerOutage[];
  servers: Pick<Server, 'id' | 'name'>[];
}) {
  const { t } = useTranslation(['settings', 'pages', 'common']);
  const [open, setOpen] = useState(false);

  const { own, past, last, repeat } = useMemo(
    () => outagesOf(serverId, outages),
    [serverId, outages]
  );
  const line = down ? downText(down, t) : pastText(last, repeat, t);
  // Without a start the line only repeats the badge, so it is there for the button's sake
  if (!line || (down && !down.since && past.length === 0)) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-4">
        <p className="text-muted-foreground">{line}</p>
        {past.length > 0 && (
          <CollapsibleTrigger asChild>
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs max-md:-my-3 max-md:h-11"
            >
              {open ? t('servers.outages.hide') : t('servers.outages.show')}
            </Button>
          </CollapsibleTrigger>
        )}
      </div>
      <CollapsibleContent>
        <OutageList own={own} outages={outages} servers={servers} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A component of its own, so that its rows are only worked out while it is open. */
function OutageList({
  own,
  outages,
  servers,
}: {
  own: ServerOutage[];
  outages: ServerOutage[];
  servers: Pick<Server, 'id' | 'name'>[];
}) {
  const { t, i18n } = useTranslation(['settings', 'pages', 'common']);
  const listed = own.filter((outage) => !isShortOutage(outage));
  const shortCount = own.length - listed.length;
  const withText = (ids: string[]) =>
    ids.length > MOST_NAMED
      ? t('servers.outages.withCount', { count: ids.length })
      : t('servers.outages.with', {
          servers: formatList(
            i18n.language,
            servers.filter(({ id }) => ids.includes(id)).map(({ name }) => name)
          ),
        });

  return (
    <ul
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Safari does not let the keyboard into a scrolling list otherwise
      tabIndex={listed.length > ROWS_IN_VIEW ? 0 : undefined}
      className="bg-muted/50 focus-visible:ring-ring/(--ring-alpha) mt-2 max-h-146 max-w-xl space-y-2 overflow-y-auto rounded-md px-4 py-3 text-sm outline-none focus-visible:ring-[3px]"
    >
      {listed.map((outage) => {
        const others = togetherWith(outage, outages);
        return (
          <li key={outage.id} className="flex items-baseline justify-between gap-x-4">
            <span className="flex min-w-0 flex-wrap gap-x-4">
              <span>
                {formatDate(new Date(outage.startedAt), {
                  weekday: 'short',
                  ...DATE_TIME_OPTIONS,
                })}
              </span>
              {outage.reason === 'unauthorized' && (
                <span className="text-muted-foreground">
                  {t('pages:dashboard.resources.tokenRejected')}
                </span>
              )}
              {others.length > 0 && (
                <span className="text-muted-foreground wrap-anywhere">{withText(others)}</span>
              )}
            </span>
            <span className="shrink-0 tabular-nums">
              {outage.endedAt === null
                ? t('servers.outages.soFar', { duration: lengthOf(outage) })
                : outage.endSeen
                  ? lengthOf(outage)
                  : t('servers.outages.atMost', { duration: lengthOf(outage) })}
            </span>
          </li>
        );
      })}
      {shortCount > 0 && (
        <li className="text-muted-foreground">
          {t('servers.outages.short', { count: shortCount })}
        </li>
      )}
    </ul>
  );
}
