/** Max length for codec fields in the database (varchar(50)) */
const CODEC_MAX_LENGTH = 50;

/**
 * Sanitize codec for database storage.
 * Returns null if the value is missing or exceeds the field length constraint.
 * This prevents storing truncated garbage data from malformed API responses.
 */
export function sanitizeCodec(codec: string | null | undefined): string | null {
  if (!codec || codec.length > CODEC_MAX_LENGTH) return null;
  return codec.toUpperCase();
}

/** Atmos is never in the codec: Plex and Jellyfin put it in the stream profile, Emby only in the stream title. */
export function isAtmos(...labels: Array<string | null | undefined>): boolean {
  return labels.some((l) => l?.toLowerCase().includes('atmos'));
}
