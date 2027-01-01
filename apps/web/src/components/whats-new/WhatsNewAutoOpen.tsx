import { useEffect, useMemo, useState } from 'react';
import { isPrerelease, parseVersion, type WhatsNewState } from '@tracearr/shared';
import { useDismissWhatsNew, useVersion, useWhatsNew } from '@/hooks/queries';
import { claimChunkError } from '@/lib/chunkErrors';
import { loadReleaseNotes, type ReleaseNotesCode } from './loadReleaseNotes';

/**
 * Whether `selectAutoOpen` can find anything, told without the notes: a stable release opens
 * them only when it is of another minor version than the one last seen, or follows its beta.
 */
function mayHaveNews({ runningVersion: running, lastSeenVersion: lastSeen }: WhatsNewState) {
  if (lastSeen === null || lastSeen === running) return false;
  if (isPrerelease(running) || isPrerelease(lastSeen)) return true;
  const [a, b] = [parseVersion(running), parseVersion(lastSeen)];
  return a.major !== b.major || a.minor !== b.minor;
}

export function WhatsNewAutoOpen() {
  const { data: state } = useWhatsNew();
  const { data: version } = useVersion();
  const dismiss = useDismissWhatsNew();
  const [closed, setClosed] = useState(false);
  const [code, setCode] = useState<ReleaseNotesCode | null>(null);

  const wanted = !!state && mayHaveNews(state);
  useEffect(() => {
    // Nobody asked for the notes, and the next page load tries again
    if (wanted) void loadReleaseNotes().then(setCode, claimChunkError);
  }, [wanted]);

  const sections = useMemo(
    () =>
      state && code
        ? code.selectAutoOpen(code.RELEASE_NOTES, state.runningVersion, state.lastSeenVersion)
        : null,
    [state, code]
  );

  if (!state || !code || !sections || closed) return null;

  const since =
    !isPrerelease(state.runningVersion) &&
    state.lastSeenVersion &&
    state.lastSeenVersion !== code.WHATS_NEW_LEGACY
      ? state.lastSeenVersion
      : null;

  return (
    <code.WhatsNewDialog
      open
      onOpenChange={(open) => {
        if (open) return;
        setClosed(true);
        dismiss.mutate();
      }}
      mode="auto"
      sections={sections}
      runningVersion={state.runningVersion}
      sinceVersion={since}
      latestVersion={version?.latest?.version ?? null}
    />
  );
}
