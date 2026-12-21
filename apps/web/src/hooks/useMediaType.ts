import { LIBRARY_MEDIA_TYPES, type LibraryMediaType, type MediaTypeOption } from '@tracearr/shared';
import { useEnumParam, type EnumParam } from './useEnumParam';

export type MediaTypeOptions<T extends MediaTypeOption = MediaTypeOption> = readonly [T, ...T[]];

/** Quality has no music series, and can show every type at once. */
export const QUALITY_MEDIA_TYPES = ['all', 'movie', 'show'] as const satisfies MediaTypeOptions;

/** Browse links used the plural before the type param was shared across pages. */
const LEGACY_TYPES: Partial<Record<string, MediaTypeOption>> = { shows: 'show', movies: 'movie' };

export function useMediaType(): EnumParam<LibraryMediaType>;
export function useMediaType<T extends MediaTypeOption>(
  options: MediaTypeOptions<T>,
  fallback?: T
): EnumParam<T>;
export function useMediaType(
  options: MediaTypeOptions = LIBRARY_MEDIA_TYPES,
  fallback: MediaTypeOption = options[0]
): EnumParam<MediaTypeOption> {
  return useEnumParam('type', options, fallback, { aliases: LEGACY_TYPES });
}
