import { useLayoutEffect, useState, type RefObject } from 'react';
import { observeWidth } from './useElementWidth';

// Not a Highcharts `responsive` rule: while one is active, options resent on a
// poll lay the y-axis ticks out for the wrong plot height, and the scale flips
// until the next redraw
export function useIsNarrow(ref: RefObject<HTMLElement | null>, maxWidth = 400): boolean {
  const [narrow, setNarrow] = useState(false);

  // Layout effect: a card that starts narrow must never paint the wide chart
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeWidth(element, (width) => {
      if (width > 0) setNarrow(width <= maxWidth);
    });
  }, [ref, maxWidth]);

  return narrow;
}
