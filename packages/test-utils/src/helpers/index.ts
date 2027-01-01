/**
 * Test helper utilities
 *
 * @module @tracearr/test-utils/helpers
 */

// Time manipulation helpers
export {
  relativeDate,
  time,
  timestamp,
  todayAt,
  dateAt,
  duration,
  parseDuration,
  formatDuration,
  dateDiff,
  isWithinRange,
  dateSequence,
  mockTime,
} from './time.js';

// Wait and polling helpers
export {
  wait,
  nextTick,
  nextLoop,
  flushPromises,
  waitFor,
  waitForValue,
  waitForResult,
  waitForLength,
  waitForNoThrow,
  retry,
  withTimeout,
  concurrent,
  measureTime,
  assertFastEnough,
  type WaitForOptions,
  type RetryOptions,
} from './wait.js';
