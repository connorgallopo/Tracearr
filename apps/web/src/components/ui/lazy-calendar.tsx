import { useTranslation } from 'react-i18next';
import type { PropsBase, PropsRange } from 'react-day-picker';
import { claimChunkError } from '@/lib/chunkErrors';
import { lazyPart } from '@/lib/lazyPart';

const load = () => import('@/components/ui/calendar').then((m) => m.Calendar);
const CalendarPart = lazyPart<PropsBase & PropsRange>(load);

// The calendar asks again when it opens, and that is where a failure is shown
const fetchAhead = () => void load().catch(claimChunkError);

/** For the button that opens the calendar, so its code is there by the time of the click. */
export const calendarTriggerProps = { onPointerEnter: fetchAhead, onFocus: fetchAhead };

/** The calendar of a closed popover. Its code is fetched when somebody is about to open it. */
export function LazyCalendar({ numberOfMonths = 1, ...props }: PropsBase & PropsRange) {
  const { t } = useTranslation('common');
  return (
    <CalendarPart
      {...props}
      numberOfMonths={numberOfMonths}
      label={t('periods.timeRange')}
      // A month of five weeks, the most common length. Two stand side by side from md on.
      boxClassName={
        numberOfMonths > 1 ? 'h-[572px] w-[248px] md:h-[290px] md:w-[488px]' : 'h-[290px] w-[248px]'
      }
    />
  );
}
