/**
 * SVG static-subset allowlists and attribute/geometry validation.
 *
 * Isolates the element/attribute allowlists, length/viewBox parsing, and
 * per-attribute budget checks (filters, convolution kernels, turbulence,
 * namespaces, event handlers, references) from the SAX document walker.
 */

import type { SaxesAttributeNS } from 'saxes';
import {
  inspectPresentationAttribute,
  inspectReference,
  inspectStyleAttribute,
} from './svg-css.ts';
import type { SvgRefusal } from './svg-refusal.ts';

/** The SVG namespace every accepted element must be in. */
export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/** The legacy link namespace, accepted for `href`, `title` and `role`. */
export const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';

/** The XInclude namespace, refused with its own diagnostic. */
const XINCLUDE_NAMESPACE = 'http://www.w3.org/2001/XInclude';

/** XML's own namespace, accepted only for `xml:lang` and `xml:space`. */
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

/** Namespace declarations themselves; saxes reports them as attributes. */
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

/** The finite work limits one document is inspected against. */
export interface SvgLimits {
  readonly maxElements: number;
  readonly maxDepth: number;
  readonly maxUses: number;
  readonly maxUseInstances: number;
  readonly maxTextCharacters: number;
  readonly maxStyleCharacters: number;
  readonly maxDistinctTextCharacters: number;
  readonly maxFilterPrimitives: number;
  readonly maxFilterRegion: number;
  readonly maxFilterRegionPercent: number;
  readonly maxStdDeviation: number;
  readonly maxKernelEntries: number;
  readonly maxTurbulenceOctaves: number;
}

export const SVG_POLICY_LIMITS: SvgLimits = Object.freeze({
  maxElements: 20_000,
  maxDepth: 128,
  maxUses: 500,
  maxUseInstances: 16_384,
  maxTextCharacters: 100_000,
  maxStyleCharacters: 1_000_000,
  maxDistinctTextCharacters: 4_096,
  maxFilterPrimitives: 100,
  maxFilterRegion: 20_000,
  maxFilterRegionPercent: 500,
  maxStdDeviation: 1_000,
  maxKernelEntries: 100,
  maxTurbulenceOctaves: 16,
});

/** A `viewBox` as four finite numbers. */
export interface SvgViewBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One parsed length attribute: its CSS-pixel value and how librsvg scales it. */
export interface ParsedLength {
  readonly px: number;
  readonly physical: boolean;
}

/** Coordinate system a filter-region attribute is interpreted in. */
export type FilterRegionUnits = 'user' | 'bounding';

/** Elements this static subset draws (`feImage` and `metadata` are excluded). */
export const ALLOWED_ELEMENTS: Readonly<Record<string, true>> = Object.freeze({
  svg: true,
  g: true,
  defs: true,
  desc: true,
  title: true,
  style: true,
  symbol: true,
  use: true,
  view: true,
  rect: true,
  circle: true,
  ellipse: true,
  line: true,
  polyline: true,
  polygon: true,
  path: true,
  text: true,
  tspan: true,
  textPath: true,
  a: true,
  linearGradient: true,
  radialGradient: true,
  stop: true,
  pattern: true,
  clipPath: true,
  mask: true,
  marker: true,
  filter: true,
  feBlend: true,
  feColorMatrix: true,
  feComponentTransfer: true,
  feComposite: true,
  feConvolveMatrix: true,
  feDiffuseLighting: true,
  feDisplacementMap: true,
  feDropShadow: true,
  feFlood: true,
  feFuncA: true,
  feFuncB: true,
  feFuncG: true,
  feFuncR: true,
  feGaussianBlur: true,
  feMerge: true,
  feMergeNode: true,
  feMorphology: true,
  feOffset: true,
  fePointLight: true,
  feSpecularLighting: true,
  feSpotLight: true,
  feTile: true,
  feTurbulence: true,
});

