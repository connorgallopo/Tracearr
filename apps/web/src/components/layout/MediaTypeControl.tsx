import { useTranslation } from 'react-i18next';
import type { MediaTypeOption } from '@tracearr/shared';
import { EnumToggle } from '@/components/ui/enum-toggle';

const LABEL_KEYS = {
  all: 'pages:library.quality.all',
  movie: 'common:media.movie_plural',
  show: 'common:media.tvShows',
  artist: 'common:media.artist_plural',
} as const satisfies Record<MediaTypeOption, string>;

interface MediaTypeControlProps<T extends MediaTypeOption> {
  value: T;
  onChange: (value: T) => void;
  options: readonly T[];
}

export function MediaTypeControl<T extends MediaTypeOption>({
  value,
  onChange,
  options,
}: MediaTypeControlProps<T>) {
  const { t } = useTranslation(['common', 'pages']);

  return (
    <EnumToggle
      value={value}
      onChange={onChange}
      options={options}
      labelOf={(option) => t(LABEL_KEYS[option])}
      ariaLabel={t('common:labels.type')}
    />
  );
}
