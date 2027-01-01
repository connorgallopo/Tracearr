import { useCallback } from 'react';
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type {
  MapDetail,
  MapDetailStatus,
  SettingsResponse,
  StorageWarning,
  DatabaseMoveNotice,
} from '@tracearr/shared';
import { toast } from 'sonner';
import { api, type SettingsUpdate } from '@/lib/api';

// API Key queries and mutations
export function useApiKey() {
  return useQuery({
    queryKey: ['apiKey'],
    queryFn: api.settings.getApiKey,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

export function useRegenerateApiKey() {
  const { t } = useTranslation('notifications');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: api.settings.regenerateApiKey,
    onSuccess: (data) => {
      queryClient.setQueryData(['apiKey'], data);
      toast.success(t('toast.success.apiKeyGenerated.title'), {
        description: t('toast.success.apiKeyGenerated.message'),
      });
    },
    onError: (err) => {
      toast.error(t('toast.error.apiKeyGenerateFailed'), { description: err.message });
    },
  });
}

const SETTINGS_KEY = ['settings'];
const UPDATE_KEY = ['settings', 'update'];

function withUpdate(settings: SettingsResponse, update: SettingsUpdate): SettingsResponse {
  return {
    ...settings,
    ...update,
    loginMethods: { ...settings.loginMethods, ...update.loginMethods },
  };
}

/**
 * The query cache holds only what the server confirmed. Saves on their way are laid over it, so one
 * that fails takes back its own settings and nothing else.
 *
 * GET /settings is owner only; other viewers pass `enabled: false` rather than collect 403s.
 */
export function useSettings(options: { enabled?: boolean } = {}) {
  const saving = useMutationState({
    filters: { mutationKey: UPDATE_KEY, status: 'pending' },
    select: (mutation) => mutation.state.variables as SettingsUpdate,
  });
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: api.settings.get,
    enabled: options.enabled ?? true,
    staleTime: 1000 * 60 * 5, // 5 minutes
    select: useCallback(
      (confirmed: SettingsResponse) => saving.reduce(withUpdate, confirmed),
      [saving]
    ),
  });
}

/** What `useSettings` shows at this moment, for code that runs outside a render. */
export function currentSettings(queryClient: QueryClient): SettingsResponse | undefined {
  const confirmed = queryClient.getQueryData<SettingsResponse>(SETTINGS_KEY);
  return (
    confirmed &&
    queryClient
      .getMutationCache()
      .findAll({ mutationKey: UPDATE_KEY, status: 'pending' })
      .reduce(
        (settings, mutation) => withUpdate(settings, mutation.state.variables as SettingsUpdate),
        confirmed
      )
  );
}

export function useImageCacheStatus() {
  return useQuery({
    queryKey: ['settings', 'image-cache'],
    queryFn: api.settings.getImageCache,
    staleTime: 60_000,
  });
}

const MAP_DETAIL_KEY = ['settings', 'map-detail'];

/** Follows a download closely, a failed one now and then, and nothing once `wanted` is in use. */
export function useMapDetailStatus(wanted: MapDetail | undefined) {
  return useQuery({
    queryKey: MAP_DETAIL_KEY,
    queryFn: api.settings.getMapDetail,
    refetchInterval: ({ state: { data } }) => {
      if (!data || wanted !== 'full' || data.inUse === 'full' || data.inUse === 'custom') {
        return false;
      }
      return data.error && !data.downloading ? 30_000 : 2000;
    },
  });
}

export function useRetryMapDownload() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: api.settings.retryMap,
    // The try starts right after the answer; polling takes over from here
    onSuccess: () => {
      queryClient.setQueryData<MapDetailStatus>(
        MAP_DETAIL_KEY,
        (old) => old && { ...old, downloading: true }
      );
    },
    onError: (err) => toast.error(err.message),
  });
}

/** These answers only change with a restart of the server, which the reconnect marks. */
const ONCE_PER_BOOT = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: 'always',
} as const;

export function useStorageWarning() {
  return useQuery({
    queryKey: ['storage-warning'],
    queryFn: api.settings.getStorageWarning,
    ...ONCE_PER_BOOT,
  });
}

export function useDismissStorageWarning() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: api.settings.dismissStorageWarning,
    onSuccess: () => {
      queryClient.setQueryData<StorageWarning>(
        ['storage-warning'],
        (old) => old && { ...old, dismissed: true }
      );
    },
  });
}

export function useDatabaseMove() {
  return useQuery({
    queryKey: ['database-move'],
    queryFn: api.settings.getDatabaseMove,
    ...ONCE_PER_BOOT,
  });
}

export function useDismissDatabaseMove() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: api.settings.dismissDatabaseMove,
    onSuccess: () => {
      queryClient.setQueryData<DatabaseMoveNotice>(
        ['database-move'],
        (old) => old && { ...old, dismissed: true }
      );
    },
  });
}

interface UpdateSettingsOptions {
  silent?: boolean;
  /** Saves of the same scope run one after the other, also after the page is left. */
  scope?: keyof SettingsUpdate;
  /**
   * Fail when no answer came by then. Left out where the server does more than store the value:
   * turning a way to sign in off signs people out before it answers.
   */
  giveUpAfterMs?: number;
}

export function useUpdateSettings({
  silent = false,
  scope,
  giveUpAfterMs,
}: UpdateSettingsOptions = {}) {
  const { t } = useTranslation(['notifications', 'common']);
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: UPDATE_KEY,
    ...(scope && { scope: { id: `settings:${scope}` } }),
    mutationFn: (update: SettingsUpdate) => {
      if (giveUpAfterMs === undefined) return api.settings.update(update);
      return new Promise<SettingsResponse>((resolve, reject) => {
        let gaveUp = false;
        const timer = setTimeout(() => {
          gaveUp = true;
          reject(new Error(t('common:errors.connectionFailed')));
        }, giveUpAfterMs);
        api.settings
          .update(update)
          .then((saved) => {
            // Too late to report, but the server has it now
            if (gaveUp) void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
            resolve(saved);
          }, reject)
          .finally(() => clearTimeout(timer));
      });
    },
    onError: (err) => {
      if (!silent) {
        toast.error(t('toast.error.settingsUpdateFailed'), { description: err.message });
      }
    },
    onSuccess: (saved, update) => {
      // Only what was sent: another save may have been answered since the server put this together
      queryClient.setQueryData<SettingsResponse>(SETTINGS_KEY, (confirmed) => {
        if (!confirmed) return confirmed;
        const answered = Object.keys(update).filter((key) => key in (saved ?? {}));
        return {
          ...withUpdate(confirmed, update),
          ...Object.fromEntries(answered.map((key) => [key, saved[key as keyof SettingsUpdate]])),
        };
      });
      void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
      if (!silent) {
        toast.success(t('toast.success.settingsUpdated.title'), {
          description: t('toast.success.settingsUpdated.message'),
        });
      }
    },
  });
}
