/**
 * Static, self-contained SVG subset policy: namespace-aware XML inspection,
 * CSS validation, `<use>` expansion budgeting, and render-dimension extraction.
 *
 * Policy only — reads bytes, never paths, and never invokes the rasterizer.
 * `svg-render.ts` consumes accepted `SvgSource` metadata to rasterize WebP.
 */

import { SaxesParser, type SaxesTagNS } from 'saxes';
import {
  analyzeStyleSheet,
  declarationReferences,
  presentationDeclaration,
  type StaticStyleRule,
} from './svg-css.ts';
import {
  countExpandedUseInstances,
  recordReferenceDeclaration,
  type MarkerGeometry,
  type ReferenceDeclarations,
} from './svg-expansion.ts';
import {
  ALLOWED_ELEMENTS,
  SVG_NAMESPACE,
  SVG_POLICY_LIMITS,
  URL_ATTRIBUTES,
  XLINK_NAMESPACE,
  checkAttribute,
  namespaceFault,
  parseLength,
  parseViewBox,
  type FilterRegionUnits,
  type ParsedLength,
  type SvgLimits,
  type SvgViewBox,
} from './svg-rules.ts';
import type { SvgRefusal } from './svg-refusal.ts';

export { SVG_POLICY_LIMITS, type SvgLimits };

/** The facts an accepted document contributes to the render decision. */
export interface SvgSource {
  readonly width?: number;
  readonly height?: number;
  readonly declaredSize: boolean;
  /**
   * `linear` for unitless/`px`/percentage sizes, `physical` for
   * `pt`/`pc`/`mm`/`cm`/`in`. Measured on pinned sharp 0.35.5: physical units
   * scale quadratically with `density`, so `svg-render.ts` selects its density
   * formula from this flag.
   */
  readonly sizeScale: 'linear' | 'physical';
  readonly text: readonly string[];
}

/** What inspecting one candidate produced. */
export type SvgInspection =
  | { readonly ok: true; readonly source: SvgSource }
  | { readonly ok: false; readonly refusal: SvgRefusal };

function decodeDocument(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Read an attribute by `(namespace URI, local name)`; namespace order preserves SVG `href` precedence. */
function attributeValue(
  tag: SaxesTagNS,
  local: string,
  namespaces: readonly string[],
): string | undefined {
  for (const namespace of namespaces) {
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.local === local && attribute.uri === namespace) return attribute.value;
    }
  }
  return undefined;
}

/**
 * Inspect one SVG candidate: the single security decision of Goal 0012.
 *
 * @param bytes Already-authorized source bytes; never a path.
 * @param limits Finite work limits (tests may inject smaller ones).
 */
