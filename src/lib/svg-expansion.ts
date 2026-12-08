/**
 * SVG `<use>` and reference-graph expansion bound, including CSS selector
 * attribution, inherited paint/marker propagation, and geometry-derived marker
 * placement counts.
 *
 * Counts the upper bound on rendered instances librsvg would execute before
 * allocating a surface. Unreferenced definition containers contribute nothing
 * until reached via `<use>`, `url(#id)`, or a template `href`. Cycles return
 * `Infinity`.
 */

import type { StaticDeclaration, StaticSelector, StaticStyleRule } from './svg-css.ts';

/**
 * Inherited URL-bearing properties tracked by slot index.
 *
 * Non-inherited references (`filter`, `clip-path`, `mask`, `href`) stay local
 * to the declaring element. `marker` expands to the three marker slots.
 * `cursor` is tracked conservatively to keep the inheritance table closed.
 */
const INHERITED_REFERENCE_SLOTS: Readonly<Record<string, number>> = {
  fill: 0,
  stroke: 1,
  'marker-start': 2,
  'marker-mid': 3,
  'marker-end': 4,
  cursor: 5,
};

const INHERITED_REFERENCE_PROPERTIES: readonly string[] = [
  'fill',
  'stroke',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
];

/** The three properties the `marker` shorthand declares. */
const MARKER_PROPERTIES: readonly string[] = ['marker-start', 'marker-mid', 'marker-end'];

const PAINTED_ELEMENTS: Readonly<Record<string, true>> = {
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
};

const NON_RENDERED_CONTAINERS: Readonly<Record<string, true>> = {
  defs: true,
  symbol: true,
  clipPath: true,
  mask: true,
  pattern: true,
  linearGradient: true,
  radialGradient: true,
  filter: true,
  marker: true,
  style: true,
  title: true,
  desc: true,
  view: true,
};

/** One element's declarations, merged per property across attributes and rules. */
export interface ReferenceDeclarations {
  readonly references: string[];
  defers: boolean;
  /**
   * True only when every declaration of the property provably paints no
   * resource. Merging is `&&` because cascade order is not modeled here: one
   * non-suppressing declaration keeps any ancestor reference reachable.
   */
  suppresses: boolean;
}

/** Marker placements one shape's geometry can produce. */
interface MarkerPlacements {
  readonly start: number;
  readonly mid: number;
  readonly end: number;
}

const NO_MARKER_PLACEMENTS: MarkerPlacements = Object.freeze({ start: 0, mid: 0, end: 0 });

/** Raw shape geometry attributes retained until `<use>` expansion runs. */
export interface MarkerGeometry {
  readonly points: string | undefined;
  readonly d: string | undefined;
}

/** Recorded document tree consumed by `<use>` expansion budgeting. */
export interface SvgExpansionGraph {
  readonly nodes: readonly string[];
  readonly useTargets: readonly (string | undefined)[];
  readonly children: readonly (readonly number[])[];
  readonly parents: readonly (number | undefined)[];
  readonly ids: readonly (string | undefined)[];
  readonly classes: readonly (readonly string[] | undefined)[];
  readonly idNodes: ReadonlyMap<string, number>;
  readonly markerGeometry: readonly (MarkerGeometry | undefined)[];
  /**
   * Mutable per-node declaration table owned by one `inspectSvg` run; style
   * rule attribution merges into this table in place to avoid cloning O(N) maps.
   */
  readonly declarations: (Map<string, ReferenceDeclarations> | undefined)[];
  readonly styleRules: readonly StaticStyleRule[];
}

const NUMBER_PATTERN = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
const NUMBER_TOKEN_PATTERN = new RegExp(NUMBER_PATTERN, 'g');
const PATH_TOKEN_PATTERN = new RegExp(`[MmZzLlHhVvCcSsQqTtAa]|${NUMBER_PATTERN}`, 'g');
const PATH_COMMAND_PATTERN = /^[MmZzLlHhVvCcSsQqTtAa]$/;

/** Record one declaration onto `declarations[index]`, merging repeated properties. */
export function recordReferenceDeclaration(
  declarations: (Map<string, ReferenceDeclarations> | undefined)[],
  index: number,
  declaration: StaticDeclaration,
): void {
  const names = declaration.property === 'marker' ? MARKER_PROPERTIES : [declaration.property];
  const map = (declarations[index] ??= new Map());
  for (const name of names) {
    const existing = map.get(name);
    if (existing === undefined) {
      map.set(name, {
        references: [...declaration.references],
        defers: declaration.defers,
        suppresses: declaration.suppresses,
      });
    } else {
      existing.references.push(...declaration.references);
      existing.defers ||= declaration.defers;
      existing.suppresses &&= declaration.suppresses;
    }
  }
}

function numericTokens(raw: string | undefined): number {
  if (raw === undefined) return 0;
  return raw.match(NUMBER_TOKEN_PATTERN)?.length ?? 0;
}

function tokenizePathData(pathData: string): readonly string[] | undefined {
  const tokens: string[] = [];
  let consumed = 0;
  for (const match of pathData.matchAll(PATH_TOKEN_PATTERN)) {
    const index = match.index;
    if (!/^[\s,]*$/.test(pathData.slice(consumed, index))) return undefined;
    tokens.push(match[0]);
    consumed = index + match[0].length;
  }
  if (!/^[\s,]*$/.test(pathData.slice(consumed))) return undefined;
  return tokens;
}

function fallbackPathPlacements(pathData: string): MarkerPlacements {
  const vertices = Math.max(1, numericTokens(pathData));
  const subpaths = Math.max(1, (pathData.match(/[Mm]/g) ?? []).length);
  return { start: subpaths, mid: vertices, end: subpaths };
}

function pathMarkerPlacements(pathData: string | undefined): MarkerPlacements {
  if (pathData === undefined) return { start: 1, mid: 0, end: 1 };
  const tokens = tokenizePathData(pathData);
  if (tokens === undefined) return fallbackPathPlacements(pathData);
  if (tokens.length === 0) return { start: 1, mid: 0, end: 1 };

  let subpaths = 0;
  let interior = 0;
  let currentVertices = 0;
  const finishSubpath = (closed: boolean): void => {
    // Closepath appends the initial vertex, turning the previous endpoint into
    // an interior vertex when the subpath has >= 2 vertices (measured in librsvg).
    if (currentVertices > 0) {
      interior += Math.max(0, currentVertices + (closed ? 1 : 0) - 2);
    }
    currentVertices = 0;
  };
  const beginSubpath = (): void => {
    finishSubpath(false);
    subpaths += 1;
  };
  const segmentBound = (letter: string, numbers: number): number => {
    switch (letter) {
      case 'A':
      case 'a':
        // Arc flags can pack without separators (e.g. `0110`), so dividing by 7
        // would under-count; every arc consumes at least `rx ry rotation`.
        return Math.ceil(numbers / 3);
      case 'H':
      case 'h':
      case 'V':
      case 'v':
        return numbers;
      case 'C':
      case 'c':
        return Math.ceil(numbers / 6);
      case 'S':
      case 's':
      case 'Q':
      case 'q':
        return Math.ceil(numbers / 4);
      default:
        return Math.ceil(numbers / 2);
    }
  };

  let at = 0;
  while (at < tokens.length) {
    const letter = tokens[at]!;
    at += 1;
    if (!PATH_COMMAND_PATTERN.test(letter)) return fallbackPathPlacements(pathData);
    if (letter === 'Z' || letter === 'z') {
      finishSubpath(true);
      continue;
    }
    const first = at;
    while (at < tokens.length && !PATH_COMMAND_PATTERN.test(tokens[at]!)) at += 1;
    const numbers = at - first;
    if (letter === 'M' || letter === 'm') {
      beginSubpath();
      currentVertices += Math.max(1, Math.ceil(numbers / 2));
    } else {
      if (currentVertices === 0) {
        beginSubpath();
        // A drawing command after closepath resumes at the initial point.
        currentVertices = 1;
      }
      currentVertices += Math.max(1, segmentBound(letter, numbers));
    }
  }
  finishSubpath(false);
  if (subpaths === 0) subpaths = 1;
  return { start: subpaths, mid: interior, end: subpaths };
}

function markerPlacementsFor(
  element: string,
  points: string | undefined,
  pathData: string | undefined,
): MarkerPlacements | undefined {
  switch (element) {
    case 'line':
      return { start: 1, mid: 0, end: 1 };
    case 'polyline': {
      const numbers = numericTokens(points);
      if (numbers === 0) return { start: 1, mid: 0, end: 1 };
      const vertices = Math.ceil(numbers / 2);
      return { start: 1, mid: Math.max(0, vertices - 2), end: 1 };
    }
    case 'polygon': {
      const numbers = numericTokens(points);
      if (numbers === 0) return { start: 1, mid: 0, end: 1 };
      const vertices = Math.ceil(numbers / 2);
      // Polygon closes back to its first point (librsvg places marker-end there),
      // making every listed vertex after the first interior.
      return { start: 1, mid: Math.max(0, vertices - 1), end: 1 };
    }
    case 'path':
      return pathMarkerPlacements(pathData);
    default:
      return undefined;
  }
}

/**
 * Propagate one static selector left-to-right in O(length * elements), avoiding
 * exponential ancestor-path backtracking on nested trees.
 */
function markSelectorMatches(
  selector: StaticSelector,
  names: readonly string[],
  ids: readonly (string | undefined)[],
  classes: readonly (readonly string[] | undefined)[],
  parents: readonly (number | undefined)[],
  into: Uint8Array,
): void {
  const elements = names.length;
  const matchesCompound = (compound: StaticSelector[number], at: number): boolean => {
    if (compound.name !== undefined && names[at] !== compound.name) return false;
    if (compound.id !== undefined && ids[at] !== compound.id) return false;
    for (const name of compound.classes) {
      if (classes[at]?.includes(name) !== true) return false;
    }
    return true;
  };
  let matched = new Uint8Array(elements);
  for (let at = 0; at < elements; at += 1) {
    if (matchesCompound(selector[0]!, at)) matched[at] = 1;
  }
  for (let step = 1; step < selector.length; step += 1) {
    const next = new Uint8Array(elements);
    const compound = selector[step]!;
    if (compound.combinator === '>') {
      for (let at = 0; at < elements; at += 1) {
        const parent = parents[at];
        if (parent !== undefined && matched[parent] === 1 && matchesCompound(compound, at)) next[at] = 1;
      }
    } else {
      // Parents always precede children in `nodes`, so one ascending pass
      // propagates ancestor matches without walking upward per node.
      const ancestorMatched = new Uint8Array(elements);
      for (let at = 0; at < elements; at += 1) {
        const parent = parents[at];
        const inherited = parent !== undefined && (matched[parent] === 1 || ancestorMatched[parent] === 1);
        ancestorMatched[at] = inherited ? 1 : 0;
        if (inherited && matchesCompound(compound, at)) next[at] = 1;
      }
    }
    matched = next;
  }
  for (let at = 0; at < elements; at += 1) {
    if (matched[at] === 1) into[at] = 1;
  }
}

function attributeStyleRules(graph: SvgExpansionGraph): void {
  const attributable = (declaration: StaticDeclaration): boolean =>
    declaration.references.length > 0 ||
    declaration.defers ||
    declaration.property === 'marker' ||
    INHERITED_REFERENCE_SLOTS[declaration.property] !== undefined;
  const matched = new Uint8Array(graph.nodes.length);
  for (const rule of graph.styleRules) {
    const declarationsToApply = rule.declarations.filter(attributable);
    if (declarationsToApply.length === 0) continue;
    matched.fill(0);
    for (const selector of rule.selectors) {
      markSelectorMatches(selector, graph.nodes, graph.ids, graph.classes, graph.parents, matched);
    }
    for (let index = 0; index < graph.nodes.length; index += 1) {
      if (matched[index] !== 1) continue;
      for (const declaration of declarationsToApply) {
        recordReferenceDeclaration(graph.declarations, index, declaration);
      }
    }
  }
}

/**
 * Compute the upper-bound rendered instance count produced by expanding `<use>`
 * and same-document references from the document root (`0`).
 */
export function countExpandedUseInstances(graph: SvgExpansionGraph): number {
  if (graph.styleRules.length > 0) attributeStyleRules(graph);
  const { nodes, useTargets, children, declarations, parents, idNodes } = graph;
  const placements = graph.markerGeometry.map((geometry, index) =>
    geometry === undefined ? undefined : markerPlacementsFor(nodes[index]!, geometry.points, geometry.d),
  );

  const slotsCount = INHERITED_REFERENCE_PROPERTIES.length;
  const emptySlots: readonly (readonly string[] | undefined)[] = [];
  const slots: (readonly (readonly string[] | undefined)[])[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const parent = parents[index];
    const inherited = parent === undefined ? emptySlots : slots[parent]!;
    const own = declarations[index];
    let context = inherited;
    if (own !== undefined) {
      let copy: (readonly string[] | undefined)[] | undefined;
      for (const [property, slot] of Object.entries(INHERITED_REFERENCE_SLOTS)) {
        const declared = own.get(property);
        if (declared === undefined) continue;
        copy ??= [...inherited];
        // Only a provably non-reference paint suppresses inherited references;
        // invalid or deferring paints keep ancestor references reachable.
        copy[slot] = declared.suppresses
          ? declared.references
          : [...(inherited[slot] ?? []), ...declared.references];
      }
      if (copy !== undefined) context = copy;
    }
    slots.push(context);
  }

  const paints = (index: number): boolean => PAINTED_ELEMENTS[nodes[index] ?? ''] === true;

  const markerSlotPlacements = (index: number, slot: number): number => {
    if (slot !== 2 && slot !== 3 && slot !== 4) return 1;
    const marker = placements[index];
    if (marker === undefined) return 0;
    return slot === 2 ? marker.start : slot === 3 ? marker.mid : marker.end;
  };

  interface WeightedReference {
    readonly reference: string;
    readonly multiplier: number;
  }

  const ownReferences = (index: number): readonly WeightedReference[] => {
    const own = declarations[index];
    if (own === undefined) return [];
    const painted = paints(index);
    const accumulated: WeightedReference[] = [];
    for (const [property, declared] of own) {
      if (declared.references.length === 0) continue;
      const slot = INHERITED_REFERENCE_SLOTS[property];
      if (!painted && slot !== undefined) continue;
      const multiplier = slot === undefined ? 1 : markerSlotPlacements(index, slot);
      if (multiplier === 0) continue;
      for (const reference of declared.references) accumulated.push({ reference, multiplier });
    }
    return accumulated;
  };

  const inheritedReferences = (index: number): readonly WeightedReference[] => {
    if (!paints(index)) return [];
    const own = declarations[index];
    const parent = parents[index];
    const inherited = parent === undefined ? emptySlots : slots[parent]!;
    const accumulated: WeightedReference[] = [];
    for (let slot = 0; slot < slotsCount; slot += 1) {
      const declared = own?.get(INHERITED_REFERENCE_PROPERTIES[slot]!);
      if (declared !== undefined && declared.suppresses) continue;
      const references = inherited[slot];
      if (references === undefined || references.length === 0) continue;
      const multiplier = markerSlotPlacements(index, slot);
      if (multiplier === 0) continue;
      for (const reference of references) accumulated.push({ reference, multiplier });
    }
    return accumulated;
  };

  interface PaintedSummary {
    readonly painted: number;
    readonly start: number;
    readonly mid: number;
    readonly end: number;
  }
  const paintedSummaries = new Map<number, PaintedSummary>();
  const painting = new Set<number>();
  const paintedSummary = (index: number): PaintedSummary => {
    const memo = paintedSummaries.get(index);
    if (memo !== undefined) return memo;
    if (painting.has(index)) {
      return {
        painted: Number.POSITIVE_INFINITY,
        start: Number.POSITIVE_INFINITY,
        mid: Number.POSITIVE_INFINITY,
        end: Number.POSITIVE_INFINITY,
      };
    }
    painting.add(index);
    const marker = placements[index] ?? NO_MARKER_PLACEMENTS;
    let painted = paints(index) ? 1 : 0;
    let start = marker.start;
    let mid = marker.mid;
    let end = marker.end;
    const add = (summary: PaintedSummary): void => {
      painted += summary.painted;
      start += summary.start;
      mid += summary.mid;
      end += summary.end;
    };
    for (const child of children[index] ?? []) {
      if (NON_RENDERED_CONTAINERS[nodes[child] ?? ''] === true) continue;
      add(paintedSummary(child));
    }
    const target = useTargets[index];
    if (target !== undefined) {
      const targetIndex = idNodes.get(target);
      if (targetIndex !== undefined) add(paintedSummary(targetIndex));
    }
    painting.delete(index);
    const summary = { painted, start, mid, end };
    paintedSummaries.set(index, summary);
    return summary;
  };

  const expansion = new Map<number, number>();
  const counted = new Map<number, number>();
  const visiting = new Set<number>();

  const countRendered = (index: number): number => {
    const memo = counted.get(index);
    if (memo !== undefined) return memo;
    if (visiting.has(index)) return Number.POSITIVE_INFINITY;
    visiting.add(index);
    let total = 0;
    const target = useTargets[index];
    if (target !== undefined) {
      total = 1 + expand(target);
      const targetIndex = idNodes.get(target);
      const summary =
        targetIndex === undefined
          ? { painted: 0, start: 0, mid: 0, end: 0 }
          : paintedSummary(targetIndex);
      let propagated = 0;
      for (let slot = 0; slot < slotsCount; slot += 1) {
        const references = slots[index]![slot];
        if (references === undefined) continue;
        const multiplier =
          slot === 2 ? summary.start : slot === 3 ? summary.mid : slot === 4 ? summary.end : summary.painted;
        if (multiplier === 0) continue;
        for (const reference of references) propagated += expand(reference) * multiplier;
      }
      total += propagated;
    }
    for (const child of children[index] ?? []) {
      if (NON_RENDERED_CONTAINERS[nodes[child] ?? ''] === true) continue;
      total += countRendered(child);
    }
    for (const { reference, multiplier } of ownReferences(index)) {
      total += expand(reference) * multiplier;
    }
    for (const { reference, multiplier } of inheritedReferences(index)) {
      total += expand(reference) * multiplier;
    }
    visiting.delete(index);
    counted.set(index, total);
    return total;
  };

  const expand = (id: string): number => {
    const index = idNodes.get(id);
    if (index === undefined) return 0;
    const memo = expansion.get(index);
    if (memo !== undefined) return memo;
    const total = countRendered(index);
    expansion.set(index, total);
    return total;
  };

  return countRendered(0);
}
