/**
 * A lock key that holds its owner's id. Renewing and releasing compare it first, so whoever lost
 * the lock cannot touch the one that has it now. KEYS[1] is the key and ARGV[1] the id.
 */

/** ARGV[2] is the new time to live in ms. Answers 0 when the lock is someone else's. */
export const RENEW_LEASE = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('pexpire', KEYS[1], ARGV[2])
  end
  return 0
`;

export const RELEASE_LEASE = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
  end
  return 0
`;
