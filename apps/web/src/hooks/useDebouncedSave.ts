import { useState, useEffect, useRef, useCallback } from 'react';
import type { Settings } from '@tracearr/shared';
import { useQueryClient } from '@tanstack/react-query';
import { currentSettings, useUpdateSettings } from './queries/useSettings';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/** Longer debounce delay for typed inputs (text, number, textarea, secret) */
export const TEXT_INPUT_DELAY = 1000;

const GIVE_UP_AFTER_MS = 15_000;

interface UseDebouncedSaveOptions<K extends keyof Settings = keyof Settings> {
  delay?: number;
  /** Transform the value before saving (e.g. clamping). Runs when the debounce fires, not on every keystroke. */
  transform?: (value: Settings[K]) => Settings[K];
}

/**
 * Hook for debounced auto-saving of settings fields.
 * Saves automatically after the specified delay (default 500ms) of inactivity.
 * A value that fails to save stays in the field and is not sent again until it changes or
 * `retry` is called, so every field has to show `errorMessage` and offer `retry`.
 * Saves of one setting run in order, also when the page is left in the meantime.
 */
export function useDebouncedSave<K extends keyof Settings>(
  key: K,
  serverValue: Settings[K] | undefined,
  { delay = 500, transform }: UseDebouncedSaveOptions<K> = {}
) {
  const [value, setShownValue] = useState<Settings[K] | undefined>(serverValue);
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { mutate } = useUpdateSettings({
    silent: true,
    scope: key,
    giveUpAfterMs: GIVE_UP_AFTER_MS,
  });
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef<Settings[K] | undefined>(serverValue);
  /** The field holds something the server has not confirmed. */
  const unsavedRef = useRef(false);
  const isSavingRef = useRef(false);
  const saveRef = useRef<() => void>(() => undefined);

  const show = useCallback((next: Settings[K] | undefined) => {
    valueRef.current = next;
    setShownValue(next);
  }, []);

  const clearTimer = (ref: typeof timeoutRef) => {
    if (ref.current) clearTimeout(ref.current);
    ref.current = null;
  };

  const settle = useCallback((next: 'idle' | 'saved') => {
    unsavedRef.current = false;
    setErrorMessage(null);
    setStatus(next);
  }, []);

  const save = () => {
    clearTimer(timeoutRef);
    const sent = transform
      ? (transform(valueRef.current as Settings[K]) as Settings[K] | undefined)
      : valueRef.current;
    if (sent !== valueRef.current) show(sent);

    const current = currentSettings(queryClient);
    if (current && sent === current[key]) {
      // Stored, or on its way, and then its answer settles the field
      if (!isSavingRef.current) settle('idle');
      return;
    }

    isSavingRef.current = true;
    unsavedRef.current = true;
    clearTimer(statusTimeoutRef);
    setErrorMessage(null);
    setStatus('saving');
    // Only the last call gets its answer here, and only that one matters to the field
    mutate(
      { [key]: sent ?? null },
      {
        onSuccess: () => {
          isSavingRef.current = false;
          if (valueRef.current !== sent) {
            setStatus('idle');
            return;
          }
          settle('saved');
          statusTimeoutRef.current = setTimeout(() => setStatus('idle'), 2000);
        },
        onError: (err) => {
          isSavingRef.current = false;
          if (valueRef.current !== sent) {
            setStatus('idle');
            return;
          }
          setErrorMessage(err.message || 'Failed to save');
          setStatus('error');
        },
      }
    );
  };

  useEffect(() => {
    saveRef.current = save;
  });

  // Sync with server value when it changes externally, unless the field holds an unsaved one
  useEffect(() => {
    if (serverValue === undefined) return;
    if (!unsavedRef.current) show(serverValue);
    // A save that was given up on arrived after all
    else if (status === 'error' && serverValue === valueRef.current) settle('idle');
  }, [serverValue, status, show, settle]);

  // Cleanup all timeouts on unmount
  useEffect(
    () => () => {
      clearTimer(timeoutRef);
      clearTimer(statusTimeoutRef);
    },
    []
  );

  const setValue = useCallback(
    (next: Settings[K] | undefined) => {
      if (next === valueRef.current) return;
      show(next);
      unsavedRef.current = true;
      setErrorMessage(null);
      setStatus((current) => (current === 'error' ? 'idle' : current));
      clearTimer(timeoutRef);
      timeoutRef.current = setTimeout(() => saveRef.current(), delay);
    },
    [delay, show]
  );

  // Force immediate save (useful for programmatic changes like "Detect" button)
  const saveNow = useCallback(() => saveRef.current(), []);

  const reset = useCallback(() => {
    clearTimer(timeoutRef);
    show(serverValue);
    settle('idle');
  }, [serverValue, show, settle]);

  return {
    value: value ?? ('' as Settings[K]),
    setValue,
    status,
    errorMessage,
    saveNow,
    reset,
    retry: saveNow,
  };
}
