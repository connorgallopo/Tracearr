import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { PEOPLE_RANKS, type PeopleRank } from '@tracearr/shared';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useIsNarrow } from '@/hooks/useIsNarrow';

const RANK_LABEL_KEYS = {
  plays: 'common:labels.plays',
  hours: 'statsUsers.rank.hours',
  data: 'common:labels.data',
  transcodes: 'statsUsers.rank.transcodes',
  requests: 'statsUsers.rank.requests',
  lastSeen: 'statsUsers.rank.lastSeen',
} as const satisfies Record<PeopleRank, string>;

/** Up to this many pixels the buttons, in the longer languages too, may not fit. */
const WIDEST_LIST = 640;

interface RankBySwitchProps {
  ranks?: readonly PeopleRank[];
  value: PeopleRank;
  onChange: (rank: PeopleRank) => void;
}

/** What to rank people by: buttons where all of them fit beside each other, a list elsewhere. */
export function RankBySwitch({ ranks = PEOPLE_RANKS, value, onChange }: RankBySwitchProps) {
  const { t } = useTranslation(['pages', 'common']);
  const room = useRef<HTMLDivElement>(null);
  const asList = useIsNarrow(room, WIDEST_LIST);
  const pick = (next: string) => {
    const rank = ranks.find((candidate) => candidate === next);
    if (rank) onChange(rank);
  };

  return (
    <div ref={room} className="flex min-w-44 grow basis-0 justify-end">
      {asList ? (
        <Select value={value} onValueChange={pick}>
          <SelectTrigger aria-label={t('statsUsers.rankBy')} className="w-full max-md:h-11!">
            <span className="flex gap-1.5">
              <span className="text-muted-foreground">{t('statsUsers.rankBy')}</span>
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            {ranks.map((rank) => (
              <SelectItem key={rank} value={rank}>
                {t(RANK_LABEL_KEYS[rank])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={value}
          onValueChange={pick}
          aria-label={t('statsUsers.rankBy')}
        >
          {ranks.map((rank) => (
            <ToggleGroupItem key={rank} value={rank}>
              {t(RANK_LABEL_KEYS[rank])}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
    </div>
  );
}
