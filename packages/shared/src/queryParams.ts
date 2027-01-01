/**
 * What query parameters take. Kept apart from their schemas, so that a page of the web app
 * that only offers the values does not load zod.
 */

export const USER_SORT_FIELDS = [
  'username',
  'trustScore',
  'joinedAt',
  'lastActivityAt',
  'role',
  'pendingViolations',
] as const;

export const VIOLATION_SORT_FIELDS = ['createdAt', 'severity', 'user', 'rule'] as const;

export const BANDWIDTH_PEAK_STREAMS = ['remote', 'all'] as const;

export const PEOPLE_RANKS = [
  'plays',
  'hours',
  'data',
  'transcodes',
  'requests',
  'lastSeen',
] as const;

export const LIBRARY_MEDIA_TYPES = ['movie', 'show', 'artist'] as const;

/** Free text values as one comma separated param, their own commas escaped. */
export function joinListParam(values: string[]): string {
  return values
    .map((value) => value.replace(/[%,]/g, (char) => encodeURIComponent(char)))
    .join(',');
}

/** The values joinListParam joined. Text nobody escaped stays as it is. */
export function splitListParam(param: string): string[] {
  return param
    .split(',')
    .filter(Boolean)
    .map((value) => value.replace(/%2C|%25/g, (escaped) => decodeURIComponent(escaped)));
}
