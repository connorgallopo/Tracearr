import { mercatorAt, TILE_PX } from './areas';
import { withoutFarTails, type FitPoint } from './autoFitBounds';

export interface MapRoom {
  width: number;
  height: number;
  /** Height at the top that the legend takes. */
  top: number;
  minZoom: number;
  maxZoom: number;
}

/** Room for a circle on each side, and on the right and below also for the buttons and the credit. */
const PADDING = { x: { before: 50, after: 90 }, y: { before: 50, after: 60 } };

interface Spot {
  x: number;
  y: number;
  weight: number;
}

function span(spots: Spot[], axis: 'x' | 'y') {
  const at = spots.map((spot) => spot[axis]);
  const min = Math.min(...at);
  return { min, size: Math.max(...at) - min };
}

/** Every spot if a stretch of this length holds them all, else those of the heaviest stretch. */
function heaviestStretch(spots: Spot[], axis: 'x' | 'y', length: number): Spot[] {
  if (span(spots, axis).size <= length) return spots;
  const sorted = [...spots].sort((a, b) => a[axis] - b[axis]);
  // East and west meet, so a stretch may go on into the next copy of the world
  const line =
    axis === 'x' ? [...sorted, ...sorted.map((s) => ({ ...s, x: s.x + TILE_PX }))] : sorted;
  let best: Spot[] = [];
  let bestWeight = 0;
  let weight = 0;
  let end = 0;
  for (const [start, spot] of line.entries()) {
    for (let next = line[end]; next && next[axis] - spot[axis] <= length; next = line[++end]) {
      weight += next.weight;
    }
    if (weight > bestWeight) {
      bestWeight = weight;
      best = line.slice(start, end);
    }
    weight -= spot.weight;
  }
  return best;
}

/** Pixels between the start of the room and the first spot. */
function marginBefore(spare: number, { before, after }: { before: number; after: number }) {
  const extra = spare - before - after;
  return extra >= 0 ? before + extra / 2 : (spare * before) / (before + after);
}

/**
 * The camera that shows the points with room around them. Where the map cannot zoom out far enough
 * for that, the points take the room first, and where even that is not enough, the busiest stretch
 * of the world is shown.
 */
export function fitCamera(
  points: FitPoint[],
  { width, height, top, minZoom, maxZoom }: MapRoom
): { center: [lon: number, lat: number]; zoom: number } | null {
  let free = top;
  const room = { x: width, y: height - free };
  if (points.length === 0 || room.x <= 0 || room.y <= 0) return null;

  const project = mercatorAt(0);
  let spots = withoutFarTails(points).map(([lon, lat, weight = 1]) => ({
    ...project(lon, lat),
    weight,
  }));

  // MapLibre zooms in until the world fills the height below the legend. Filling all of it leaves
  // no empty strip beside the legend, and is only worth it while every place stays in view.
  const filling = (pixels: number) => Math.max(minZoom, Math.log2(pixels / TILE_PX));
  const fitsFilled = span(spots, 'x').size * 2 ** filling(height) <= room.x;
  const lowest = filling(fitsFilled ? height : room.y);

  spots = heaviestStretch(spots, 'x', room.x / 2 ** lowest);
  if (span(spots, 'y').size > room.y / 2 ** lowest) {
    // The legend covers one corner, so places beside it are better than places out of view
    free = Math.max(0, height - TILE_PX * 2 ** lowest);
    room.y = height - free;
  }
  spots = heaviestStretch(spots, 'y', room.y / 2 ** lowest);

  const box = { x: span(spots, 'x'), y: span(spots, 'y') };
  const fitting = (axis: 'x' | 'y') => {
    const { before, after } = PADDING[axis];
    const available = Math.max(room[axis] / 2, room[axis] - before - after);
    return Math.log2(available / box[axis].size);
  };
  const zoom = Math.max(lowest, Math.min(maxZoom, fitting('x'), fitting('y')));
  const scale = 2 ** zoom;

  const start = (axis: 'x' | 'y') =>
    box[axis].min * scale - marginBefore(room[axis] - box[axis].size * scale, PADDING[axis]);
  // The world ends at the top, and under the legend that would show as an empty strip
  const startY = Math.max(
    start('y'),
    Math.min(free, box.y.min * scale - PADDING.y.before, TILE_PX * scale - room.y)
  );

  const x = (start('x') + room.x / 2) / scale / TILE_PX;
  // MapLibre centers on the part below the legend
  const y = (startY - free + (top + height) / 2) / scale / TILE_PX;
  return {
    center: [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI],
    zoom,
  };
}
