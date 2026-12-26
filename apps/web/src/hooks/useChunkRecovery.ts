import { useEffect, useState } from 'react';
import { probeHealth } from '@/hooks/useMaintenanceMode';
import { claimReload, failedFile, isChunkError } from '@/lib/chunkErrors';

const RETRY_MS = 5000;

/**
 * Gets a tab whose page is gone onto the server's current build. The server is asked
 * first, because a reload while it is down swaps the app for the browser's own error
 * page. Nothing reloads once the caller has unmounted.
 */
export function useChunkRecovery(error: unknown): 'checking' | 'unreachable' | 'failed' {
  const isMissing = isChunkError(error);
  const [state, setState] = useState<'checking' | 'unreachable' | 'failed'>(
    isMissing ? 'checking' : 'failed'
  );

  useEffect(() => {
    if (!isMissing) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout>;

    const recover = async () => {
      try {
        await probeHealth();
      } catch {
        if (left) return;
        setState('unreachable');
        timer = setTimeout(() => void recover(), RETRY_MS);
        return;
      }
      if (left) return;
      if (claimReload(failedFile(error))) window.location.reload();
      else setState('failed');
    };
    void recover();

    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [error, isMissing]);

  return state;
}
