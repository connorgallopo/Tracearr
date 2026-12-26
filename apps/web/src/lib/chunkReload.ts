import { toast } from 'sonner';
import {
  getCurrentLanguage,
  getLanguageDisplayName,
  i18n,
  type SupportedLanguage,
} from '@tracearr/translations';
import { probeHealth } from '@/hooks/useMaintenanceMode';
import { i18nReady } from '@/i18n';
import { claimReload, dismissMissingFileNotice, isChunkError, NOTICE_ID } from './chunkErrors';
import { recordClientError } from './clientErrors';

const SAFE_RELOAD_MS = 1000;

function showNotice(message: string): void {
  toast.error(message, {
    id: NOTICE_ID,
    duration: Infinity,
    closeButton: true,
    action: { label: i18n.t('common:actions.reload'), onClick: () => window.location.reload() },
  });
}

/** A language whose files could not be fetched falls back to English. */
const isMissing = (language: string) => !i18n.hasResourceBundle(language, 'common');

/**
 * A language loads at page start or right after it was chosen, so for a moment nobody can
 * have typed anything that a reload would throw away.
 */
async function recoverLanguage(): Promise<void> {
  const language = getCurrentLanguage();
  if (!isMissing(language)) {
    dismissMissingFileNotice();
    return;
  }
  const askedAt = Date.now();
  const isUpNow = await probeHealth().then(
    () => Date.now() - askedAt < SAFE_RELOAD_MS,
    () => false
  );
  if (language !== getCurrentLanguage()) return;
  if (isUpNow && claimReload(language)) window.location.reload();
  else {
    const item = getLanguageDisplayName(language as SupportedLanguage);
    showNotice(i18n.t('common:errors.failedToLoad', { item }));
  }
}

/**
 * Handles imports that could not be fetched. Firefox caches the failed module fetch for
 * the life of the document, so re-importing the same URL cannot recover; only a fresh
 * document can.
 */
export function installChunkReload(): void {
  window.addEventListener('vite:preloadError', ({ payload }) => {
    recordClientError('chunk preload', payload);
    // Whoever claims a failure does so a few microtasks after this event
    setTimeout(() => {
      if (isChunkError(payload) || isMissing(getCurrentLanguage())) return;
      showNotice(i18n.t('common:errors.somethingWentWrong'));
    }, 0);
  });
  void i18nReady.then(() => {
    i18n.on('languageChanged', () => void recoverLanguage());
    return recoverLanguage();
  });
}
