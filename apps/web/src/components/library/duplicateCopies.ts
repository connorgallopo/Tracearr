import {
  formatMediaTech,
  normalizeResolutionLabel,
  resolutionTierRank,
  type DuplicateGroup,
  type DuplicateItem,
  type DuplicateItemVersion,
} from '@tracearr/shared';
import { RESOLUTION_COLORS } from '@/lib/resolutionColors';

/** One file of a group, with the item it belongs to. */
export interface DuplicateCopy {
  item: DuplicateItem;
  file: DuplicateItemVersion;
}

const tierOf = ({ file }: DuplicateCopy) => resolutionTierRank(file.resolution) ?? 0;

/** The copies without those that are one file listed again, such as on another server. */
export const distinctCopies = (copies: DuplicateCopy[]) =>
  copies.filter(({ file }) => !file.isMirror);

/** Whether a file is one of a duplicate's copies, and not a 4K file or another edition beside them. */
export const isCounted = (group: DuplicateGroup, { file }: DuplicateCopy) =>
  group.kind !== 'duplicate' || file.isCounted !== false;

/**
 * Every file of a group, the best resolution first and the larger before the smaller. Those that
 * do not count as copies come last.
 */
export function copiesOf(group: DuplicateGroup): DuplicateCopy[] {
  return group.items
    .flatMap((item) => item.versions.map((file) => ({ item, file })))
    .sort(
      (a, b) =>
        Number(isCounted(group, b)) - Number(isCounted(group, a)) ||
        tierOf(b) - tierOf(a) ||
        (b.file.fileSize ?? 0) - (a.file.fileSize ?? 0)
    );
}

/** The color of the file's resolution; a file without one keeps the accent. */
export function resolutionColor({ file }: DuplicateCopy): string | undefined {
  const tier = normalizeResolutionLabel(file.resolution);
  return tier ? RESOLUTION_COLORS[tier] : undefined;
}

/** What names a file in a list: its resolution, or the audio codec of a track. */
export function qualityOf({ item, file }: DuplicateCopy): string {
  return formatMediaTech(item.mediaType === 'track' ? file.audioCodec : file.resolution);
}