export function inspectSvg(bytes: Uint8Array, limits: SvgLimits = SVG_POLICY_LIMITS): SvgInspection {
  const text = decodeDocument(bytes);
  if (text === undefined) {
    return { ok: false, refusal: { reason: 'svg-invalid', detail: 'not a UTF-8 XML document' } };
  }

  let refusal: SvgRefusal | undefined;
  let rootSeen = false;
  let elements = 0;
  let depth = 0;
  let uses = 0;
  let filterPrimitives = 0;
  let textDepth = 0;
  let styleDepth = 0;
  let titleDescDepth = 0;
  const textBuffers: string[] = [];
  let styleBuffer = '';
  const textRuns: string[] = [];
  let textCharacters = 0;
  let rootWidth: ParsedLength | undefined;
  let rootHeight: ParsedLength | undefined;
  let rootViewBox: SvgViewBox | undefined;

  const nodes: string[] = [];
  const useTargets: (string | undefined)[] = [];
  const markerGeometry: (MarkerGeometry | undefined)[] = [];
  const childNodes: number[][] = [];
  const elementParents: (number | undefined)[] = [];
  const elementIds: (string | undefined)[] = [];
  const elementClasses: (readonly string[] | undefined)[] = [];
  const declarations: (Map<string, ReferenceDeclarations> | undefined)[] = [];
  const styleRules: StaticStyleRule[] = [];
  const filterPrimitiveBounding: boolean[] = [];
  const elementStack: number[] = [];
  const idNodes = new Map<string, number>();

  const filterRegionUnits = (): FilterRegionUnits => {
    for (let at = elementStack.length - 1; at >= 0; at -= 1) {
      const ancestor = elementStack[at]!;
      if (nodes[ancestor] === 'filter') return filterPrimitiveBounding[ancestor] === true ? 'bounding' : 'user';
    }
    return 'user';
  };

  const fail = (fault: SvgRefusal): void => {
    if (refusal === undefined) refusal = fault;
  };

  const appendCharacterData = (value: string): void => {
    if (refusal !== undefined) return;
    if (styleDepth > 0) {
      // Buffer across entity/CDATA splits so `<style>` parses as one sheet on close.
      styleBuffer += value;
      if (styleBuffer.length > limits.maxStyleCharacters) {
        fail({ reason: 'svg-workload', detail: `more than ${limits.maxStyleCharacters} characters of CSS` });
      }
      return;
    }
    if (textDepth > 0 && titleDescDepth === 0) {
      const index = textBuffers.length - 1;
      if (index >= 0) textBuffers[index] = (textBuffers[index] ?? '') + value;
      textCharacters += value.length;
      if (textCharacters > limits.maxTextCharacters) {
        fail({ reason: 'svg-workload', detail: `more than ${limits.maxTextCharacters} characters of text` });
      }
    }
  };

  const parser = new SaxesParser({ xmlns: true, position: true });

  parser.on('error', (error) => {
    const entity = /entit/i.test(error.message);
    fail({
      reason: entity ? 'svg-doctype' : 'svg-invalid',
      detail: error.message.split('\n')[0] ?? 'XML parse error',
    });
  });

  parser.on('doctype', () => {
    fail({ reason: 'svg-doctype', detail: 'a DOCTYPE declaration; DTDs and entity declarations are refused' });
  });

  parser.on('processinginstruction', (instruction) => {
    fail(
      instruction.target.toLowerCase() === 'xml-stylesheet'
        ? { reason: 'svg-external', detail: 'an xml-stylesheet processing instruction' }
        : { reason: 'svg-unsafe', detail: `processing instruction <?${instruction.target}?>` },
    );
  });

  parser.on('opentag', (tag: SaxesTagNS) => {
    if (refusal !== undefined) return;
    elements += 1;
    depth += 1;
    if (elements > limits.maxElements) {
      fail({ reason: 'svg-workload', detail: `more than ${limits.maxElements} elements` });
      return;
    }
    if (depth > limits.maxDepth) {
      fail({ reason: 'svg-workload', detail: `nesting deeper than ${limits.maxDepth} elements` });
      return;
    }

    const local = tag.local;
    if (!rootSeen) {
      rootSeen = true;
      if (local !== 'svg') {
        fail({ reason: 'svg-invalid', detail: `root element is <${tag.name}>, not <svg>` });
        return;
      }
      if (tag.uri === '') {
        fail({
          reason: 'svg-unsafe',
          detail: 'the root <svg> has no namespace; add xmlns="http://www.w3.org/2000/svg"',
        });
        return;
      }
      if (tag.uri !== SVG_NAMESPACE) {
        fail(namespaceFault(tag.uri, `<${tag.name}>`));
        return;
      }
      rootViewBox = parseViewBox(attributeValue(tag, 'viewBox', ['']));
      rootWidth = parseLength(attributeValue(tag, 'width', ['']));
      rootHeight = parseLength(attributeValue(tag, 'height', ['']));
    } else if (tag.uri !== SVG_NAMESPACE) {
      fail(namespaceFault(tag.uri, `<${tag.name}>`));
      return;
    }

    // Refuse active/forbidden constructs by element name before attribute checks
    // so diagnostics point authors at the element rather than its attributes.
    if (local === 'script') {
      fail({ reason: 'svg-script', detail: '<script> is active content' });
      return;
    }
    if (local === 'foreignObject') {
      fail({ reason: 'svg-foreign', detail: '<foreignObject> is not part of the static subset' });
      return;
    }
    if (local.startsWith('animate') || local === 'set' || local === 'discard') {
      fail({ reason: 'svg-animation', detail: `<${local}> animates the drawing` });
      return;
    }
    if (local === 'metadata') {
      fail({ reason: 'svg-unsafe', detail: '<metadata> is not drawn; delete the metadata block' });
      return;
    }
    if (local === 'style' && styleDepth > 0) {
      fail({
        reason: 'svg-css',
        detail: '<style> inside <style> is not part of the static subset; nested stylesheets are refused',
      });
      return;
    }

    // Check attributes before the element allowlist so `<image href="data:…">`
    // reports `svg-data` / `svg-external` rather than a generic unsupported tag.
    const regionUnits: FilterRegionUnits =
      local === 'filter'
        ? (attributeValue(tag, 'filterUnits', ['']) ?? '').trim() === 'userSpaceOnUse'
          ? 'user'
          : 'bounding'
        : local.startsWith('fe')
          ? filterRegionUnits()
          : 'user';
    for (const attribute of Object.values(tag.attributes)) {
      const attributeRefusal = checkAttribute(local, attribute, limits, regionUnits);
      if (attributeRefusal !== undefined) {
        fail(attributeRefusal);
        return;
      }
    }

    if (local === 'image' || local === 'feImage') {
      fail({
        reason: 'svg-external',
        detail: `<${local}> loads a resource into the drawing; embed pictures with ordinary Markdown instead`,
      });
      return;
    }
    if (ALLOWED_ELEMENTS[local] !== true) {
      fail({ reason: 'svg-unsafe', detail: `<${local}> is not part of the static subset` });
      return;
    }
    if (local === 'use') {
      uses += 1;
      if (uses > limits.maxUses) {
        fail({ reason: 'svg-workload', detail: `more than ${limits.maxUses} <use> references` });
        return;
      }
    }
    if (local.startsWith('fe')) filterPrimitives += 1;
    if (filterPrimitives > limits.maxFilterPrimitives) {
      fail({ reason: 'svg-workload', detail: `more than ${limits.maxFilterPrimitives} filter primitives` });
      return;
    }

    const nodeIndex = nodes.length;
    nodes.push(local);
    useTargets.push(undefined);
    markerGeometry.push(
      local === 'path' || local === 'polyline' || local === 'polygon' || local === 'line'
        ? { points: attributeValue(tag, 'points', ['']), d: attributeValue(tag, 'd', ['']) }
        : undefined,
    );
    childNodes.push([]);
    const parentNode = elementStack.at(-1);
    if (parentNode !== undefined) childNodes[parentNode]!.push(nodeIndex);
    elementStack.push(nodeIndex);
    elementParents.push(parentNode);

    const elementId = attributeValue(tag, 'id', ['']);
    elementIds.push(elementId);
    const elementClass = attributeValue(tag, 'class', ['']);
    elementClasses.push(
      elementClass === undefined
        ? undefined
        : elementClass.split(/[\t\n\f\r ]+/).filter((name) => name !== ''),
    );
    if (elementId !== undefined && !idNodes.has(elementId)) idNodes.set(elementId, nodeIndex);

    const href = attributeValue(tag, 'href', ['', SVG_NAMESPACE, XLINK_NAMESPACE]);
    if (local === 'use') {
      if (href !== undefined && href.startsWith('#') && href.length > 1) {
        useTargets[nodeIndex] = href.slice(1);
      }
    } else if (href !== undefined && href.startsWith('#') && href.length > 1) {
      recordReferenceDeclaration(declarations, nodeIndex, {
        property: 'href',
        references: [href.slice(1)],
        defers: false,
        suppresses: false,
      });
    }

    filterPrimitiveBounding.push(
      local === 'filter' &&
        (attributeValue(tag, 'primitiveUnits', ['']) ?? '').trim() === 'objectBoundingBox',
    );

    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri !== '' && attribute.uri !== SVG_NAMESPACE) continue;
      if (URL_ATTRIBUTES[attribute.local] === true) {
        recordReferenceDeclaration(
          declarations,
          nodeIndex,
          presentationDeclaration(attribute.local, attribute.value),
        );
      } else if (attribute.local === 'style') {
        for (const declaration of declarationReferences(attribute.value)) {
          recordReferenceDeclaration(declarations, nodeIndex, declaration);
        }
      }
    }

    if (local === 'style') {
      styleDepth += 1;
      styleBuffer = '';
    }
    if (local === 'title' || local === 'desc') titleDescDepth += 1;
    if (local === 'text') {
      textDepth += 1;
      textBuffers.push('');
    }
  });

  parser.on('text', appendCharacterData);
  parser.on('cdata', appendCharacterData);

  parser.on('closetag', (tag: SaxesTagNS) => {
    if (depth > 0) depth -= 1;
    if (elementStack.length > 0) elementStack.pop();
    if (refusal !== undefined) {
      if (tag.local === 'style' && styleDepth > 0) {
        styleDepth -= 1;
        styleBuffer = '';
      }
      if ((tag.local === 'title' || tag.local === 'desc') && titleDescDepth > 0) titleDescDepth -= 1;
      if (tag.local === 'text' && textDepth > 0) {
        textDepth -= 1;
        textBuffers.pop();
      }
      return;
    }
    if (tag.local === 'style' && styleDepth > 0) {
      styleDepth -= 1;
      const analysis = analyzeStyleSheet(styleBuffer);
      if (!analysis.ok) {
        fail(analysis.refusal);
      } else {
        styleRules.push(...analysis.rules);
      }
      styleBuffer = '';
    }
    if ((tag.local === 'title' || tag.local === 'desc') && titleDescDepth > 0) titleDescDepth -= 1;
    if (tag.local === 'text' && textDepth > 0) {
      textDepth -= 1;
      const run = textBuffers.pop() ?? '';
      if (run !== '') {
        const parent = textBuffers.length - 1;
        if (parent >= 0) textBuffers[parent] = (textBuffers[parent] ?? '') + run;
        else textRuns.push(run);
      }
    }
  });

  try {
    parser.write(text).close();
  } catch (error) {
    fail({
      reason: 'svg-invalid',
      detail: error instanceof Error ? error.message.split('\n')[0]! : String(error),
    });
  }

  if (refusal !== undefined) return { ok: false, refusal };
  if (!rootSeen) return { ok: false, refusal: { reason: 'svg-invalid', detail: 'the document has no root element' } };

  if (uses > 0) {
    const instances = countExpandedUseInstances({
      nodes,
      useTargets,
      children: childNodes,
      parents: elementParents,
      ids: elementIds,
      classes: elementClasses,
      idNodes,
      markerGeometry,
      declarations,
      styleRules,
    });
    if (!Number.isFinite(instances) || instances > limits.maxUseInstances) {
      return {
        ok: false,
        refusal: {
          reason: 'svg-workload',
          detail: Number.isFinite(instances)
            ? `expanding <use> creates ${instances} instances, more than ${limits.maxUseInstances}; reduce references or replace them with drawn geometry`
            : `the <use> graph never terminates or exceeds the instance budget of ${limits.maxUseInstances}; break the cycle`,
        },
      };
    }
  }

  let width = rootWidth?.px;
  let height = rootHeight?.px;
  if (rootViewBox !== undefined) {
    const ratio = rootViewBox.height / rootViewBox.width;
    if (width === undefined && height === undefined) {
      width = rootViewBox.width;
      height = rootViewBox.height;
    } else if (width !== undefined && height === undefined) {
      height = width * ratio;
    } else if (height !== undefined && width === undefined) {
      width = height / ratio;
    }
  }
  if (width === undefined || height === undefined) {
    return {
      ok: false,
      refusal: {
        reason: 'svg-invalid',
        detail: 'no usable size: give both absolute width and height, or a viewBox',
      },
    };
  }

  if (
    rootWidth !== undefined &&
    rootHeight !== undefined &&
    rootWidth.physical !== rootHeight.physical
  ) {
    return {
      ok: false,
      refusal: {
        reason: 'svg-invalid',
        detail: 'width and height mix physical units with px/unitless units; use one unit for both',
      },
    };
  }

  return {
    ok: true,
    source: {
      width,
      height,
      declaredSize: rootWidth !== undefined || rootHeight !== undefined,
      sizeScale: rootWidth?.physical === true || rootHeight?.physical === true ? 'physical' : 'linear',
      text: textRuns,
    },
  };
}

/**
 * Distinct characters requiring host-font coverage, excluding whitespace,
 * combining marks, and Unicode format characters.
 */
export function requiredCharacters(source: SvgSource, limits: SvgLimits = SVG_POLICY_LIMITS): string[] | SvgRefusal {
  const seen = new Set<string>();
  const characters: string[] = [];
  for (const run of source.text) {
    for (const character of run) {
      if (/\s/u.test(character) || /\p{M}/u.test(character) || /\p{Cf}/u.test(character)) continue;
      if (seen.has(character)) continue;
      seen.add(character);
      characters.push(character);
      if (characters.length > limits.maxDistinctTextCharacters) {
        return {
          reason: 'svg-workload',
          detail: `more than ${limits.maxDistinctTextCharacters} distinct text characters`,
        };
      }
    }
  }
  return characters;
}
