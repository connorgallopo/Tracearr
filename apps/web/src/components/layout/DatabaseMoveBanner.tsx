import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useDatabaseMove, useDismissDatabaseMove } from '@/hooks/queries';
import { formatBytes } from '@/lib/formatters';
import { LayoutBanner, LayoutBannerAction } from './LayoutBanner';

const DOCS_URL =
  'https://docs.tracearr.com/getting-started/installation/supervised#the-move-to-postgresql-18';

/** All-in-one installs whose database could not move to PostgreSQL 18. Owner only. */
export function DatabaseMoveBanner() {
  const { t } = useTranslation('settings');
  const { data } = useDatabaseMove();
  const dismiss = useDismissDatabaseMove();

  if (data?.move?.state !== 'stayed' || data.dismissed) return null;
  const { move } = data;

  return (
    <LayoutBanner variant="warning">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="min-w-60 flex-1">
          {move.reason === 'space'
            ? t('databaseMove.space', {
                needed: formatBytes(move.neededBytes, 2),
                free: formatBytes(move.freeBytes, 2),
              })
            : t('databaseMove.failed')}
        </span>
        <div className="flex flex-wrap gap-2">
          {move.reason === 'failed' && (
            <LayoutBannerAction asChild>
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                {t('whatsNew.docs')}
                <ExternalLink />
              </a>
            </LayoutBannerAction>
          )}
          <LayoutBannerAction
            variant="ghost"
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate()}
          >
            {t('storageWarning.hide')}
          </LayoutBannerAction>
        </div>
      </div>
    </LayoutBanner>
  );
}
