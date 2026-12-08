/**
 * Web Mercator math for build-time maps.
 *
 * EPSG:3857 clamped to ±85.05112878° is what slippy-map tiles are cut in, so a
 * vector SVG projected here and a tile layer placed in the same coordinate
 * system line up pixel for pixel. Coordinates are world units at zoom 0: the
 * whole world is 256 units wide, which keeps tile placement a division by
 * `2 ** zoom` instead of a second projection.
 *
 * Pure, deterministic, and free of `Math.random`: two builds of one GeoJSON
 * document produce byte-identical geometry.
 */

/** The latitude where the Mercator projection becomes singular. */
export const MERCATOR_MAX_LATITUDE = 85.05112878;

/** World width at zoom 0, in the units every function here returns. */
export const WORLD_SIZE = 256;

/** One longitude/latitude pair, in GeoJSON order. */
export type Position = readonly [lon: number, lat: number];

/** One projected point, in zoom-0 world units. */
export interface ProjectedPoint {
  readonly x: number;
  readonly y: number;
}

/** Two decimal places, with negative zero normalized away. */
export function round(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function clampLatitude(latitude: number): number {
  return Math.max(-MERCATOR_MAX_LATITUDE, Math.min(MERCATOR_MAX_LATITUDE, latitude));
}

/**
 * Whether a set of positions crosses the antimeridian and needs eastern
 * longitudes shifted by +360 for a continuous projection.
 *
 * The test is the raw longitude span, not a per-line one: one projection must
 * be chosen for the whole document or two features would occupy unrelated
 * coordinate spaces. A span wider than a half-turn is the only case where the
 * shorter path runs across the date line.
 */
export function needsLongitudeShift(positions: readonly Position[]): boolean {
  if (positions.length < 2) return false;
  let west = Infinity;
  let east = -Infinity;
  for (const [lon] of positions) {
    if (lon < west) west = lon;
    if (lon > east) east = lon;
  }
  return east - west > 180;
}

/** One position in zoom-0 world units, optionally shifted across the date line. */
export function projectPosition(position: Position, shift: boolean): ProjectedPoint {
  const [rawLon, rawLat] = position;
  const lon = shift && rawLon < 0 ? rawLon + 360 : rawLon;
  const lat = clampLatitude(rawLat);
  const radians = (lat * Math.PI) / 180;
  const y = (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * WORLD_SIZE;
  return {
    x: ((lon + 180) / 360) * WORLD_SIZE,
    y: Math.max(0, Math.min(WORLD_SIZE, y)),
  };
}

/** A framed rectangle in zoom-0 world units. */
export interface Frame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The shortest frame side, in world units, so a single point is not a line. */
const MIN_SPAN = 18;
/** Empty space around a fitted frame, as a fraction of its longer side. */
const PADDING = 0.08;

/** Fit the projected points into a padded frame with a positive area. */
export function fitFrame(points: readonly ProjectedPoint[]): Frame {
  if (points.length === 0) {
    return { x: WORLD_SIZE / 2 - MIN_SPAN / 2, y: WORLD_SIZE / 2 - MIN_SPAN / 2, width: MIN_SPAN, height: MIN_SPAN };
  }
  let west = Infinity;
  let east = -Infinity;
  let north = Infinity;
  let south = -Infinity;
  for (const point of points) {
    west = Math.min(west, point.x);
    east = Math.max(east, point.x);
    north = Math.min(north, point.y);
    south = Math.max(south, point.y);
  }
  const spanX = Math.max(MIN_SPAN, east - west);
  const spanY = Math.max(MIN_SPAN, south - north);
  const padding = Math.max(2, Math.max(spanX, spanY) * PADDING);
  return {
    x: west - (spanX - (east - west)) / 2 - padding,
    y: north - (spanY - (south - north)) / 2 - padding,
    width: spanX + padding * 2,
    height: spanY + padding * 2,
  };
}

/**
 * The frame a `zoom` hint asks for: a square window of `WORLD_SIZE / 2**zoom`
 * around a center. `zoom` is the slippy-map level, so an author can hand-fit a
 * region without listing a bbox.
 */
export function zoomFrame(center: ProjectedPoint, zoom: number): Frame {
  const span = WORLD_SIZE / 2 ** zoom;
  return { x: center.x - span / 2, y: center.y - span / 2, width: span, height: span };
}

/** One tile's width in zoom-0 world units at tile level `zoom`. */
export function tileWorldSize(zoom: number): number {
  return WORLD_SIZE / 2 ** zoom;
}

/** A graticule step, in degrees, that draws at most eight lines across a span. */
export function graticuleStep(degreesAcross: number): number {
  for (const step of [90, 45, 30, 15, 10, 5, 2, 1, 0.5]) {
    if (degreesAcross / step <= 8) return step;
  }
  return 0.5;
}
