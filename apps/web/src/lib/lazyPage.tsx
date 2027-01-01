import { lazy, type ComponentType } from 'react';
import { claimChunkError } from './chunkErrors';

const listeners = new Set<() => void>();
const failedPages = new Set<() => void>();

/** A page that arrives can start the fetch of the next one, as a section does for its tab. */
const NEXT_FETCH_MS = 100;
let fetching = 0;

function countFetching(change: 1 | -1): void {
  fetching += change;
  listeners.forEach((listener) => listener());
}

/** How many pages have their code on its way. */
export const pagesOnTheirWay = () => fetching;

export function subscribeToPageFetches(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `preload` fetches the code ahead of the first render. */
export type LazyPage<P extends object = object> = ComponentType<P> & { preload: () => void };

/**
 * A page, or a part whose failure takes the page with it, whose code is fetched the first
 * time it renders. A route guard around it also keeps the code from people who may not
 * open it.
 */
export function lazyPage<P extends object = object>(
  load: () => Promise<ComponentType<P>>
): LazyPage<P> {
  let ahead: Promise<ComponentType<P>> | null = null;

  function fetchPage(): Promise<{ default: ComponentType<P> }> {
    // This runs while the page renders, and no other component may update then
    queueMicrotask(() => countFetching(1));
    const code = ahead ?? load();
    ahead = null;
    return code
      .then(
        (component) => ({ default: component }),
        (error: unknown) => {
          claimChunkError(error);
          failedPages.add(() => {
            Page = lazy(fetchPage);
          });
          throw error;
        }
      )
      .finally(() => setTimeout(() => countFetching(-1), NEXT_FETCH_MS));
  }

  // React keeps the outcome of a lazy component for good, a failure included
  let Page = lazy(fetchPage);

  function LazyPage(props: P) {
    return <Page {...props} />;
  }
  LazyPage.preload = () => {
    if (ahead) return;
    ahead = load();
    // The page fetches again when it renders, and a failure is shown only then
    ahead.catch((error: unknown) => {
      claimChunkError(error);
      ahead = null;
    });
  };
  return LazyPage;
}

/**
 * Lets pages that failed be fetched again. Only for after the failure is on screen:
 * a page that starts over while React still waits for it never settles.
 */
export function retryFailedPages(): void {
  failedPages.forEach((retry) => retry());
  failedPages.clear();
}
