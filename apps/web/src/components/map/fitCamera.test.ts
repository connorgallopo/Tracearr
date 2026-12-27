import { describe, expect, it } from 'vitest';
import { mercatorAt } from './areas';
import type { FitPoint } from './autoFitBounds';
import { fitCamera, type MapRoom } from './fitCamera';
import { worldFillZoom } from './maplibre';

const seattle: FitPoint = [-122.3, 47.6, 117];
const austin: FitPoint = [-97.7, 30.3, 98];
const saoPaulo: FitPoint = [-46.6, -23.5, 12];
const berlin: FitPoint = [13.4, 52.5, 54];
const lagos: FitPoint = [3.4, 6.5, 21];
const tokyo: FitPoint = [139.7, 35.7, 31];
const sydney: FitPoint = [151.2, -33.9, 25];
const west: FitPoint = [-120, 40];
const east: FitPoint = [-70, 40];
const world = [seattle, austin, saoPaulo, berlin, lagos, tokyo, sydney];

const room = (width: number, height: number, top = 0): MapRoom => ({
  width,
  height,
  top,
  minZoom: worldFillZoom(width),
  maxZoom: 8,
});

/** Where a point is drawn, on the copy of the world nearest to the middle of the map. */
function onScreen(point: FitPoint, points: FitPoint[], map: MapRoom) {
  const camera = fitCamera(points, map);
  if (!camera) throw new Error('no camera');
  const project = mercatorAt(camera.zoom);
  const turn = project(180, 0).x;
  const center = project(...camera.center);
  const { x, y } = project(point[0], point[1]);
  const dx = x - center.x;
  return {
    x: map.width / 2 + dx - turn * Math.round(dx / turn),
    y: map.top + (map.height - map.top) / 2 + y - center.y,
  };
}

const inView = (points: FitPoint[], map: MapRoom) =>
  points.filter((point) => {
    const { x, y } = onScreen(point, points, map);
    return x >= 0 && x <= map.width && y >= map.top && y <= map.height;
  });

describe('fitCamera', () => {
  it.each([
    ['a phone', room(390, 450, 82)],
    ['a tablet', room(544, 680, 82)],
    ['a desktop', room(836, 843, 82)],
  ])('opens %s with every place of a world it can hold', (_, map) => {
    expect(inView(world, map)).toEqual(world);
  });

  it('keeps the places clear of the edges, the buttons and the credit when there is room', () => {
    const map = room(900, 600);
    expect(onScreen(west, [west, east], map).x).toBeCloseTo(50);
    expect(onScreen(east, [west, east], map).x).toBeCloseTo(900 - 90);
  });

  it('shares the room that is left when the world only just fits', () => {
    const map = room(390, 450);
    const left = onScreen(seattle, world, map).x;
    const right = map.width - onScreen(sydney, world, map).x;
    expect(left).toBeGreaterThan(0);
    expect(right / left).toBeCloseTo(90 / 50);
  });

  it('shows the busiest places when the map cannot hold them all', () => {
    const seen = inView(world, room(164, 970, 82));
    expect(seen).toContain(seattle);
    expect(seen).toContain(austin);
    expect(seen).not.toContain(berlin);
  });

  it('shows the busiest places on a flat map that cannot hold them all', () => {
    const north: FitPoint = [18, 69, 40];
    const south: FitPoint = [151, -34, 5];
    const map = room(1100, 300);
    expect(inView([north, berlin, south], map)).toEqual([north, berlin]);
  });

  it('uses the height beside the legend when the places do not fit below it', () => {
    const map = room(1186, 300, 82);
    const oslo: FitPoint = [10.8, 59.9, 40];
    const nairobi: FitPoint = [36.8, -1.3, 30];
    const seen = [oslo, nairobi].map((point) => onScreen(point, [oslo, nairobi], map).y);
    expect(Math.min(...seen)).toBeGreaterThan(0);
    expect(Math.max(...seen)).toBeLessThan(300);
  });

  it('looks across the Pacific when that holds more than the Atlantic', () => {
    const auckland: FitPoint = [174.8, -36.8, 10];
    const points = [seattle, tokyo, auckland, [-70, 42, 30] as FitPoint];
    expect(inView(points, room(320, 400))).toEqual(points);
  });

  it.each([
    ['a phone', room(390, 450, 82)],
    ['a tablet', room(544, 611, 82)],
  ])('leaves no empty strip above the world for the legend on %s', (_, map) => {
    const camera = fitCamera(world, map);
    const top = mercatorAt(camera?.zoom ?? 0)(0, camera?.center[1] ?? 0).y;
    expect(top - (map.height - map.top) / 2 - map.top).toBeGreaterThanOrEqual(0);
  });

  it('keeps most of a small map for the places', () => {
    const map = room(280, 110);
    const { x } = onScreen(west, [west, east], map);
    expect(onScreen(east, [west, east], map).x - x).toBeCloseTo(140);
  });

  it('goes no closer than the largest zoom, and nowhere without a place or a size', () => {
    expect(fitCamera([berlin], room(900, 600))?.zoom).toBe(8);
    expect(fitCamera([], room(900, 600))).toBeNull();
    expect(fitCamera([berlin], room(0, 0))).toBeNull();
  });
});
