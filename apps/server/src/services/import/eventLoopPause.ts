import { setImmediate } from 'node:timers/promises';

const SLICE_MS = 10;

/** Gives the event loop its turn once a slice of time is used up; null while it is not */
export function createPause(): () => Promise<void> | null {
  let sliceStart = performance.now();
  return () => {
    if (performance.now() - sliceStart < SLICE_MS) return null;
    return setImmediate().then(() => {
      sliceStart = performance.now();
    });
  };
}
