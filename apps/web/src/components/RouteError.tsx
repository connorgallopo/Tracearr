import { useEffect } from 'react';
import { Link, useRouteError } from 'react-router';
import { Loader2, TriangleAlert, Unplug } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SlowSpinner } from '@/components/PageLoading';
import { Button } from '@/components/ui/button';
import { useChunkRecovery } from '@/hooks/useChunkRecovery';
import { recordClientError } from '@/lib/clientErrors';
import { retryFailedPages } from '@/lib/lazyPage';

export function RouteError() {
  const error = useRouteError();
  const { t } = useTranslation(['common', 'pages']);
  const recovery = useChunkRecovery(error);

  useEffect(() => {
    recordClientError('route', error);
    retryFailedPages();
  }, [error]);

  if (recovery === 'checking') return <SlowSpinner />;

  if (recovery === 'unreachable') {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-4 text-center">
        <Unplug className="text-muted-foreground h-8 w-8" />
        <p role="status" className="max-w-md">
          {t('pages:maintenance.unreachable')}
        </p>
        <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
      </div>
    );
  }

  const message = error instanceof Error ? error.message : String(error);

  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-4 text-center">
      <TriangleAlert className="text-muted-foreground h-8 w-8" />
      <h1 className="text-xl font-semibold">{t('common:errors.somethingWentWrong')}</h1>
      <p className="text-muted-foreground max-w-md font-mono text-xs break-words">{message}</p>
      <div className="flex gap-2">
        <Button onClick={() => window.location.reload()}>{t('common:actions.reload')}</Button>
        <Button variant="outline" asChild>
          <Link to="/">{t('common:actions.goHome')}</Link>
        </Button>
      </div>
    </div>
  );
}
