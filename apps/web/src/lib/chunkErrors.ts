import { toast } from 'sonner';

const RELOADS_KEY = 'tracearr-chunk-reloads';
const RELOAD_COOLDOWN_MS = 60_000;
export const NOTICE_ID = 'missing-file';

const claimed = new WeakSet<Error>();

/** Takes over a failed import: the caller shows it in its own place. */
export function claimChunkError(error: unknown): void {
  if (error instanceof Error) claimed.add(error);
}

export function isChunkError(error: unknown): boolean {
  return error instanceof Error && claimed.has(error);
}

/** The file a failed import names, or the page address in Safari, which names none. */
export function failedFile(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /\S*\/assets\/\S+/.exec(message)?.[0] ?? window.location.pathname;
}

/**
 * Whether the tab may reload itself to get something that is gone: once for each thing
 * and build, and never twice in a minute. A tab that cannot store that it reloaded may
 * not, or it would do so forever.
 */
export function claimReload(missing: string): boolean {
  // The entry file is named after its content, so another build has another one
  const build = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
  const reason = `${build} ${missing}`;
  try {
    const stored = sessionStorage.getItem(RELOADS_KEY);
    const { at, reasons } = stored
      ? (JSON.parse(stored) as { at: number; reasons: string[] })
      : { at: 0, reasons: [] };
    if (Date.now() - at < RELOAD_COOLDOWN_MS || reasons.includes(reason)) return false;
    sessionStorage.setItem(
      RELOADS_KEY,
      JSON.stringify({ at: Date.now(), reasons: [...reasons, reason] })
    );
    return true;
  } catch {
    return false;
  }
}

export function dismissMissingFileNotice(): void {
  toast.dismiss(NOTICE_ID);
}
