/**
 * Slippy-map tile coverage for one map viewBox.
 *
 * A zoomed-out viewBox can span many world copies, so the tile level is chosen
 * once from the view span and then lowered until the visible tile grid fits the
 * request bound. Lowering the level coarsens every tile; raising it would create
 * more images and more requests for the same viewport.
 */

import { WORLD_SIZE } from './geo-projection.ts';

/** Most tile images one viewport may create. */
export const MAX_TILES = 64;

/** Deepest slippy-map level a map viewer requests. */
export const MAX_TILE_ZOOM = 18;

export interface TileViewport {
  readonly originX: number;
  readonly originY: number;
  readonly scale: number;
}

export interface TileFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TilePlan {
  readonly level: number;
  readonly tileWorld: number;
  readonly firstX: number;
  readonly lastX: number;
  readonly firstY: number;
  readonly lastY: number;
  readonly count: number;
}

function levelFor(viewport: TileViewport, frame: TileFrame): number {
  const worldSpan = frame.width / viewport.scale;
  if (!Number.isFinite(worldSpan) || worldSpan <= 0) return MAX_TILE_ZOOM;
  const tileSpan = Math.max(WORLD_SIZE / 2 ** (MAX_TILE_ZOOM + 2), worldSpan / 3);
  const wanted = Math.round(Math.log2(WORLD_SIZE / tileSpan));
  return Math.max(0, Math.min(MAX_TILE_ZOOM, wanted));
}

function coverageAt(viewport: TileViewport, frame: TileFrame, level: number): TilePlan {
  const tileWorld = WORLD_SIZE / 2 ** level;
  const tiles = 2 ** level;
  const worldLeft = viewport.originX + frame.x / viewport.scale;
  const worldTop = viewport.originY + frame.y / viewport.scale;
  const worldRight = worldLeft + frame.width / viewport.scale;
  const worldBottom = worldTop + frame.height / viewport.scale;
  const firstX = Math.floor(worldLeft / tileWorld);
  const lastX = Math.floor(worldRight / tileWorld);
  const firstY = Math.max(0, Math.floor(worldTop / tileWorld));
  const lastY = Math.min(tiles - 1, Math.floor(worldBottom / tileWorld));
  const columns = Math.max(0, lastX - firstX + 1);
  const rows = Math.max(0, lastY - firstY + 1);
  return { level, tileWorld, firstX, lastX, firstY, lastY, count: columns * rows };
}

/** The selected level, lowered until its visible tile grid fits `MAX_TILES`. */
export function planTileCoverage(viewport: TileViewport, frame: TileFrame): TilePlan {
  let level = levelFor(viewport, frame);
  let plan = coverageAt(viewport, frame, level);
  while (level > 0 && plan.count > MAX_TILES) {
    level -= 1;
    plan = coverageAt(viewport, frame, level);
  }
  return plan;
}
