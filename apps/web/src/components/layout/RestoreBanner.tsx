import { useTranslation, Trans } from 'react-i18next';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import { normalizeVersion } from '@tracearr/shared';
import { useDestinations, useRequestServices } from '@/hooks/queries';
import { api } from '@/lib/api';
import { dateLabel } from '@/lib/dateFormat';
import { LayoutBanner, LayoutBannerAction } from './LayoutBanner';

const QUERY_KEY = ['last-restore'];

/** How the last restore ended, until the owner closes it. Owner only. */
export function RestoreBanner() {
  const { t } = useTranslation(['settings', 'common']);
  const queryClient = useQueryClient();
  // A restore takes the whole page away, so the answer is new when this mounts again and not before
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: api.backup.getLastRestore,
    staleTime: Infinity,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });
  const dismiss = useMutation({
    mutationFn: (at: string) => api.backup.dismissLastRestore(at),
    onSuccess: () => queryClient.setQueryData(QUERY_KEY, { lastRestore: null }),
    onError: (err) => {
      toast.error(t('backup.lastRestore.dismissFailed'), { description: err.message });
    },
  });

  const last = data?.lastRestore?.dismissed ? null : data?.lastRestore;
  const restored = last?.outcome === 'restored';
  const { data: destinations = [] } = useDestinations(restored);
  const { data: services = [] } = useRequestServices({ enabled: restored });
  if (!last) return null;

  const needSecret = restored
    ? [
        ...destinations.map((row) => ({ ...row, href: '/settings/notifications/destinations' })),
        ...services.map((row) => ({ ...row, href: '/settings/servers/connections' })),
      ].filter((row) => row.configStatus === 'reencrypt')
    : [];
  // They are signed with the same key, and newsletters only go out through an email destination
  const lostLinks =
    restored && destinations.some((d) => d.type === 'email' && d.configStatus === 'reencrypt');
  const needsAttention = needSecret.length > 0 || last.incomplete !== undefined;
  const variant = !restored ? 'destructive' : needsAttention ? 'warning' : 'default';
  const date = dateLabel(last.backupCreatedAt);

  return (
    <LayoutBanner variant={variant} icon={variant === 'default' ? CheckCircle2 : undefined}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-60 flex-1 space-y-1">
          <p>
            {restored
              ? t('backup.lastRestore.restored', {
                  date,
                  version: normalizeVersion(last.backupVersion),
                })
              : t('backup.lastRestore.failed', { date })}
          </p>
          {last.reason && (
            <p className="wrap-anywhere">
              {t('backup.lastRestore.reason', { reason: last.reason })}
            </p>
          )}
          {needSecret.length > 0 && (
            <p className="flex flex-wrap gap-x-3">
              <span>{t('backup.lastRestore.needsSecret')}</span>
              {needSecret.map((row) => (
                <Link
                  key={row.id}
                  to={row.href}
                  className="font-medium underline underline-offset-4"
                >
                  {row.name}
                </Link>
              ))}
            </p>
          )}
          {lostLinks && <p>{t('backup.lastRestore.oldUnsubscribeLinks')}</p>}
          {last.incomplete && (
            <p>
              {t('backup.lastRestore.missingPlays', {
                count: last.incomplete.listed - last.incomplete.plays,
                listed: last.incomplete.listed,
              })}
            </p>
          )}
          {last.keptDatabase && (
            <p>
              <Trans
                t={t}
                i18nKey={
                  last.incomplete
                    ? 'backup.lastRestore.keptFromBefore'
                    : 'backup.lastRestore.keptDatabase'
                }
                values={{ database: last.keptDatabase }}
                components={{ code: <code className="font-mono text-xs wrap-anywhere" /> }}
              />
            </p>
          )}
          {last.alsoKept && (
            <p>
              <Trans
                t={t}
                i18nKey="backup.lastRestore.alsoKept"
                values={{ databases: last.alsoKept.join(', ') }}
                components={{ code: <code className="font-mono text-xs wrap-anywhere" /> }}
              />
            </p>
          )}
        </div>
        <LayoutBannerAction
          className="text-foreground hover:bg-accent hover:text-foreground"
          disabled={dismiss.isPending}
          onClick={() => dismiss.mutate(last.at)}
        >
          {t('common:actions.dismiss')}
        </LayoutBannerAction>
      </div>
    </LayoutBanner>
  );
}