/** Attributes with no resource-loading meaning (`href` and `style` are checked separately). */
const ALLOWED_ATTRIBUTES: Readonly<Record<string, true>> = {
  id: true,
  class: true,
  role: true,
  tabindex: true,
  lang: true,
  x: true,
  y: true,
  z: true,
  x1: true,
  y1: true,
  x2: true,
  y2: true,
  width: true,
  height: true,
  rx: true,
  ry: true,
  r: true,
  cx: true,
  cy: true,
  fx: true,
  fy: true,
  fr: true,
  d: true,
  points: true,
  pathLength: true,
  viewBox: true,
  preserveAspectRatio: true,
  transform: true,
  'transform-origin': true,
  version: true,
  baseProfile: true,
  fill: true,
  'fill-opacity': true,
  'fill-rule': true,
  stroke: true,
  'stroke-width': true,
  'stroke-opacity': true,
  'stroke-linecap': true,
  'stroke-linejoin': true,
  'stroke-miterlimit': true,
  'stroke-dasharray': true,
  'stroke-dashoffset': true,
  'paint-order': true,
  color: true,
  opacity: true,
  display: true,
  visibility: true,
  overflow: true,
  clip: true,
  'clip-path': true,
  'clip-rule': true,
  mask: true,
  filter: true,
  'mix-blend-mode': true,
  isolation: true,
  'vector-effect': true,
  'shape-rendering': true,
  'text-rendering': true,
  'image-rendering': true,
  'color-interpolation': true,
  'color-interpolation-filters': true,
  'color-rendering': true,
  'pointer-events': true,
  'marker-start': true,
  'marker-mid': true,
  'marker-end': true,
  'font-family': true,
  'font-size': true,
  'font-size-adjust': true,
  'font-stretch': true,
  'font-style': true,
  'font-variant': true,
  'font-weight': true,
  'letter-spacing': true,
  'word-spacing': true,
  kerning: true,
  'text-anchor': true,
  'text-decoration': true,
  'writing-mode': true,
  direction: true,
  'unicode-bidi': true,
  'dominant-baseline': true,
  'alignment-baseline': true,
  'baseline-shift': true,
  'white-space': true,
  textLength: true,
  lengthAdjust: true,
  startOffset: true,
  method: true,
  spacing: true,
  offset: true,
  'stop-color': true,
  'stop-opacity': true,
  'flood-color': true,
  'flood-opacity': true,
  'lighting-color': true,
  gradientUnits: true,
  gradientTransform: true,
  spreadMethod: true,
  patternUnits: true,
  patternContentUnits: true,
  patternTransform: true,
  clipPathUnits: true,
  maskUnits: true,
  maskContentUnits: true,
  markerWidth: true,
  markerHeight: true,
  markerUnits: true,
  refX: true,
  refY: true,
  orient: true,
  filterUnits: true,
  primitiveUnits: true,
  in: true,
  in2: true,
  result: true,
  mode: true,
  operator: true,
  type: true,
  values: true,
  tableValues: true,
  slope: true,
  intercept: true,
  amplitude: true,
  exponent: true,
  scale: true,
  baseFrequency: true,
  numOctaves: true,
  seed: true,
  stitchTiles: true,
  xChannelSelector: true,
  yChannelSelector: true,
  radius: true,
  stdDeviation: true,
  dx: true,
  dy: true,
  rotate: true,
  order: true,
  kernelMatrix: true,
  divisor: true,
  bias: true,
  targetX: true,
  targetY: true,
  edgeMode: true,
  preserveAlpha: true,
  surfaceScale: true,
  diffuseConstant: true,
  specularConstant: true,
  specularExponent: true,
  limitingConeAngle: true,
  pointsAtX: true,
  pointsAtY: true,
  pointsAtZ: true,
  k1: true,
  k2: true,
  k3: true,
  k4: true,
};

/** Presentation attributes parsed as CSS values for `url(...)` references. */
export const URL_ATTRIBUTES: Readonly<Record<string, true>> = Object.freeze({
  fill: true,
  stroke: true,
  filter: true,
  'clip-path': true,
  mask: true,
  'marker-start': true,
  'marker-mid': true,
  'marker-end': true,
});

const NUMBER_PATTERN = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
const LENGTH_PATTERN = new RegExp(String.raw`^\s*(${NUMBER_PATTERN})\s*([A-Za-z]*)\s*$`);
const PERCENT_PATTERN = new RegExp(String.raw`^\s*(${NUMBER_PATTERN})\s*%\s*$`);
const NUMBER_PATTERN_ONLY = new RegExp(String.raw`^\s*(${NUMBER_PATTERN})\s*$`);

