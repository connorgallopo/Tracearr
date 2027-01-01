/**
 * Driver-level Postgres error inspection, for code that answers an error by its kind.
 */

/** drizzle wraps the driver error, so the code can sit one level down. */
function hasCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { code?: unknown; cause?: { code?: unknown } };
  return err.code === code || err.cause?.code === code;
}

/** Postgres unique_violation. */
export function isUniqueViolation(error: unknown): boolean {
  return hasCode(error, '23505');
}

/** Postgres serialization_failure: a SERIALIZABLE transaction met another one and has to run again. */
export function isSerializationFailure(error: unknown): boolean {
  return hasCode(error, '40001');
}
