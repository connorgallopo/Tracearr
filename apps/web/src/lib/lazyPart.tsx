import { useEffect, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { claimChunkError } from './chunkErrors';

interface LazyPartProps {
  /** What a person knows the part as, for the message when it cannot be fetched. */
  label: string;
  /** Size of the place it holds until it is there. */
  boxClassName: string;
}

/**
 * Part of a page whose code is fetched the first time it renders. When that fails, the
 * place of the part says so and offers another try, and the page around it stays.
 */
export function lazyPart<P extends object>(
  load: () => Promise<ComponentType<P>>
): ComponentType<P & LazyPartProps> {
  let fetched: ComponentType<P> | undefined;

  return function LazyPart({ label, boxClassName, ...props }) {
    const { t } = useTranslation(['common']);
    const [Part, setPart] = useState(() => fetched);
    const [tries, setTries] = useState(1);
    const [failedTry, setFailedTry] = useState(0);

    useEffect(() => {
      let left = false;
      load().then(
        (component) => {
          fetched = component;
          if (!left) setPart(() => component);
        },
        (error: unknown) => {
          claimChunkError(error);
          if (!left) setFailedTry(tries);
        }
      );
      return () => {
        left = true;
      };
    }, [tries]);

    if (Part) return <Part {...(props as unknown as P)} />;

    const box = cn('bg-muted/30 w-full rounded-lg', boxClassName);
    if (failedTry < tries) return <div className={cn(box, 'animate-pulse')} />;
    return (
      <div className={cn(box, 'flex flex-col items-center justify-center gap-2 px-4 text-center')}>
        <p role="status" className="text-muted-foreground text-sm font-medium">
          {t('common:errors.failedToLoad', { item: label })}
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setTries(tries + 1)}>
            {t('common:actions.tryAgain')}
          </Button>
          {/* Firefox keeps a failed fetch, and after an update the file is gone for good */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => window.location.reload()}
          >
            {t('common:actions.reload')}
          </Button>
        </div>
      </div>
    );
  };
}