/**
 * CSS pixel size of each absolute SVG length unit and whether librsvg applies
 * physical-DPI quadratic scaling (measured against pinned sharp 0.35.5).
 */
const LENGTH_UNITS: Readonly<Record<string, { readonly px: number; readonly physical: boolean }>> = {
  px: { px: 1, physical: false },
  pt: { px: 4 / 3, physical: true },
  pc: { px: 16, physical: true },
  mm: { px: 96 / 25.4, physical: true },
  cm: { px: 96 / 2.54, physical: true },
  in: { px: 96, physical: true },
};

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseSignedLength(raw: string | undefined): ParsedLength | undefined {
  if (raw === undefined) return undefined;
  const match = LENGTH_PATTERN.exec(raw);
  if (match === null) return undefined;
  const unit = (match[2] ?? '').toLowerCase();
  const scale = unit === '' ? { px: 1, physical: false } : LENGTH_UNITS[unit];
  if (scale === undefined) return undefined;
  const px = Number(match[1]) * scale.px;
  return Number.isFinite(px) ? { px, physical: scale.physical } : undefined;
}

export function parseLength(raw: string | undefined): ParsedLength | undefined {
  const parsed = parseSignedLength(raw);
  return parsed !== undefined && parsed.px > 0 ? parsed : undefined;
}

export function parseViewBox(raw: string | undefined): SvgViewBox | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.trim().split(/[\s,]+/);
  if (parts.length !== 4) return undefined;
  const [x, y, width, height] = parts.map(Number);
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return undefined;
  if (!positive(width) || !positive(height)) return undefined;
  return { x: x!, y: y!, width: width!, height: height! };
}

export function namespaceFault(uri: string, name: string): SvgRefusal {
  if (uri === XINCLUDE_NAMESPACE) {
    return { reason: 'svg-xinclude', detail: `${name}: XInclude is not part of the static subset` };
  }
  return { reason: 'svg-foreign', detail: `${name}: unsupported namespace ${JSON.stringify(uri)}` };
}

