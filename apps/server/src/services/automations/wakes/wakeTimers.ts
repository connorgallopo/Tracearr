import type { EngineAutomation } from '@tracearr/shared';
import { onActiveAutomationsRefill } from '../../../jobs/poller/database.js';
import { automationsLogger } from '../../../utils/logger.js';
import { isLeader } from '../../leaderLease.js';

const MAX_TIMER_MS = 2 ** 31 - 1;
/** A wake that threw retries on a fixed cadence; waiting for the next event on its stream could miss a threshold for good. */
export const WAKE_RETRY_MS = 30_000;

export interface WakeEntry<T> {
  fireAt: number;
  gen: number;
  data: T;
}

interface PendingWake<T> extends WakeEntry<T> {
  timer: ReturnType<typeof setTimeout>;
}

/** One timer per id, each stamped with a generation so a fire that outlived its timer can tell. */
export function createWakeTimers<T>(onFire: (id: string, gen: number) => void) {
  const pending = new Map<string, PendingWake<T>>();
  let generation = 0;

  function start(id: string, entry: WakeEntry<T>): ReturnType<typeof setTimeout> {
    const delay = Math.min(Math.max(0, entry.fireAt - Date.now()), MAX_TIMER_MS);
    return setTimeout(() => wake(id, entry.gen), delay);
  }

  function wake(id: string, gen: number): void {
    const entry = pending.get(id);
    if (entry?.gen !== gen) return;
    // A capped delay lands before the moment asked for; wait out the remainder.
    if (Date.now() < entry.fireAt) {
      entry.timer = start(id, entry);
      return;
    }
    onFire(id, gen);
  }

  function cancel(id: string): void {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
  }

  return {
    /** Sets or replaces the one timer for an id, capped at the longest delay a timer takes. */
    arm(id: string, fireAt: number, data: T): void {
      cancel(id);
      const entry = { fireAt, gen: ++generation, data };
      pending.set(id, { ...entry, timer: start(id, entry) });
    },
    /**
     * The entry, if this generation still owns it. It stays pending while its fire is in flight;
     * a cancel or a newer arm replaces it and the stale fire bails at its next check.
     */
    owned(id: string, gen: number): WakeEntry<T> | null {
      const entry = pending.get(id);
      return entry?.gen === gen ? entry : null;
    },
    cancel,
    clear(): void {
      for (const id of Array.from(pending.keys())) cancel(id);
    },
    size(): number {
      return pending.size;
    },
  };
}

/** Rehydrates when the part of the active rules a wake depends on changes, on the leader. */
export function onWakeRulesChange(
  fingerprint: (rules: EngineAutomation[]) => string,
  rehydrate: () => Promise<void>,
  failure: string
): void {
  let last: string | null = null;
  onActiveAutomationsRefill((rules) => {
    const fp = fingerprint(rules);
    if (fp === last) return;
    // The first fill is a baseline, not a change; startProducers already rehydrates.
    const baseline = last === null;
    last = fp;
    if (baseline || !isLeader()) return;
    void rehydrate().catch((error: unknown) => {
      automationsLogger.error(failure, { error });
    });
  });
}
