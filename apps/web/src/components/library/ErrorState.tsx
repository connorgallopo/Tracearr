import type { MouseEvent, ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';

interface ErrorStateProps {
  title?: string;
  message: string;
  onRetry: () => void;
}

export function ErrorState({ title, message, onRetry }: ErrorStateProps) {
  const { t } = useTranslation('common');

  return (
    <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
      <AlertCircle className="text-destructive mb-4 h-12 w-12" />
      <h3 className="mb-2 text-base font-medium">{title ?? t('errors.somethingWentWrong')}</h3>
      <p className="text-muted-foreground mb-4 max-w-md">{message}</p>
      <Button variant="outline" onClick={onRetry}>
        <RefreshCw />
        {t('actions.tryAgain')}
      </Button>
    </div>
  );
}

interface InlineErrorStateProps {
  message: string;
  onRetry: () => void;
}

/**
 * The retry button goes away once the data loads and would take keyboard focus with it. Inside an
 * element marked `data-retry-scope`, focus moves to what is marked `data-retry-focus` there, or to
 * that element itself.
 */
function keepFocus(event: MouseEvent<HTMLButtonElement>) {
  const scope = event.currentTarget.closest<HTMLElement>('[data-retry-scope]');
  const target = scope?.querySelector<HTMLElement>('[data-retry-focus]') ?? scope;
  target?.focus({ preventScroll: true });
}

function RetryButton({ onRetry, children }: { onRetry: () => void; children: ReactNode }) {
  return (
    <Button
      variant="outline"
      size="sm"
      className="max-md:h-11"
      onClick={(event) => {
        keepFocus(event);
        onRetry();
      }}
    >
      {children}
    </Button>
  );
}

/**
 * Compact error state for a single card/section within a page that otherwise
 * loaded successfully - used where a full-page ErrorState would be too heavy.
 */
export function InlineErrorState({ message, onRetry }: InlineErrorStateProps) {
  const { t } = useTranslation('common');

  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-8 text-center">
      <AlertCircle className="text-destructive h-8 w-8" />
      <p className="text-muted-foreground text-sm">{message}</p>
      <RetryButton onRetry={onRetry}>
        <RefreshCw className="mr-2 h-3.5 w-3.5" />
        {t('actions.tryAgain')}
      </RetryButton>
    </div>
  );
}

/** A failed load on one line, for a table row or another place an InlineErrorState will not fit. */
export function RowErrorState({ message, onRetry }: InlineErrorStateProps) {
  const { t } = useTranslation('common');

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="text-muted-foreground flex items-center gap-2 text-sm">
        <AlertCircle aria-hidden="true" className="text-destructive size-4 shrink-0" />
        {message}
      </span>
      <RetryButton onRetry={onRetry}>{t('actions.tryAgain')}</RetryButton>
    </div>
  );
}