/** Validate one SVG attribute against namespace, allowlist, CSS, and workload limits. */
export function checkAttribute(
  element: string,
  attribute: SaxesAttributeNS,
  limits: SvgLimits,
  regionUnits: FilterRegionUnits = 'user',
): SvgRefusal | undefined {
  const { local, uri, value } = attribute;
  const where = `${element}@${attribute.prefix === '' ? local : `${attribute.prefix}:${local}`}`;

  if (uri === XMLNS_NAMESPACE) return undefined;

  if (/^on[a-z]+$/i.test(local)) {
    return { reason: 'svg-script', detail: `${where}: event handler attribute` };
  }

  if (uri === XLINK_NAMESPACE) {
    if (local === 'href') return inspectReference(value, where);
    if (local === 'title' || local === 'role') return undefined;
    return { reason: 'svg-foreign', detail: `${where}: unsupported attribute namespace ${JSON.stringify(uri)}` };
  }
  if (uri === XML_NAMESPACE) {
    if (local === 'lang' || local === 'space') return undefined;
    if (local === 'base') {
      return { reason: 'svg-external', detail: `${where}: xml:base changes how references resolve` };
    }
    return { reason: 'svg-unsafe', detail: `${where}: unsupported xml attribute` };
  }
  if (uri !== '' && uri !== SVG_NAMESPACE) {
    return { reason: 'svg-foreign', detail: `${where}: unsupported attribute namespace ${JSON.stringify(uri)}` };
  }

  if (local === 'href') return inspectReference(value, where);
  if (local === 'style') {
    if (value.length > limits.maxStyleCharacters) {
      return {
        reason: 'svg-workload',
        detail: `${where}: more than ${limits.maxStyleCharacters} characters of CSS`,
      };
    }
    return inspectStyleAttribute(value);
  }

  if (local.startsWith('data-') || local.startsWith('aria-')) return undefined;

  if (ALLOWED_ATTRIBUTES[local] !== true) {
    return { reason: 'svg-unsafe', detail: `${where}: attribute is not part of the static subset` };
  }

  if (URL_ATTRIBUTES[local] === true) {
    const refusal = inspectPresentationAttribute(local, value, where);
    if (refusal !== undefined) return refusal;
  }

  if (local === 'type' && element === 'style') {
    const type = value.trim().toLowerCase();
    if (type !== '' && type !== 'text/css') return { reason: 'svg-css', detail: `${where}: ${JSON.stringify(value)}` };
  }

  if (local === 'stdDeviation') {
    for (const part of value.trim().split(/[\s,]+/)) {
      const number = Number(part);
      if (!Number.isFinite(number) || number < 0) {
        return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)}` };
      }
      if (number > limits.maxStdDeviation) {
        return { reason: 'svg-workload', detail: `${where}: ${number} exceeds ${limits.maxStdDeviation}` };
      }
    }
  }

  if (local === 'order' && element === 'feConvolveMatrix') {
    const order = value.trim().split(/[\s,]+/).map(Number);
    if (order.length < 1 || order.length > 2 || order.some((part) => !Number.isInteger(part) || part < 1)) {
      return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)}` };
    }
    const entries = order.length === 1 ? order[0]! * order[0]! : order[0]! * order[1]!;
    if (entries > limits.maxKernelEntries) {
      return { reason: 'svg-workload', detail: `${where}: ${entries} kernel entries exceeds ${limits.maxKernelEntries}` };
    }
  }

  if (local === 'kernelMatrix' && value.trim().split(/[\s,]+/).length > limits.maxKernelEntries) {
    return { reason: 'svg-workload', detail: `${where}: a kernel larger than ${limits.maxKernelEntries} entries` };
  }

  if (local === 'numOctaves') {
    const match = NUMBER_PATTERN_ONLY.exec(value);
    const octaves = match === null ? Number.NaN : Number(match[1]);
    if (!Number.isInteger(octaves) || octaves < 0) {
      return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)} is not a non-negative integer` };
    }
    if (octaves > limits.maxTurbulenceOctaves) {
      return { reason: 'svg-workload', detail: `${where}: ${octaves} exceeds ${limits.maxTurbulenceOctaves} octaves` };
    }
  }

  const regionAttribute = local === 'x' || local === 'y' || local === 'width' || local === 'height';
  const regionElement =
    element === 'filter' ||
    (element.startsWith('fe') && element !== 'fePointLight' && element !== 'feSpotLight');
  if (regionElement && regionAttribute) {
    return checkFilterRegionAttribute(local, value, where, limits, regionUnits);
  }

  return undefined;
}

function checkFilterRegionAttribute(
  local: string,
  value: string,
  where: string,
  limits: SvgLimits,
  regionUnits: FilterRegionUnits,
): SvgRefusal | undefined {
  const size = local === 'width' || local === 'height';
  const percent = PERCENT_PATTERN.exec(value);
  if (percent !== null) {
    const number = Number(percent[1]);
    if (!Number.isFinite(number)) {
      return { reason: 'svg-workload', detail: `${where}: ${JSON.stringify(value)} exceeds the filter-region budget` };
    }
    if (size && number < 0) {
      return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)} is negative` };
    }
    if (Math.abs(number) > limits.maxFilterRegionPercent) {
      return { reason: 'svg-workload', detail: `${where}: ${JSON.stringify(value)} exceeds the filter-region budget` };
    }
    return undefined;
  }

  const absolute = parseSignedLength(value);
  if (absolute === undefined) {
    return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)} is not a filter-region length` };
  }
  if (size && absolute.px < 0) {
    return { reason: 'svg-invalid', detail: `${where}: ${JSON.stringify(value)} is negative` };
  }
  if (regionUnits === 'bounding' && Math.abs(absolute.px) * 100 > limits.maxFilterRegionPercent) {
    return { reason: 'svg-workload', detail: `${where}: ${JSON.stringify(value)} exceeds the filter-region budget` };
  }
  // User-unit ceiling is strictly exclusive (`< maxFilterRegion`).
  if (Math.abs(absolute.px) >= limits.maxFilterRegion) {
    return { reason: 'svg-workload', detail: `${where}: ${JSON.stringify(value)} exceeds the filter-region budget` };
  }
  return undefined;
}
