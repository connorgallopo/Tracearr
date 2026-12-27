import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { Map as MLMap } from 'maplibre-gl';

const LEGEND_OFFSET = 8;

/**
 * Keeps the part of the map under the legend free when the camera fits or eases to points. `shown`
 * is what the legend lists, and undefined without a legend. A layout effect, since a change of the
 * padding stops a camera on its way to points that arrived in the same render.
 */
export function useLegendRoom(
  map: MLMap | null,
  legendRef: RefObject<HTMLElement | null>,
  shown: readonly unknown[] | undefined
): void {
  const applied = useRef<{ map: MLMap | null; top: number }>({ map: null, top: 0 });

  useLayoutEffect(() => {
    if (!map) return;
    const legend = shown ? legendRef.current : null;
    const top = legend ? legend.offsetHeight + LEGEND_OFFSET : 0;
    const before = applied.current.map === map ? applied.current.top : 0;
    applied.current = { map, top };
    if (top !== before) map.setPadding({ top, right: 0, bottom: 0, left: 0 });
  }, [map, legendRef, shown]);
}
