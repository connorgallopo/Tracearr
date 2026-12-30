/**
 * Import Utilities
 *
 * Shared modules for session import operations.
 * Used by Tautulli and Jellystat importers.
 */

// Deduplication
export {
  type ExistingSession,
  type TimeBounds,
  queryExistingByExternalIds,
  queryExistingByTimeKeys,
  createTimeKey,
} from './deduplication.js';

// User Mapping
export {
  createUserMapping,
  syncImportUsers,
  lookupUser,
  type DepartedAccounts,
  accountIdSpelling,
  accountsByUsername,
  departedAccounts,
  formatDepartedAccounts,
  formatHeldBackAccounts,
  type SkippedUser,
  createSkippedUserTracker,
} from './userMapping.js';

// Batch Processing
export {
  type NewSession,
  type SessionUpdate,
  type InsertBatchOptions,
  type UpdateBatchOptions,
  flushInsertBatch,
  flushUpdateBatch,
  createInsertBatchCollector,
  createUpdateBatchCollector,
} from './batchProcessor.js';
export { storedSessionRowById } from '../../db/sessions/row.js';

// Progress Tracking
export {
  type ProgressTrackerConfig,
  createProgressTracker,
  createSimpleProgressPublisher,
} from './progressTracker.js';

// Media Enrichment
export {
  type MediaEnrichment,
  type MediaServerClientWithItems,
  fetchMediaEnrichment,
} from './mediaEnrichment.js';

// Tracking Cutoff
export { getServerTrackingStart } from './trackingCutoff.js';

// Runtime Bound
export { RUNTIME_SLACK_MS, exceedsRuntime, nonNegativeSeconds } from './runtimeBound.js';
