/**
 * Tells a failure that may be gone on the next try from one that the same data would cause again.
 *
 * A failure is final only on proof that a step on the data went wrong: PostgreSQL answered and says
 * so, the code met a value it cannot work with, or a step calls it final itself. Everything else may
 * pass, a failure nobody thought of included. Trying again a few times costs minutes, while a wrong
 * 'final' costs the owner a good restore.
 */

/** PostgreSQL's own codes, which no error of the operating system looks like. */
const SQLSTATE = /^(\d\d|F0|HV|P0|TS|XX)[0-9A-Z]{3}$/;

/**
 * What PostgreSQL answers when the server, the sign-in or another session is the reason: connection,
 * sign-in, no such database, resources but for a full disk, serialization, objects in use, shutdown
 * or startup, canceled, disk errors, and the internal errors it gives when two sessions change one
 * catalog row.
 */
const PASSING_SQLSTATE =
  /^(08...|28...|3D000|25006|53[2-9]..|55006|55P03|40...|57P0[1235]|57014|58000|58030|XX000)$/;

/** Redis is there and not ready to work yet. Any other reply of its own refuses the command. */
const REDIS_NOT_READY =
  /^(LOADING|READONLY|MASTERDOWN|CLUSTERDOWN|TRYAGAIN|BUSY|NOAUTH|WRONGPASS)\b/;

/** For a failure that is known to have another reason than the data. */
export class PassingFailure extends Error {}

/** For a failure of a step on the data that nothing else gives away as one. */
export class FinalFailure extends Error {}

/** An error, what caused it, and what caused that. */
function chainOf(error: unknown): Error[] {
  if (!(error instanceof Error)) return [];
  const inner = error instanceof AggregateError ? (error.errors as unknown[]) : [];
  return [error, ...[...inner, error.cause].flatMap(chainOf)];
}

function codeOf(error: Error): string {
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : '';
}

const isValueError = (error: Error) =>
  error instanceof TypeError ||
  error instanceof RangeError ||
  error instanceof ReferenceError ||
  error instanceof SyntaxError ||
  error.name === 'ZodError';

export function mayPass(error: unknown): boolean {
  const chain = chainOf(error);
  // A refused fetch is a TypeError, so what is known to pass goes first
  const passes = chain.some((err) => {
    const code = codeOf(err);
    const fromSystem = code !== '' && 'syscall' in err;
    // What fetch gives its connection errors
    const fromFetch = code.startsWith('UND_ERR_');
    return err instanceof PassingFailure || fromSystem || fromFetch || PASSING_SQLSTATE.test(code);
  });
  if (passes) return true;
  if (chain.length === 0) return false;
  return !chain.some(
    (err) => err instanceof FinalFailure || SQLSTATE.test(codeOf(err)) || isValueError(err)
  );
}

/** Redis answered that it will not do this, and will say the same next time. */
export function refusedByRedis(error: unknown): boolean {
  return chainOf(error).some(
    (err) => err.name === 'ReplyError' && !REDIS_NOT_READY.test(err.message)
  );
}
