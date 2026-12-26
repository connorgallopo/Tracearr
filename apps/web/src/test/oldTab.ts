import { act } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';

const realLocation = window.location;
export const reload = vi.fn<() => void>();
export const health = vi.fn<typeof fetch>();

export const up = () =>
  Promise.resolve(
    new Response('{"mode":"ready"}', { headers: { 'content-type': 'application/json' } })
  );
export const down = () => Promise.reject(new TypeError('Failed to fetch'));

export function placeTabAt(pathname: string) {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { href: realLocation.href, origin: realLocation.origin, pathname, reload },
  });
}

export function setBuild(name: string) {
  document.head.innerHTML = `<script type="module" src="./assets/${name}.js"></script>`;
}

export const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** What a browser rejects an import() with when it cannot fetch the file. */
export const missingFile = (file: string) =>
  new TypeError(`Failed to fetch dynamically imported module: http://localhost/assets/${file}`);

/** A tab at /history on the build "old", with a server that answers. */
export function useOldTab() {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-26T12:00:00Z') });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', health);
    health.mockReset().mockImplementation(up);
    reload.mockReset();
    sessionStorage.clear();
    setBuild('old');
    placeTabAt('/history');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  });
}
