import { useTranslation } from 'react-i18next';
import type { Server, WatchResponse } from '@tracearr/shared';
import { ServerTable, type ServerColumn } from '@/components/server';
import { Skeleton } from '@/components/ui/skeleton';
import { libraryWatchQuery } from '@/hooks/queries/useLibrary';
import { useMultiServerQuery } from '@/hooks/useMultiServerQuery';
import type { ApiLibraryParams } from '@/hooks/useTimeRange';
import { formatNumber, formatPercent } from '@/lib/formatters';

type Completion = WatchResponse['summary']['completion'];
type CompletionCounts = Completion['movie'];

const COMPLETION_KINDS = [
  { key: 'movie', labelKey: 'common:media.movie_plural' },
  { key: 'episode', labelKey: 'common:media.episode_plural' },
] as const satisfies readonly {
  key: keyof Completion;
  labelKey: string;
}[];

// Completion is ordered, so it sits on the sequential ramp with completed strongest. A title with
// no play in a range may have been played before it, so only all time can say never.
function completionParts(allTime: boolean) {
  return [
    { key: 'completed', labelKey: 'library.watch.completed', color: 'oklch(var(--seq-2))' },
    {
      key: 'inProgress',
      labelKey: 'library.charts.completion.inProgress',
      color: 'oklch(var(--seq-4))',
    },
    {
      key: 'notStarted',
      labelKey: allTime
        ? 'requests.page.kpi.neverPlayed'
        : 'library.charts.completion.notPlayedInRange',
      color: 'oklch(var(--seq-7))',
    },
  ] as const;
}

/** Completed share of the titles, or null for a server that has none. */
function completedPercent(counts: CompletionCounts): number | null {
  const total = counts.completed + counts.inProgress + counts.notStarted;
  return total > 0 ? (counts.completed / total) * 100 : null;
}

function Swatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="size-2 shrink-0 rounded-xs"
      style={{ backgroundColor: color }}
    />
  );
}

function CompletionBar({ counts, allTime }: { counts: CompletionCounts; allTime: boolean }) {
  return (
    <div aria-hidden="true" className="flex h-2 gap-0.5 overflow-hidden rounded-full">
      {completionParts(allTime)
        .filter(({ key }) => counts[key] > 0)
        .map(({ key, color }) => (
          <span
            key={key}
            className="min-w-0.5"
            style={{ flexGrow: counts[key], flexBasis: 0, backgroundColor: color }}
          />
        ))}
    </div>
  );
}

function NoTitles() {
  const { t } = useTranslation('pages');
  return (
    <span className="text-muted-foreground text-xs">
      {t('library.charts.completion.empty.title')}
    </span>
  );
}

function CompletionCell({ counts, allTime }: { counts: CompletionCounts; allTime: boolean }) {
  const { t } = useTranslation('pages');
  const percent = completedPercent(counts);
  if (percent === null) return <NoTitles />;
  return (
    <div className="@container">
      <div className="grid grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1 text-xs tabular-nums">
        <span className="text-sm font-medium">{formatPercent(percent)}</span>
        <CompletionBar counts={counts} allTime={allTime} />
        <div className="col-span-full flex flex-wrap gap-x-3 @3xs:col-span-1 @3xs:col-start-2">
          {completionParts(allTime).map(({ key, labelKey, color }) => (
            <span key={key} className="flex items-center gap-1">
              <Swatch color={color} />
              <span className="sr-only">{t(labelKey)} </span>
              {formatNumber(counts[key])}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The only server's movies and episodes side by side, each count with its name. */
function OneServerCompletion({
  completion,
  allTime,
}: {
  completion: Completion | undefined;
  allTime: boolean;
}) {
  const { t } = useTranslation(['pages', 'common']);

  return (
    <div className="@container">
      <div className="grid gap-x-12 gap-y-6 @2xl:grid-cols-2">
        {COMPLETION_KINDS.map(({ key, labelKey }) => {
          const counts = completion?.[key];
          const percent = counts && completedPercent(counts);
          return (
            <section key={key} aria-label={t(labelKey)} className="space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="text-sm font-medium">{t(labelKey)}</h4>
                {percent != null && (
                  <p className="text-muted-foreground text-sm">
                    <span className="text-foreground text-lg font-semibold tabular-nums">
                      {formatPercent(percent)}
                    </span>{' '}
                    {t('library.watch.completed')}
                  </p>
                )}
              </div>
              {!counts ? (
                <Skeleton className="h-10 w-full" />
              ) : percent === null ? (
                <NoTitles />
              ) : (
                <>
                  <CompletionBar counts={counts} allTime={allTime} />
                  <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                    {completionParts(allTime).map(({ key: part, labelKey: partKey, color }) => (
                      <div key={part} className="flex items-center gap-1.5">
                        <Swatch color={color} />
                        <dt className="text-muted-foreground">{t(partKey)}</dt>
                        <dd className="font-medium tabular-nums">{formatNumber(counts[part])}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** How much of the movies and episodes was completed, one row per server. */
export function CompletionTable({
  servers,
  range,
}: {
  servers: Server[];
  range: ApiLibraryParams;
}) {
  const { t } = useTranslation(['pages', 'common']);
  const allTime = range.period === 'all';
  const { byServer } = useMultiServerQuery<WatchResponse>(
    servers.map((server) => server.id),
    (id) => libraryWatchQuery([id], null, range)
  );

  const [only] = servers;
  if (only && servers.length === 1) {
    return (
      <OneServerCompletion
        completion={byServer.get(only.id)?.data?.summary.completion}
        allTime={allTime}
      />
    );
  }

  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {completionParts(allTime).map(({ key, labelKey, color }) => (
          <span key={key} className="flex items-center gap-1.5">
            <Swatch color={color} />
            {t(labelKey)}
          </span>
        ))}
      </div>
      <ServerTable
        label={t('common:labels.completion')}
        servers={servers}
        queries={byServer}
        columns={COMPLETION_KINDS.map(({ key, labelKey }): ServerColumn<WatchResponse> => ({
          id: key,
          header: t(labelKey),
          width: 8,
          phoneWidth: 9,
          sortValue: (data) => completedPercent(data.summary.completion[key]),
          cell: (data) => (
            <CompletionCell counts={data.summary.completion[key]} allTime={allTime} />
          ),
        }))}
        errorMessage={t('library.watch.failedToLoad')}
      />
    </div>
  );
}
