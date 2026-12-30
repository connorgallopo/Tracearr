import { useEffect, useRef, useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  assertNever,
  type JellystatBackupSummary,
  type JellystatFileProblem,
} from '@tracearr/shared';
import { api, ApiError } from '@/lib/api';

interface Choices {
  /** The server of the file to import; unset takes the one that matches the picked server */
  sourceServerId?: string;
  movedServer: boolean;
}

const FILE_PROBLEMS: readonly unknown[] = [
  'streamystats',
  'notJellystat',
  'unreadable',
] satisfies JellystatFileProblem[];

/** Something in front of Tracearr answered the upload, a sign-in page for example */
class ForeignAnswerError extends Error {}

function uploadErrorMessage(error: unknown, t: TFunction<'settings'>): string {
  if (error instanceof ForeignAnswerError) return t('import.backup.foreignAnswer');
  if (error instanceof TypeError) return t('import.backup.connectionLost');
  // The size was checked before the upload, so a 413 comes from something in front of Tracearr
  if (error instanceof ApiError && error.status === 413) return t('import.backup.proxyLimit');
  return t('import.backup.uploadFailed', {
    reason: error instanceof Error ? error.message : t('import.importFailed'),
  });
}

const isUploadGone = (error: unknown) => error instanceof ApiError && error.status === 404;

export function jellystatFileProblem(error: unknown): JellystatFileProblem | undefined {
  const problem = error instanceof ApiError ? error.body.problem : undefined;
  return FILE_PROBLEMS.includes(problem) ? (problem as JellystatFileProblem) : undefined;
}

export function fileProblemMessage(
  problem: JellystatFileProblem,
  t: TFunction<'settings'>
): string {
  switch (problem) {
    case 'streamystats':
      return t('import.backup.streamystats');
    case 'notJellystat':
      return t('import.backup.notJellystat');
    case 'unreadable':
      return t('import.backup.unreadable');
    default:
      return assertNever(problem);
  }
}

/** Whether an import would bring in anything, given what the owner chose. */
export function hasPlaysToImport(summary: JellystatBackupSummary, movedServer: boolean): boolean {
  if (summary.kind === 'jellystat1' && summary.fromAnotherServer && !movedServer) return false;
  return summary.plays > summary.playsAfterServerAdded;
}

/**
 * A Jellystat backup before its import: the upload, what the server found in the file, and the
 * choices that decide what comes in.
 */
export function useJellystatBackup(serverId: string) {
  const { t } = useTranslation('settings');
  const [file, setFile] = useState<File | null>(null);
  const [percent, setPercent] = useState(0);
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<(Choices & { key: string }) | null>(null);
  const [lastLook, setLastLook] = useState<{ key: string; summary: JellystatBackupSummary }>();
  const uploading = useRef<AbortController | null>(null);

  useEffect(() => () => uploading.current?.abort(), []);

  const clear = () => {
    uploading.current?.abort();
    uploading.current = null;
    setFile(null);
    setPercent(0);
    setUploadId(null);
    setError(null);
  };

  // One that stays behind is swept by the server
  const discard = (id: string) => {
    void api.import.jellystat.deleteUpload(id).catch(() => {});
  };

  const upload = async (next: File) => {
    clear();
    const controller = new AbortController();
    uploading.current = controller;
    setFile(next);
    try {
      const answer = await api.import.jellystat.upload(next, {
        signal: controller.signal,
        onProgress: setPercent,
      });
      const id = (answer as Partial<typeof answer> | undefined)?.uploadId;
      if (controller.signal.aborted) {
        if (id) discard(id);
        return;
      }
      if (!id) throw new ForeignAnswerError();
      setUploadId(id);
    } catch (err) {
      if (controller.signal.aborted) return;
      clear();
      setError(uploadErrorMessage(err, t));
    }
  };

  const remove = () => {
    if (uploadId) discard(uploadId);
    clear();
  };

  const key = `${uploadId}/${serverId}`;
  const { sourceServerId, movedServer }: Choices =
    chosen?.key === key ? chosen : { movedServer: false };

  const look = useQuery({
    queryKey: ['jellystatBackup', key, sourceServerId, movedServer],
    queryFn:
      uploadId && serverId
        ? () => api.import.jellystat.getUpload(uploadId, { serverId, sourceServerId, movedServer })
        : skipToken,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  if (look.data && look.data !== lastLook?.summary) setLastLook({ key, summary: look.data });

  const start = async (options: { enrichMedia: boolean; updateStreamDetails: boolean }) => {
    if (!uploadId || !look.data) return;
    const started = uploading.current;
    // Another file may have been picked for another server by the time the answer is there
    const letGo = () => {
      if (uploading.current === started) clear();
    };
    try {
      await api.import.jellystat.start({
        uploadId,
        serverId,
        // As the server settled it, so the import takes the plays the summary counted
        sourceServerId: look.data.sourceServerId ?? undefined,
        movedServer,
        ...options,
      });
      letGo();
    } catch (err) {
      const problem = jellystatFileProblem(err);
      if (problem) throw new Error(fileProblemMessage(problem, t));
      if (!isUploadGone(err)) throw err;
      letGo();
      throw new Error(t('import.backup.uploadMissing'));
    }
  };

  const isGone = isUploadGone(look.error);

  return {
    /** Null once the server no longer has it, so the page asks for it again */
    file: isGone ? null : file,
    /** Percent sent while the upload runs, else null */
    uploadPercent: file && !uploadId ? percent : null,
    isUploaded: uploadId !== null && !isGone,
    error: error ?? (isGone ? t('import.backup.uploadMissing') : null),
    upload,
    remove,
    reject: setError,
    look,
    /** What the last look found; `look.data` is empty until the current choices have their own */
    summary: look.data ?? (lastLook?.key === key ? lastLook.summary : undefined),
    sourceServerId,
    movedServer,
    chooseSourceServer: (id: string) => setChosen({ key, sourceServerId: id, movedServer: false }),
    setMovedServer: (moved: boolean) => setChosen({ key, sourceServerId, movedServer: moved }),
    start,
    canStart: look.data !== undefined && hasPlaysToImport(look.data, movedServer),
  };
}

export type JellystatBackup = ReturnType<typeof useJellystatBackup>;
