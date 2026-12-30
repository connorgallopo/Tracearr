import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { JellystatBackupKind, JellystatBackupSummary as Summary } from '@tracearr/shared';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel, FieldTitle } from '@/components/ui/field';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  fileProblemMessage,
  jellystatFileProblem,
  type JellystatBackup,
} from '@/hooks/queries/useJellystatBackup';
import { safeFormatDate } from '@/lib/dateFormat';
import { formatNumber } from '@/lib/formatters';
import { cn } from '@/lib/utils';
import { MovedServerCheckbox } from './MovedServerCheckbox';

const KIND_NAMES: Record<JellystatBackupKind, string> = {
  jellystat1: 'Jellystat 1',
  jellystat2: 'Jellystat 2',
};

const isSourceUnchosen = ({ servers, sourceServerId }: Summary) =>
  servers.length > 0 && sourceServerId === null;

/** What an uploaded backup holds for the picked server, and the questions it leaves open. */
export function JellystatBackupSummary({
  backup,
  serverName,
  disabled,
}: {
  backup: JellystatBackup;
  serverName: string;
  disabled: boolean;
}) {
  const { t } = useTranslation('settings');
  const { look, summary } = backup;

  const announcement = () => {
    if (look.isPending) return t('import.backup.reading');
    if (!look.data) return null;
    return isSourceUnchosen(look.data)
      ? t('import.backup.whichServer', { server: serverName })
      : t('import.backup.serverPlays', { count: look.data.plays });
  };

  return (
    <div className="space-y-4" aria-busy={look.isFetching}>
      <p role="status" className="sr-only">
        {announcement()}
      </p>
      {summary ? (
        <SummaryContent
          backup={backup}
          summary={summary}
          serverName={serverName}
          disabled={disabled}
        />
      ) : (
        !look.error && (
          <p aria-hidden className="text-muted-foreground flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
            {t('import.backup.reading')}
          </p>
        )
      )}
      {look.error && <LookError error={look.error} onRetry={() => void look.refetch()} />}
    </div>
  );
}

function SummaryContent({
  backup,
  summary,
  serverName,
  disabled,
}: {
  backup: JellystatBackup;
  summary: Summary;
  serverName: string;
  disabled: boolean;
}) {
  const { t } = useTranslation('settings');
  const { look, movedServer } = backup;

  const { servers, sourceServerId } = summary;
  const picksSource = servers.length > 1 || servers.some((server) => !server.samePicked);
  const isUnchosen = isSourceUnchosen(summary);
  const source = servers.find((server) => server.id === sourceServerId);
  // Choosing a server with another id already says it is this one before a move
  const isOtherSource = summary.kind === 'jellystat2' && summary.fromAnotherServer;
  const asksAboutMove =
    !isUnchosen && !isOtherSource && (summary.fromAnotherServer || summary.sameNamePeople > 0);

  return (
    <>
      {picksSource && (
        <div className="space-y-2">
          <p id="jellystat-source" className="text-sm font-medium">
            {t('import.backup.whichServer', { server: serverName })}
          </p>
          <RadioGroup
            value={backup.sourceServerId ?? sourceServerId ?? ''}
            onValueChange={backup.chooseSourceServer}
            disabled={disabled}
            aria-labelledby="jellystat-source"
            className="gap-2"
          >
            {servers.map((server) => (
              <FieldLabel
                key={server.id}
                htmlFor={`jellystat-source-${server.id}`}
                className="cursor-pointer *:data-[slot=field]:py-3"
              >
                <Field orientation="horizontal">
                  <FieldTitle className="min-w-0 flex-1 wrap-anywhere">{server.name}</FieldTitle>
                  <span className="text-muted-foreground text-sm font-normal tabular-nums">
                    {t('import.backup.serverPlays', { count: server.plays })}
                  </span>
                  <RadioGroupItem value={server.id} id={`jellystat-source-${server.id}`} />
                </Field>
              </FieldLabel>
            ))}
          </RadioGroup>
        </div>
      )}

      {asksAboutMove && (
        <MovedServerCheckbox
          checked={movedServer}
          onChange={backup.setMovedServer}
          disabled={disabled}
          help={
            summary.fromAnotherServer
              ? t('import.movedServer.noneKnown', { server: serverName })
              : t('import.movedServer.sameNames', {
                  count: summary.sameNamePeople,
                  server: serverName,
                })
          }
        />
      )}

      {!look.error && (
        <SummaryFacts
          summary={summary}
          isUpdating={!look.data}
          matchesUsernames={movedServer || isOtherSource}
        />
      )}

      {look.data && !isUnchosen && summary.plays === 0 && (
        <p className="text-sm">
          {source && servers.length > 1
            ? t('import.backup.noServerPlays', { server: source.name })
            : t('import.backup.noPlays')}
        </p>
      )}
      {look.data && summary.plays > 0 && summary.plays === summary.playsAfterServerAdded && (
        <p className="text-sm">{t('import.backup.allRecorded')}</p>
      )}
    </>
  );
}

function SummaryFacts({
  summary,
  isUpdating,
  matchesUsernames,
}: {
  summary: Summary;
  isUpdating: boolean;
  matchesUsernames: boolean;
}) {
  const { t } = useTranslation(['settings', 'common']);

  const day = (iso: string | null) => iso && safeFormatDate(iso, { dateStyle: 'medium' });
  const count = (value: number) => value > 0 && formatNumber(value);

  const facts: { label: string; value: string | false | null }[] = [
    { label: t('import.backup.madeWith'), value: KIND_NAMES[summary.kind] },
    { label: t('common:labels.plays'), value: count(summary.plays) },
    { label: t('import.backup.firstPlay'), value: day(summary.firstPlayAt) },
    { label: t('import.backup.lastPlay'), value: day(summary.lastPlayAt) },
    { label: t('import.backup.pluginPlays'), value: count(summary.pluginPlays) },
    { label: t('import.backup.alreadyRecorded'), value: count(summary.playsAfterServerAdded) },
    {
      label: t('import.backup.matched'),
      value:
        matchesUsernames &&
        summary.sameNamePeople > 0 &&
        t('import.backup.people', { count: summary.sameNamePeople }),
    },
    {
      label: t('import.backup.departed'),
      value:
        summary.departedPeople > 0 &&
        t('import.backup.departedPeople', { count: summary.departedPeople }),
    },
    { label: t('import.backup.departedPlays'), value: count(summary.departedPlays) },
  ];

  return (
    <div className="@container/backup">
      <dl
        className={cn(
          'grid gap-x-6 gap-y-2 text-sm transition-opacity motion-reduce:transition-none @md/backup:grid-cols-[auto_minmax(0,1fr)]',
          isUpdating && 'opacity-60'
        )}
      >
        {facts.map(
          ({ label, value }) =>
            value && (
              <div key={label} className="@md/backup:contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="tabular-nums">{value}</dd>
              </div>
            )
        )}
      </dl>
    </div>
  );
}

function LookError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useTranslation(['settings', 'common']);

  const problem = jellystatFileProblem(error);

  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-destructive text-sm">
        {problem
          ? fileProblemMessage(problem, t)
          : t('import.backup.readFailed', { reason: error.message })}
      </p>
      {!problem && (
        <Button variant="outline" size="sm" className="max-md:h-11" onClick={onRetry}>
          {t('common:actions.tryAgain')}
        </Button>
      )}
    </div>
  );
}
