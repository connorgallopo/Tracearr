import {
  createContext,
  Suspense,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { Outlet, useHref, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { pagesOnTheirWay, subscribeToPageFetches } from '@/lib/lazyPage';
import { cn } from '@/lib/utils';

/** Keeps a wait too short to notice from flashing, and from being announced. */
const SLOW_ONLY = 'animate-in fade-in fill-mode-both delay-300';
const SLOW_MS = 300;
/** Between two waits of one click, as when the page that arrives is a redirect. */
const GAP_MS = 100;

const WaitContext = createContext<(update: (waits: number) => number) => void>(() => undefined);

/** Counts the caller as a wait while it is on the page. */
function useWait(): void {
  const setWaits = useContext(WaitContext);
  useEffect(() => {
    setWaits((waits) => waits + 1);
    return () => setWaits((waits) => waits - 1);
  }, [setWaits]);
}

/** Announces a slow wait, once, however many spinners take over from each other in it. */
export function WaitStatus({ children }: { children: ReactNode }) {
  const { t } = useTranslation(['common']);
  const [waits, setWaits] = useState(0);
  const [isSlow, setIsSlow] = useState(false);
  const isWaiting = waits > 0;

  useEffect(() => {
    const timer = setTimeout(() => setIsSlow(isWaiting), isWaiting ? SLOW_MS : GAP_MS);
    return () => clearTimeout(timer);
  }, [isWaiting]);

  return (
    <WaitContext value={setWaits}>
      {children}
      <span role="status" className="sr-only">
        {isSlow && t('common:states.loading')}
      </span>
    </WaitContext>
  );
}

function Spinner({ className }: { className: string }) {
  useWait();
  return (
    <div className={cn('flex items-center justify-center', className)}>
      <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
    </div>
  );
}

export function FullPageSpinner() {
  return <Spinner className="min-h-svh" />;
}

/** A page-sized placeholder, blank until the wait is worth mentioning. */
export function SlowSpinner() {
  return <Spinner className={cn('min-h-[50vh]', SLOW_ONLY)} />;
}

/** Holds the page of a section. The page in place stays until the next one is there. */
export function PageBoundary() {
  return (
    <Suspense fallback={<SlowSpinner />}>
      <Outlet />
    </Suspense>
  );
}

const browserAddress = () =>
  window.location.pathname + window.location.search + window.location.hash;

/**
 * A thin bar at the top edge while a click waits for the code of its page: the router
 * changes the address at once, and the page when it is there.
 */
export function NavigationBar() {
  const shown = useHref(useLocation());
  const fetching = useSyncExternalStore(subscribeToPageFetches, pagesOnTheirWay);
  return fetching > 0 && shown !== browserAddress() ? <Bar /> : null;
}

function Bar() {
  useWait();
  return (
    <div data-slot="navigation-bar" className={cn('fixed inset-x-0 top-0 z-50 h-0.5', SLOW_ONLY)}>
      <div className="bg-primary h-full w-full animate-pulse motion-reduce:animate-none" />
    </div>
  );
}
