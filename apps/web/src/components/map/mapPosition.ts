import type { LocationStats } from '@tracearr/shared';

export type PlacedLocation = LocationStats & { lat: number; lon: number };

export function hasMapPosition(l: LocationStats): l is PlacedLocation {
  return l.lat !== null && l.lon !== null;
}

/** Longitudes in [-180, 180]; west is past east when the view crosses the antimeridian. */
export interface ViewBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export function inView(l: PlacedLocation, b: ViewBounds): boolean {
  const lonIn =
    b.west <= b.east ? l.lon >= b.west && l.lon <= b.east : l.lon >= b.west || l.lon <= b.east;
  return lonIn && l.lat >= b.south && l.lat <= b.north;
}
