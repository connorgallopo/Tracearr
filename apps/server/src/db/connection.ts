/** A connection that dies without a word is noticed within half a minute, not waited on for good. */
export const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };
