/**
 * Build-time maps from a standard `geojson` fence or a concise `map` block.
 *
 * Both syntaxes are plain text: RFC 7946 is a data format any editor shows, and
 * the `map` mapping is YAML. Neither needs a client runtime to be read. The
 * build projects Points, LineStrings and Polygons (with holes, date-line
 * crossing, and single-point padding) into an inline SVG through
 * `geo-projection.ts`, and renders an equivalent feature table beside it.
 *
 * Hostile input fails before layout: source bytes, feature count, total
 * positions, and GeometryCollection nesting are bounded, and every coordinate
 * must be finite and in range. Withheld notes are not a concept here — a map
 * names geography, not corpus slugs — so the privacy boundary is the strict
 * absence of any note lookup.
 */

import type { HastNode, HastPluginDefinition } from 'satteri';
import { parse as parseYaml } from 'yaml';
import {
  MERCATOR_MAX_LATITUDE,
  WORLD_SIZE,
  fitFrame,
  graticuleStep,
  needsLongitudeShift,
  projectPosition,
  tileWorldSize,
  zoomFrame,
  type Frame,
  type Position,
  type ProjectedPoint,
} from './geo-projection.ts';
import { boundText, type EmbedContext } from './embed-targets.ts';
import type { CollectedNoteMetadata } from './markdown-plugins.ts';

type ElementNode = Extract<HastNode, { type: 'element' }>;

/** Trusted-markup token prefix for a map's SVG and controls. */
export const GEO_MAP_TOKEN_PREFIX = 'renderedGeoMapPlaceholder';

const MAX_SOURCE_CHARS = 131_072;
const MAX_FEATURES = 200;
const MAX_POSITIONS = 4000;
const MAX_DEPTH = 6;
const MAX_MARKERS = 200;
const MAX_LINES = 100;
const MAX_POLYGONS = 100;

const MAP_KEYS: ReadonlySet<string> = new Set([
  'title',
  'projection',
  'zoom',
  'center',
  'tiles',
  'markers',
  'points',
  'lines',
  'routes',
  'polygons',
  'areas',
]);

const MARKER_KEYS: ReadonlySet<string> = new Set(['name', 'lat', 'lon', 'lng', 'description', 'category', 'group']);
const LINE_KEYS: ReadonlySet<string> = new Set(['name', 'points', 'coords', 'description']);
const AREA_KEYS: ReadonlySet<string> = new Set(['name', 'points', 'coords', 'description', 'category', 'group']);

/** A malformed GeoJSON or map block. */
export class GeoMapError extends Error {
  readonly block: 'geojson' | 'map';

  constructor(block: 'geojson' | 'map', reason: string) {
    super(`${block} rejected: ${reason}`);
    this.name = 'GeoMapError';
    this.block = block;
  }
}

interface Feature {
  readonly name?: string;
  readonly description?: string;
  readonly category?: string;
  readonly type: string;
  readonly shape:
    | { readonly kind: 'point'; readonly positions: readonly Position[] }
    | { readonly kind: 'line'; readonly lines: readonly (readonly Position[])[] }
    | { readonly kind: 'polygon'; readonly polygons: readonly (readonly (readonly Position[])[])[] };
}

/** One parsed map, before projection. */
export interface MapModel {
  readonly title?: string;
  readonly features: readonly Feature[];
  /** Whether this block asked for the site's tile layer. */
  readonly tilesRequested: boolean;
  readonly zoom?: number;
  readonly center?: Position;
}

function textProperty(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = boundText(value, limit);
  return text === '' ? undefined : text;
}

interface Bounds {
  positions: number;
}

function countPositions(bounds: Bounds, count: number, block: 'geojson' | 'map'): void {
  bounds.positions += count;
  if (bounds.positions > MAX_POSITIONS) {
    throw new GeoMapError(block, `the document exceeds ${MAX_POSITIONS} positions`);
  }
}

// --- RFC 7946 ---------------------------------------------------------------

function geojsonPosition(raw: unknown, block: 'geojson' | 'map'): Position {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) {
    throw new GeoMapError(block, 'a position must be a [lon, lat] pair');
  }
  const lon = raw[0];
  const lat = raw[1];
  if (typeof lon !== 'number' || !Number.isFinite(lon)) {
    throw new GeoMapError(block, 'a longitude must be a finite number');
  }
  if (typeof lat !== 'number' || !Number.isFinite(lat)) {
    throw new GeoMapError(block, 'a latitude must be a finite number');
  }
  if (lon < -180 || lon > 180) throw new GeoMapError(block, 'a longitude must be within -180..180');
  if (lat < -90 || lat > 90) throw new GeoMapError(block, 'a latitude must be within -90..90');
  return [lon, lat];
}

function positionArray(raw: unknown, block: 'geojson' | 'map'): Position[] {
  if (!Array.isArray(raw)) throw new GeoMapError(block, 'coordinates must be a list');
  return raw.map((item) => geojsonPosition(item, block));
}

function linePositions(raw: unknown, block: 'geojson' | 'map'): Position[] {
  const positions = positionArray(raw, block);
  if (positions.length < 2) throw new GeoMapError(block, 'a line needs at least two positions');
  return positions;
}

function ringPositions(raw: unknown, block: 'geojson' | 'map'): Position[] {
  const positions = positionArray(raw, block);
  if (positions.length < 4) throw new GeoMapError(block, 'a polygon ring needs at least four positions');
  const first = positions[0]!;
  const last = positions[positions.length - 1]!;
  if (first[0] !== last[0] || first[1] !== last[1]) {
    throw new GeoMapError(block, 'a polygon ring must be closed (first and last positions equal)');
  }
  return positions;
}

function collectGeometry(
  raw: unknown,
  properties: { name?: string; description?: string; category?: string },
  depth: number,
  bounds: Bounds,
  features: Feature[],
  block: 'geojson' | 'map',
): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new GeoMapError(block, 'a geometry must be a table');
  }
  const geometry = raw as Record<string, unknown>;
  const type = geometry['type'];
  if (typeof type !== 'string') throw new GeoMapError(block, 'a geometry must carry a "type"');

  if (type === 'GeometryCollection') {
    if (depth >= MAX_DEPTH) throw new GeoMapError(block, `GeometryCollection nesting exceeds ${MAX_DEPTH}`);
    const geometries = geometry['geometries'];
    if (!Array.isArray(geometries)) throw new GeoMapError(block, 'GeometryCollection needs a "geometries" list');
    for (const child of geometries) collectGeometry(child, properties, depth + 1, bounds, features, block);
    return;
  }

  const coordinates = geometry['coordinates'];
  const add = (feature: Feature): void => {
    if (features.length >= MAX_FEATURES) throw new GeoMapError(block, `the document exceeds ${MAX_FEATURES} features`);
    features.push(feature);
  };

  switch (type) {
    case 'Point': {
      countPositions(bounds, 1, block);
      add({ ...properties, type, shape: { kind: 'point', positions: [geojsonPosition(coordinates, block)] } });
      return;
    }
    case 'MultiPoint': {
      if (!Array.isArray(coordinates)) throw new GeoMapError(block, 'MultiPoint needs a positions list');
      countPositions(bounds, coordinates.length, block);
      add({ ...properties, type, shape: { kind: 'point', positions: positionArray(coordinates, block) } });
      return;
    }
    case 'LineString': {
      if (!Array.isArray(coordinates)) throw new GeoMapError(block, 'LineString needs a positions list');
      countPositions(bounds, coordinates.length, block);
      add({ ...properties, type, shape: { kind: 'line', lines: [linePositions(coordinates, block)] } });
      return;
    }
    case 'MultiLineString': {
      if (!Array.isArray(coordinates)) throw new GeoMapError(block, 'MultiLineString needs a list of lines');
      if (coordinates.length === 0) throw new GeoMapError(block, 'MultiLineString must not be empty');
      const lines = coordinates.map((line) => {
        if (!Array.isArray(line)) throw new GeoMapError(block, 'MultiLineString needs a list of lines');
        countPositions(bounds, line.length, block);
        return linePositions(line, block);
      });
      add({ ...properties, type, shape: { kind: 'line', lines } });
      return;
    }
    case 'Polygon': {
      if (!Array.isArray(coordinates)) throw new GeoMapError(block, 'Polygon needs a list of rings');
      const rings = coordinates.map((ring) => {
        if (!Array.isArray(ring)) throw new GeoMapError(block, 'Polygon needs a list of rings');
        countPositions(bounds, ring.length, block);
        return ringPositions(ring, block);
      });
      if (rings.length === 0) throw new GeoMapError(block, 'Polygon must carry an exterior ring');
      add({ ...properties, type, shape: { kind: 'polygon', polygons: [rings] } });
      return;
    }
    case 'MultiPolygon': {
      if (!Array.isArray(coordinates)) throw new GeoMapError(block, 'MultiPolygon needs a list of polygons');
      const polygons = coordinates.map((polygon) => {
        if (!Array.isArray(polygon) || polygon.length === 0) {
          throw new GeoMapError(block, 'Polygon must carry an exterior ring');
        }
        return polygon.map((ring) => {
          if (!Array.isArray(ring)) throw new GeoMapError(block, 'Polygon needs a list of rings');
          countPositions(bounds, ring.length, block);
          return ringPositions(ring, block);
        });
      });
      add({ ...properties, type, shape: { kind: 'polygon', polygons } });
      return;
    }
    default:
      throw new GeoMapError(block, `unsupported geometry type "${type}"`);
  }
}

function featureProperties(raw: unknown, block: 'geojson' | 'map'): {
  name?: string;
  description?: string;
  category?: string;
} {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new GeoMapError(block, 'feature properties must be a table');
  const properties = raw as Record<string, unknown>;
  const name = textProperty(properties['name'] ?? properties['title'], 300);
  const description = textProperty(properties['description'], 1000);
  const category = textProperty(properties['category'] ?? properties['group'], 80);
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(category === undefined ? {} : { category }),
  };
}

function parseFeature(raw: unknown, bounds: Bounds, features: Feature[], block: 'geojson' | 'map'): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new GeoMapError(block, 'a Feature must be a table');
  }
  const feature = raw as Record<string, unknown>;
  const properties = featureProperties(feature['properties'], block);
  const geometry = feature['geometry'];
  if (geometry === null || geometry === undefined) return;
  collectGeometry(geometry, properties, 0, bounds, features, block);
}

/** Parse a standard GeoJSON document; an empty block stays ordinary code. */
export function parseGeojsonBlock(source: string): MapModel | undefined {
  if (source.length > MAX_SOURCE_CHARS) throw new GeoMapError('geojson', 'the block is too large');
  if (source.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new GeoMapError('geojson', 'the block is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GeoMapError('geojson', 'the document must be a GeoJSON object');
  }
  const root = value as Record<string, unknown>;
  const bounds: Bounds = { positions: 0 };
  const features: Feature[] = [];
  if (root['type'] === 'FeatureCollection') {
    const list = root['features'];
    if (!Array.isArray(list)) throw new GeoMapError('geojson', 'FeatureCollection needs a "features" list');
    if (list.length > MAX_FEATURES) throw new GeoMapError('geojson', `the document exceeds ${MAX_FEATURES} features`);
    for (const feature of list) parseFeature(feature, bounds, features, 'geojson');
  } else if (root['type'] === 'Feature') {
    parseFeature(root, bounds, features, 'geojson');
  } else if (typeof root['type'] === 'string') {
    collectGeometry(root, {}, 0, bounds, features, 'geojson');
  } else {
    throw new GeoMapError('geojson', 'the document carries no "type"');
  }
  return { features, tilesRequested: false };
}

// --- concise map YAML -------------------------------------------------------

function scalar(value: unknown, key: string, block: 'geojson' | 'map'): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new GeoMapError(block, `"${key}" must be a string`);
  const text = value.trim();
  return text === '' ? undefined : text;
}

function pair(value: unknown, block: 'geojson' | 'map'): Position {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new GeoMapError(block, 'a point must be a [lat, lon] pair');
  }
  const lat = value[0];
  const lon = value[1];
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new GeoMapError(block, 'a latitude must be a finite number within -90..90');
  }
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new GeoMapError(block, 'a longitude must be a finite number within -180..180');
  }
  return [lon, lat];
}

function pairs(value: unknown, block: 'geojson' | 'map'): Position[] {
  if (!Array.isArray(value)) throw new GeoMapError(block, 'points must be a list');
  return value.map((item) => pair(item, block));
}

function mapObjectKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>, block: 'geojson' | 'map'): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new GeoMapError(block, `unknown field "${key}"`);
  }
}

function mapObject(value: unknown, block: 'geojson' | 'map'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GeoMapError(block, 'each item must be a table');
  }
  return value as Record<string, unknown>;
}

function listOf(value: unknown, name: string, limit: number, block: 'geojson' | 'map'): unknown[] {
  if (!Array.isArray(value)) throw new GeoMapError(block, `"${name}" must be a sequence`);
  if (value.length > limit) throw new GeoMapError(block, `"${name}" carries more than ${limit} items`);
  return value;
}

/** Parse a concise `map` block; an empty block stays ordinary code. */
export function parseMapBlock(source: string): MapModel | undefined {
  if (source.length > MAX_SOURCE_CHARS) throw new GeoMapError('map', 'the block is too large');
  let value: unknown;
  try {
    value = parseYaml(source);
  } catch {
    throw new GeoMapError('map', 'the block is not valid YAML');
  }
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new GeoMapError('map', 'the block must be a YAML mapping');
  const table = value as Record<string, unknown>;
  mapObjectKeys(table, MAP_KEYS, 'map');

  const title = scalar(table['title'], 'title', 'map');
  const projection = scalar(table['projection'], 'projection', 'map');
  if (projection !== undefined && projection.toLowerCase() !== 'mercator') {
    throw new GeoMapError('map', '"projection" must be "mercator"');
  }
  let zoom: number | undefined;
  if (table['zoom'] !== undefined) {
    const raw = table['zoom'];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 18) {
      throw new GeoMapError('map', '"zoom" must be an integer from 0 to 18');
    }
    zoom = raw;
  }
  let center: Position | undefined;
  if (table['center'] !== undefined) center = pair(table['center'], 'map');
  let tilesRequested = false;
  if (table['tiles'] !== undefined) {
    if (typeof table['tiles'] !== 'boolean') throw new GeoMapError('map', '"tiles" must be true or false');
    tilesRequested = table['tiles'];
  }

  for (const [left, right] of [['markers', 'points'], ['lines', 'routes'], ['polygons', 'areas']] as const) {
    if (table[left] !== undefined && table[right] !== undefined) {
      throw new GeoMapError('map', `uses both "${left}" and "${right}"; keep one`);
    }
  }

  const bounds: Bounds = { positions: 0 };
  const features: Feature[] = [];
  const push = (feature: Feature): void => {
    if (features.length >= MAX_FEATURES) throw new GeoMapError('map', `the block exceeds ${MAX_FEATURES} features`);
    features.push(feature);
  };
  const categoryOf = (item: Record<string, unknown>): string | undefined => {
    if (item['category'] !== undefined && item['group'] !== undefined) {
      throw new GeoMapError('map', 'an item uses both "category" and "group"; keep one');
    }
    return scalar(item['category'] ?? item['group'], 'category', 'map');
  };

  const markers = table['markers'] ?? table['points'];
  if (markers !== undefined) {
    for (const raw of listOf(markers, 'markers', MAX_MARKERS, 'map')) {
      const item = mapObject(raw, 'map');
      mapObjectKeys(item, MARKER_KEYS, 'map');
      const name = scalar(item['name'], 'name', 'map');
      if (name === undefined) throw new GeoMapError('map', 'a marker needs a "name"');
      if (item['lon'] !== undefined && item['lng'] !== undefined) {
        throw new GeoMapError('map', 'a marker uses both "lon" and "lng"; keep one');
      }
      const lon = item['lon'] ?? item['lng'];
      if (typeof item['lat'] !== 'number' || typeof lon !== 'number') {
        throw new GeoMapError('map', 'a marker needs numeric "lat" and "lon"');
      }
      countPositions(bounds, 1, 'map');
      push({
        name,
        ...(scalar(item['description'], 'description', 'map') === undefined
          ? {}
          : { description: scalar(item['description'], 'description', 'map')! }),
        ...(categoryOf(item) === undefined ? {} : { category: categoryOf(item)! }),
        type: 'Point',
        shape: { kind: 'point', positions: [[lon, item['lat']]] },
      });
    }
  }

  const lines = table['lines'] ?? table['routes'];
  if (lines !== undefined) {
    for (const raw of listOf(lines, 'lines', MAX_LINES, 'map')) {
      const item = mapObject(raw, 'map');
      mapObjectKeys(item, LINE_KEYS, 'map');
      const positions = pairs(item['points'] ?? item['coords'], 'map');
      if (item['points'] !== undefined && item['coords'] !== undefined) {
        throw new GeoMapError('map', 'a line uses both "points" and "coords"; keep one');
      }
      if (positions.length < 2) throw new GeoMapError('map', 'a line needs at least two points');
      countPositions(bounds, positions.length, 'map');
      push({
        ...(scalar(item['name'], 'name', 'map') === undefined ? {} : { name: scalar(item['name'], 'name', 'map')! }),
        ...(scalar(item['description'], 'description', 'map') === undefined
          ? {}
          : { description: scalar(item['description'], 'description', 'map')! }),
        type: 'LineString',
        shape: { kind: 'line', lines: [positions] },
      });
    }
  }

  const polygons = table['polygons'] ?? table['areas'];
  if (polygons !== undefined) {
    for (const raw of listOf(polygons, 'polygons', MAX_POLYGONS, 'map')) {
      const item = mapObject(raw, 'map');
      mapObjectKeys(item, AREA_KEYS, 'map');
      const rawPositions = pairs(item['points'] ?? item['coords'], 'map');
      if (item['points'] !== undefined && item['coords'] !== undefined) {
        throw new GeoMapError('map', 'a polygon uses both "points" and "coords"; keep one');
      }
      if (rawPositions.length < 3) throw new GeoMapError('map', 'a polygon needs at least three points');
      const first = rawPositions[0]!;
      const last = rawPositions[rawPositions.length - 1]!;
      const ring = first[0] === last[0] && first[1] === last[1] ? rawPositions : [...rawPositions, first];
      countPositions(bounds, ring.length, 'map');
      push({
        ...(scalar(item['name'], 'name', 'map') === undefined ? {} : { name: scalar(item['name'], 'name', 'map')! }),
        ...(scalar(item['description'], 'description', 'map') === undefined
          ? {}
          : { description: scalar(item['description'], 'description', 'map')! }),
        ...(categoryOf(item) === undefined ? {} : { category: categoryOf(item)! }),
        type: 'Polygon',
        shape: { kind: 'polygon', polygons: [[ring]] },
      });
    }
  }

  if (features.length === 0) return undefined;
  return {
    ...(title === undefined ? {} : { title: boundText(title, 300) }),
    features,
    tilesRequested,
    ...(zoom === undefined ? {} : { zoom }),
    ...(center === undefined ? {} : { center }),
  };
}

// --- projection and SVG -----------------------------------------------------

const XML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => XML_ESCAPES[character] ?? character);
}

function positionsOf(feature: Feature): Position[] {
  const positions: Position[] = [];
  if (feature.shape.kind === 'point') positions.push(...feature.shape.positions);
  else if (feature.shape.kind === 'line') for (const line of feature.shape.lines) positions.push(...line);
  else for (const polygon of feature.shape.polygons) for (const ring of polygon) positions.push(...ring);
  return positions;
}

function allPositions(model: MapModel): Position[] {
  return model.features.flatMap(positionsOf);
}

interface GeometryText {
  readonly d: string;
  readonly circles: string;
  readonly anchor: Position;
}

function projectGeometry(feature: Feature, shift: boolean, frame: Frame, scale: number): GeometryText {
  const x = (position: Position): number => (projectPosition(position, shift).x - frame.x) * scale;
  const y = (position: Position): number => (projectPosition(position, shift).y - frame.y) * scale;
  const pointPath = (positions: readonly Position[]): string =>
    positions.map((position, index) => `${index === 0 ? 'M' : 'L'} ${x(position).toFixed(2)} ${y(position).toFixed(2)}`).join(' ');

  if (feature.shape.kind === 'point') {
    const circles = feature.shape.positions
      .map((position) => `<circle class="map-marker" cx="${x(position).toFixed(2)}" cy="${y(position).toFixed(2)}" r="4" />`)
      .join('');
    return { d: '', circles, anchor: feature.shape.positions[0]! };
  }
  if (feature.shape.kind === 'line') {
    const d = feature.shape.lines.map((line) => pointPath(line)).join(' ');
    return { d, circles: '', anchor: feature.shape.lines[0]![0]! };
  }
  const d = feature.shape.polygons
    .flatMap((polygon) => polygon.map((ring) => `${pointPath(ring)} Z`))
    .join(' ');
  return { d, circles: '', anchor: feature.shape.polygons[0]![0]![0]! };
}

/** The projected SVG and the three numbers a tile layer needs to align to it. */
export interface RenderedMap {
  readonly svg: string;
  readonly scale: number;
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
}

/** Project a parsed map into a deterministic, style-attribute-free SVG. */
export function renderMapSvg(model: MapModel, label: string): RenderedMap {
  const positions = allPositions(model);
  const shift = needsLongitudeShift(positions);
  const projected: ProjectedPoint[] = positions.map((position) => projectPosition(position, shift));
  let frame = fitFrame(projected);
  if (model.zoom !== undefined) {
    const center = model.center === undefined
      ? { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 }
      : projectPosition(model.center, shift);
    frame = zoomFrame(center, model.zoom);
  } else if (model.center !== undefined) {
    const center = projectPosition(model.center, shift);
    frame = { x: center.x - frame.width / 2, y: center.y - frame.height / 2, width: frame.width, height: frame.height };
  }

  const scale = 1000 / Math.max(frame.width, frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  const projectX = (lon: number): number => (projectPosition([lon, 0], shift).x - frame.x) * scale;
  const projectY = (lat: number): number => (projectPosition([0, lat], false).y - frame.y) * scale;

  const westLon = (frame.x / WORLD_SIZE) * 360 - 180;
  const eastLon = ((frame.x + frame.width) / WORLD_SIZE) * 360 - 180;
  const step = graticuleStep(eastLon - westLon);
  const meridians: string[] = [];
  for (let lon = Math.ceil(westLon / step) * step; lon <= eastLon; lon += step) {
    const x = projectX(lon);
    if (x >= 0 && x <= width) meridians.push(`<line x1="${x.toFixed(2)}" y1="0" x2="${x.toFixed(2)}" y2="${height.toFixed(2)}" />`);
  }
  const parallels: string[] = [];
  for (let lat = -80; lat <= 80; lat += step) {
    const y = projectY(lat);
    if (y >= 0 && y <= height) parallels.push(`<line x1="0" y1="${y.toFixed(2)}" x2="${width.toFixed(2)}" y2="${y.toFixed(2)}" />`);
  }

  const groups = model.features.map((feature) => {
    const geometry = projectGeometry(feature, shift, frame, scale);
    const name = feature.name ?? '';
    const aria = name === '' ? feature.type : `${name} (${feature.type})`;
    const anchorX = (projectPosition(geometry.anchor, shift).x - frame.x) * scale;
    const anchorY = (projectPosition(geometry.anchor, shift).y - frame.y) * scale;
    const shape =
      feature.shape.kind === 'polygon'
        ? `<path class="map-polygon" fill-rule="evenodd" d="${geometry.d}" />`
        : feature.shape.kind === 'line'
          ? `<path class="map-line" d="${geometry.d}" />`
          : geometry.circles;
    const labelText = name === '' ? '' : `<text class="map-label" x="${anchorX.toFixed(2)}" y="${anchorY.toFixed(2)}" dy="-0.8em" aria-hidden="true">${escapeXml(name)}</text>`;
    return (
      `<g class="map-feature" tabindex="0" role="group" focusable="true" ` +
      `aria-label="${escapeXml(aria)}" data-feature-name="${escapeXml(name)}" ` +
      `data-feature-geometry="${escapeXml(feature.type)}" ` +
      `data-feature-description="${escapeXml(feature.description ?? '')}" ` +
      `data-feature-category="${escapeXml(feature.category ?? '')}">${shape}${labelText}</g>`
    );
  });

  const svg =
    `<svg class="map-svg" viewBox="0 0 ${width.toFixed(2)} ${height.toFixed(2)}" ` +
    `width="${width.toFixed(2)}" height="${height.toFixed(2)}" role="group" focusable="false" ` +
    `aria-label="${escapeXml(label)}">` +
    `<rect class="map-background" x="0" y="0" width="${width.toFixed(2)}" height="${height.toFixed(2)}" />` +
    `<g class="map-graticule" aria-hidden="true">${meridians.join('')}${parallels.join('')}</g>` +
    groups.join('') +
    `</svg>`;
  return { svg, scale, originX: frame.x, originY: frame.y, width, height };
}

function formatCoordinates(feature: Feature): string {
  const positions = positionsOf(feature).map(
    ([lon, lat]) => `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
  );
  const shown = positions.slice(0, 12);
  return positions.length > shown.length ? `${shown.join(' · ')} … (+${positions.length - shown.length})` : shown.join(' · ');
}

type ElementChild = ElementNode['children'][number];

function text(value: string): ElementChild {
  return { type: 'text', value };
}

function element(
  tagName: string,
  properties: ElementNode['properties'],
  children: ElementNode['children'],
): ElementNode {
  return { type: 'element', tagName, properties, children };
}

function controlsMarkup(
  rendered: RenderedMap,
  context: EmbedContext,
  tiles: { tiles: string; attribution: string } | undefined,
): string {
  const data: [string, string][] = [
    ['data-map-scale', String(rendered.scale)],
    ['data-map-origin-x', String(rendered.originX)],
    ['data-map-origin-y', String(rendered.originY)],
    ['data-map-zoom-in', context.t.mapZoomIn],
    ['data-map-zoom-out', context.t.mapZoomOut],
    ['data-map-reset', context.t.mapReset],
    ['data-map-feature-status', context.t.mapFeatureStatus],
    ...(tiles === undefined ? [] : [['data-map-tiles', tiles.tiles] as [string, string]]),
  ];
  const attributes = data.map(([name, value]) => `${name}="${escapeXml(value)}"`).join(' ');
  const attribution =
    tiles === undefined
      ? ''
      : `<p class="map-attribution">${escapeXml(tiles.attribution)}</p>`;
  return `<div class="map-controls" ${attributes} data-map-controls hidden></div>${attribution}`;
}

/** Intercept `geojson` and `map` fences and queue trusted post-sanitization markup. */
export function geoMapPlugin(
  context: EmbedContext,
  collected: CollectedNoteMetadata,
  extras: { token: string; markup: string }[],
): HastPluginDefinition {
  let blocks = 0;
  return {
    name: 'anc-geo-maps',
    element: {
      filter: ['pre'],
      visit(node, ctx) {
        const code = node.children?.find((child) => child.type === 'element' && child.tagName === 'code');
        if (!code || code.type !== 'element') return;
        const classes = code.properties?.['className'];
        const list = Array.isArray(classes) ? classes.filter((name): name is string => typeof name === 'string') : [];
        const data = code.data as Record<string, unknown> | undefined;
        const language = list.find((name) => name === 'language-geojson' || name === 'language-map');
        const fence = language === 'language-geojson' ? 'geojson' : language === 'language-map' ? 'map' : data?.['lang'];
        if (fence !== 'geojson' && fence !== 'map') return;
        const source = ctx.textContent(code).replace(/\n$/, '');
        const model = fence === 'geojson' ? parseGeojsonBlock(source) : parseMapBlock(source);
        if (model === undefined) return;
        if (model.features.length === 0) {
          return element('p', { className: ['empty-state'] }, [text(context.t.mapEmpty)]);
        }
        if (model.tilesRequested && context.mapTiles === undefined) {
          throw new GeoMapError('map', '"tiles: true" requires map.tiles in publish.config.yaml');
        }
        const tiles = context.mapTiles !== undefined && (fence === 'geojson' || model.tilesRequested)
          ? context.mapTiles
          : undefined;
        const caption = model.title ?? context.t.mapCaption(model.features.length);
        const rendered = renderMapSvg(model, caption);
        blocks += 1;
        const svgToken = `${GEO_MAP_TOKEN_PREFIX}${blocks}svgEnd`;
        const controlsToken = `${GEO_MAP_TOKEN_PREFIX}${blocks}controlsEnd`;
        extras.push(
          { token: svgToken, markup: rendered.svg },
          { token: controlsToken, markup: controlsMarkup(rendered, context, tiles) },
        );
        collected.hasMap = true;

        const rows = model.features.map((feature) => {
          const description = [feature.description, feature.category]
            .filter((part): part is string => part !== undefined && part !== '')
            .join(' · ');
          return element('tr', {}, [
            element('th', { scope: 'row' }, [text(feature.name ?? feature.type)]),
            element('td', {}, [text(feature.type)]),
            element('td', {}, [text(formatCoordinates(feature))]),
            element('td', {}, [text(description)]),
          ]);
        });
        return element('figure', { className: ['geo-map'] }, [
          element('figcaption', {}, [text(caption)]),
          element('div', { className: ['map-canvas'], tabindex: '0' }, [text(svgToken)]),
          element('details', { className: ['map-features'] }, [
            element('summary', {}, [text(context.t.mapTableCaption)]),
            element('table', {}, [
              element('thead', {}, [
                element('tr', {}, [
                  element('th', { scope: 'col' }, [text(context.t.mapColumnName)]),
                  element('th', { scope: 'col' }, [text(context.t.mapColumnGeometry)]),
                  element('th', { scope: 'col' }, [text(context.t.mapColumnCoordinates)]),
                  element('th', { scope: 'col' }, [text(context.t.mapColumnDescription)]),
                ]),
              ]),
              element('tbody', {}, rows),
            ]),
          ]),
          text(controlsToken),
        ]);
      },
    },
  };
}

export { MERCATOR_MAX_LATITUDE, tileWorldSize };
