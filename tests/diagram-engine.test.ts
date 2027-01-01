/**
 * Pele diagram adapter: parity across all 26 directive-free fixtures & real
 * corpus diagrams, gradient/id namespacing, cross-process byte determinism,
 * `diagram.css` declaration/variable census, carrier attributes, browser CSS &
 * theme rendering, and lazy dynamic loading.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse as parseCss } from 'css-tree';
import { SaxesParser } from 'saxes';
import { test, vi } from 'vitest';
import type * as PeleAdapter from '../src/lib/pele-render.ts';

import { parse as parsePele, render as renderPele } from 'pele';
import { useBrowser } from './support/browser.ts';
import { DiagramError } from '../src/lib/diagram-error.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import {
  BRANCH_FIXTURES,
  CRIT_GANTT,
  DIAGRAMS,
  DIRECTIVE_FREE_FIXTURES,
  assertCleanDiagramSvg,
  censusSources,
  corpusDiagrams,
  declarationsOf,
  inspectSvgMarkup,
  withDiagramPage,
} from './support/diagram-engine.ts';

// Deferred imports below intentionally exercise the adapter's loading boundary.

const DIAGRAM_CSS = readFileSync(new URL('../src/styles/diagram.css', import.meta.url), 'utf8');

const chromium = useBrowser();

function ruleBody(selector: string): string {
  const start = DIAGRAM_CSS.indexOf(`\n${selector} {`);
  assert.notEqual(start, -1, `diagram.css no longer declares \`${selector}\``);
  const end = DIAGRAM_CSS.indexOf('\n}', start);
  assert.notEqual(end, -1, `\`${selector}\` has no closing brace`);
  return DIAGRAM_CSS.slice(start, end);
}

function elementDeclarations(source: string): string[] {
  return inspectSvgMarkup(renderPele(source, { idPrefix: 'carrier', links: false, images: false }).svg)
    .elements.slice(1)
    .flatMap(({ attributes }) => (attributes['style'] === undefined ? [] : declarationsOf(attributes['style'])));
}

async function expectAdapterParity(source: string, name: string, id: string): Promise<string> {
  const { renderDiagram } = await import('../src/lib/pele-render.ts');
  const original = inspectSvgMarkup(renderPele(source, { idPrefix: id, links: false, images: false }).svg);
  const svg = await renderDiagram(source, id, name);
  const result = inspectSvgMarkup(svg);

  assertCleanDiagramSvg(svg);
  for (const attribute of ['width', 'height', 'viewBox']) {
    assert.ok(original.root[attribute], `the renderer supplied no ${attribute}`);
    assert.equal(result.root[attribute], original.root[attribute]);
  }
  assert.equal(result.root['role'], 'graphics-document');
  assert.equal(result.root['aria-label'], name);
  assert.equal(result.root['focusable'], 'false');
  assert.equal(result.text, original.text);
  return svg;
}

// --- Adapter parity, determinism, & Markdown seam -----------------------------

test.each(DIRECTIVE_FREE_FIXTURES)(
  'Pele preserves %s geometry and accessible content without inline execution',
  async (_name, source) => {
    assert.match(await expectAdapterParity(source, 'Reader’s diagram <with markup> & "quotes"', 'geometry-probe'), /^<svg\b/);
  },
);

test('the Markdown seam renders a Mermaid fence through the adapter', async () => {
  const { html } = await renderMarkdown('```mermaid\nflowchart TD\n A[Consumer start] --> B[Consumer end]\n```\n');
  const svg = html.match(/<svg\b[\s\S]*?<\/svg>/)?.[0];
  assert.ok(svg);
  const document = inspectSvgMarkup(svg);
  assert.match(document.text, /Consumer start/);
  assert.match(document.text, /Consumer end/);
  assert.ok(document.root['aria-label']);
  assert.match(html, /<figure class="diagram" data-diagram="mermaid">/);
  assert.doesNotMatch(svg, /<style\b|\sstyle\s*=|<script\b/i);
  assert.match(html, /class="pele pele-flowchart"/);
});

test('Pele namespaces gradients and accessible titles without render-order state', async () => {
  const { renderDiagram } = await import('../src/lib/pele-render.ts');
  const source = DIAGRAMS['sankey']!;
  const first = await renderDiagram(source, 'first', 'First');
  const second = await renderDiagram(source, 'second', 'Second');
  assert.equal(await renderDiagram(source, 'first', 'First'), first);

  const firstIds = new Set(inspectSvgMarkup(first).elements.flatMap(({ attributes }) => attributes['id'] ?? []));
  const secondIds = new Set(inspectSvgMarkup(second).elements.flatMap(({ attributes }) => attributes['id'] ?? []));
  for (const [svg, prefix, ids] of [[first, 'first-', firstIds], [second, 'second-', secondIds]] as const) {
    const references = [...svg.matchAll(/url\(#([^)]*)\)/g)].map((m) => m[1]!);
    assert.ok(references.length > 0);
    for (const id of ids) assert.ok(id.startsWith(prefix), `unnamespaced id: ${id}`);
    for (const ref of references) assert.ok(ids.has(ref), `broken fragment: ${ref}`);
  }
  for (const id of firstIds) assert.ok(!secondIds.has(id), `two diagrams share ${id}`);

  const titled = inspectSvgMarkup(await renderDiagram('flowchart TD\n accTitle: Authored title\n A --> B', 'titled', 'Caption name'));
  assert.equal(titled.root['aria-label'], 'Caption name');
  assert.equal(titled.root['aria-labelledby'], undefined);
  assert.match(titled.text, /Authored title/);
});

test('Pele is byte-deterministic across fresh Node processes', () => {
  // The property a content hash depends on. `gitGraph` and `sankey` are the two
  // layouts that generate ids, over the shipped adapter.
  const adapter = new URL('../src/lib/pele-render.ts', import.meta.url).href;
  const sources = [DIAGRAMS['sankey']!, 'gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev'];
  const script = `import { createHash } from 'node:crypto';
    import { renderDiagram } from ${JSON.stringify(adapter)};
    for (const source of ${JSON.stringify(sources)}) {
      const svg = await renderDiagram(source, 'fresh-process', 'Process diagram');
      console.log(createHash('sha256').update(svg).digest('hex'));
    }`;
  const run = () =>
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      encoding: 'utf8',
      timeout: 30_000,
    });
  const first = run();
  assert.match(first, /^(?:[a-f0-9]{64}\r?\n){2}$/);
  assert.equal(run(), first);
}, 75_000);

test.each(['flowchart TD\n A -->', 'sequenceDiagram\n ????', 'notadiagram\n A --> B'])(
  'Pele fails malformed source with the existing DiagramError: %s',
  async (source) => {
    const { renderDiagram } = await import('../src/lib/pele-render.ts');
    await assert.rejects(
      () => renderDiagram(source, 'malformed', 'Malformed'),
      (error: unknown) => error instanceof DiagramError && error.source === source,
    );
  },
);

// --- CSS census, fixed-set stripping, & carriers ------------------------------

const ROOT_DECLARATIONS: Readonly<Record<string, readonly [rule: string, css: string]>> = {
  'max-width': ['.diagram svg', 'max-width: 100%;'],
  height: ['.diagram svg', 'height: auto;'],
  font: ['.diagram svg.pele', 'font: 16px var(--pele-font);'],
  'font-family': ['.diagram svg.pele', 'font: 16px var(--pele-font);'],
  color: ['.diagram svg.pele', 'color: var(--_fg);'],
  'letter-spacing': ['.diagram svg.pele', 'letter-spacing: normal;'],
  'word-spacing': ['.diagram svg.pele', 'word-spacing: normal;'],
  'text-transform': ['.diagram svg.pele', 'text-transform: none;'],
  direction: ['.diagram svg.pele', 'direction: ltr;'],
  '--_bg': ['.diagram svg.pele', '--_bg: var(--pele-bg);'],
  '--_fg': ['.diagram svg.pele', '--_fg: var(--pele-fg);'],
  '--_m': ['.diagram svg.pele', '--_m: var(--pele-muted);'],
  '--_l': ['.diagram svg.pele', '--_l: var(--pele-line);'],
  '--_s': ['.diagram svg.pele', '--_s: var(--pele-surface);'],
  '--_a': ['.diagram svg.pele', '--_a: var(--pele-surface-alt);'],
  '--_b': ['.diagram svg.pele', '--_b: var(--pele-border);'],
  '--_c': ['.diagram svg.pele', '--_c: var(--pele-accent);'],
  '--_r': ['.diagram svg.pele', '--_r: var(--pele-radius);'],
  '--_fm': ['.diagram svg.pele', '--_fm: var(--pele-font-mono);'],
  '--_tw': ['.diagram svg.pele', '--_tw: var(--pele-title-weight, bold);'],
  '--_hw': ['.diagram svg.pele', '--_hw: var(--pele-heading-weight, bold);'],
  '--_w': ['.diagram svg.pele', '--_w: var(--pele-bold-weight, bold);'],
};

test('diagram.css supplies every declaration of Pele’s root style block', async () => {
  const observed = new Set<string>();
  for (const source of censusSources()) {
    const { svg } = renderPele(source, { idPrefix: 'census', links: false, images: false });
    const parser = new SaxesParser({ xmlns: true });
    let isRoot = true;
    parser.on('opentag', (tag) => {
      if (!isRoot) return;
      isRoot = false;
      const style = tag.attributes['style']?.value;
      assert.ok(style);
      for (const node of parseCss(style, { context: 'declarationList' }).children?.toArray() ?? []) {
        const property = node['property'];
        if (node.type === 'Declaration' && typeof property === 'string') observed.add(property.toLowerCase());
      }
    });
    parser.write(svg).close();
  }
  assert.deepEqual([...observed].sort(), Object.keys(ROOT_DECLARATIONS).sort());
  const bodies = new Map<string, string>();
  for (const [rule] of Object.values(ROOT_DECLARATIONS)) {
    if (!bodies.has(rule)) bodies.set(rule, ruleBody(rule));
  }
  for (const [property, [rule, css]] of Object.entries(ROOT_DECLARATIONS)) {
    assert.ok(bodies.get(rule)!.includes(css), `${property} missing \`${css}\` in ${rule}`);
  }
});

const FALLBACK_ONLY: Readonly<Record<string, { fallback: string; css: string | null }>> = {
  '--pele-title-weight': { fallback: 'bold', css: 'var(--pele-title-weight, bold)' },
  '--pele-heading-weight': { fallback: 'bold', css: 'var(--pele-heading-weight, bold)' },
  '--pele-bold-weight': { fallback: 'bold', css: 'var(--pele-bold-weight, bold)' },
  '--pele-fg-on-light': { fallback: '#1f1f1f', css: null },
  '--pele-fg-on-dark': { fallback: '#fff', css: null },
};

test('every Pele variable the emitted markup consumes is defined or deliberately defaulted', async () => {
  const block = ruleBody('.diagram svg.pele');
  const defined = new Set([...block.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]!));
  assert.ok(defined.size >= 20);
  const consumed = new Map<string, Set<string | undefined>>();
  for (const source of censusSources()) {
    const { svg } = renderPele(source, { idPrefix: 'census', links: false, images: false });
    for (const match of svg.matchAll(/var\((--pele-[\w-]+)(,([^()]*))?\)/g)) {
      const fallbacks = consumed.get(match[1]!) ?? new Set<string | undefined>();
      fallbacks.add(match[3]);
      consumed.set(match[1]!, fallbacks);
    }
  }
  assert.ok(consumed.size >= 15);
  for (const [name, fallbacks] of consumed) {
    if (defined.has(name)) continue;
    assert.equal(fallbacks.size, 1);
    const [fallback] = [...fallbacks];
    const recorded = FALLBACK_ONLY[name];
    assert.ok(recorded, `${name} undefined in diagram.css`);
    assert.equal(fallback, recorded.fallback);
    if (recorded.css !== null) assert.ok(block.includes(recorded.css));
  }
});

test.each(corpusDiagrams())('the real corpus diagram $path survives the adapter clean', async ({ path, source }) => {
  assert.match(await expectAdapterParity(source, `The ${path.split('/').at(-1)!} diagram`, 'corpus-probe'), /^<svg\b/);
});

test('Pele strips its own fixed inline declarations and leaves no residual style', async () => {
  const { renderDiagram, ROOT_STYLE_DECLARATIONS, ELEMENT_STYLE_DECLARATIONS, elementStyleClamp } = await import(
    '../src/lib/pele-render.ts'
  );
  const accepted = { root: new Set(ROOT_STYLE_DECLARATIONS), element: new Set(ELEMENT_STYLE_DECLARATIONS) };
  const produced = { root: new Set<string>(), element: new Set<string>() };
  const sources: ReadonlyArray<readonly [name: string, source: string]> = [
    ...DIRECTIVE_FREE_FIXTURES,
    ...corpusDiagrams().map(({ path, source }) => [path, source] as const),
    ['bold-run probe', 'flowchart TD\n A["run <b>Bold</b> now"] --> B[Site]'],
  ];

  for (const [name, source] of sources) {
    const rawParser = new SaxesParser({ xmlns: true });
    let isRoot = true;
    rawParser.on('opentag', (tag) => {
      const kind = isRoot ? 'root' : 'element';
      for (const declaration of declarationsOf(tag.attributes['style']?.value ?? '')) {
        assert.ok(
          accepted[kind].has(declaration) || (kind === 'element' && elementStyleClamp(declaration) !== undefined),
          `${name}: unexpected ${kind} declaration: ${declaration}`,
        );
        produced[kind].add(declaration);
      }
      isRoot = false;
    });
    rawParser.write(renderPele(source, { idPrefix: 'fixed-set', links: false, images: false }).svg).close();
    const svg = await renderDiagram(source, 'fixed-set', 'Fixed set');
    const residual = inspectSvgMarkup(svg).elements.flatMap(({ attributes }) => declarationsOf(attributes['style'] ?? ''));
    assert.equal(residual.length, 0, `${name}: residual styles: ${residual.join(', ')}`);
  }

  assert.ok(produced.root.size >= 20 && produced.element.size >= 3);
  const producedLiterals = [...produced.element].filter((d) => accepted.element.has(d));
  const producedClamps = [...produced.element].filter((d) => !accepted.element.has(d));
  assert.ok(producedClamps.length > 0 && producedClamps.every((d) => elementStyleClamp(d) !== undefined));
  assert.deepEqual([...produced.root].sort(), [...ROOT_STYLE_DECLARATIONS].sort());
  assert.deepEqual(producedLiterals.sort(), [...ELEMENT_STYLE_DECLARATIONS].sort());
});

test('the adapter carries the static member’s underline as a text-decoration attribute', async () => {
  const { renderDiagram } = await import('../src/lib/pele-render.ts');
  const source = BRANCH_FIXTURES['classStaticMember']!;
  assert.ok(elementDeclarations(source).includes('text-decoration: underline'));
  const svg = await renderDiagram(source, 'carrier', 'Carrier');
  assertCleanDiagramSvg(svg);
  const carried = inspectSvgMarkup(svg).elements.filter(({ attributes }) => attributes['text-decoration'] === 'underline');
  assert.equal(carried.length, 1);
  assert.match(carried[0]!.attributes['class'] ?? '', /(?:^|\s)pele-static(?:\s|$)/);
});

test.each(['treemapClampZero', 'treemapClampVisible'] as const)(
  'the adapter carries every treemap clamp as an rx attribute: %s',
  async (fixture) => {
    const { renderDiagram } = await import('../src/lib/pele-render.ts');
    const source = BRANCH_FIXTURES[fixture]!;
    const declared = elementDeclarations(source).filter((d) => d.startsWith('rx: min(var(--_r),'));
    assert.ok(declared.length > 0);
    const svg = await renderDiagram(source, 'carrier', 'Carrier');
    assertCleanDiagramSvg(svg);
    const carried = inspectSvgMarkup(svg)
      .elements.map(({ attributes }) => attributes['rx'])
      .filter((v): v is string => v !== undefined && v.startsWith('min(var(--_r),'));
    assert.deepEqual(carried.sort(), declared.map((d) => d.slice('rx: '.length)).sort());
  },
);

test('the clamp matcher accepts only the spelling pele writes', async () => {
  const { elementStyleClamp } = await import('../src/lib/pele-render.ts');
  for (const written of [
    'rx: min(var(--_r),0px)', 'rx: min(var(--_r),0.25px)', 'rx: min(var(--_r),0.5px)',
    'rx: min(var(--_r),0.75px)', 'rx: min(var(--_r),1px)', 'rx: min(var(--_r),1.25px)',
    'rx: min(var(--_r),3.75px)',
  ]) {
    assert.equal(elementStyleClamp(written), written.slice('rx: '.length), written);
  }
  for (const foreign of [
    'rx: min(var(--_r),0.50px)', 'rx: min(var(--_r),0.00px)', 'rx: min(var(--_r),4.00px)',
    'rx: min(var(--_r),0.2px)', 'rx: min(var(--_r),3.99px)', 'rx: min(var(--_r),4px)',
    'rx: min(var(--_r),5px)', 'rx: min(var(--_r),0.125px)', 'rx: min(var(--_r),04px)',
    'rx: min(var(--_R),0.5px)', 'rx:min(var(--_r),0.5px)', 'rx: min(var(--_r),0.5em)',
    'rx: min(var(--_r),0.5px) ', 'rx: min(var(--_r))', 'min(var(--_r),0.5px)', 'text-decoration: underline',
  ]) {
    assert.equal(elementStyleClamp(foreign), undefined, foreign);
  }
});

test('Pele renders a parsed model to the same bytes as its own source', () => {
  const options = { idPrefix: 'model-parity', links: false, images: false, now: 0 };
  for (const source of censusSources()) {
    assert.equal(renderPele(parsePele(source), options).svg, renderPele(source, options).svg);
  }
});

// --- Browser CSS, carrier resolution, theme switching, & lazy load ------------

test('Pele preserves subscript, superscript and bold labels under external CSS', async () => {
  const { html } = await renderMarkdown(
    '```mermaid\nflowchart TD\n A["H<sub>2</sub>O"] --> B["x<sup>3</sup> and <b>Bold</b> plus <strong>Strong</strong>"]\n```\n',
  );
  const svg = html.match(/<svg\b[\s\S]*?<\/svg>/)?.[0];
  assert.ok(svg);
  assertCleanDiagramSvg(svg);
  await withDiagramPage(chromium.get(), html, async (page) => {
    const formatting = await page.locator('svg tspan').evaluateAll((spans) =>
      spans.map((span) => {
        const style = getComputedStyle(span);
        const parent = getComputedStyle(span.parentElement!);
        return {
          text: span.textContent?.trim(),
          shift: style.getPropertyValue('baseline-shift'),
          size: Number.parseFloat(style.fontSize),
          parentSize: Number.parseFloat(parent.fontSize),
          weight: Number(style.fontWeight),
          parentWeight: Number(parent.fontWeight),
        };
      }),
    );
    for (const [text, shift] of [['2', 'sub'], ['3', 'super']]) {
      const run = formatting.find((item) => item.text === text);
      assert.ok(run && run.shift === shift && run.size < run.parentSize, text);
    }
    for (const text of ['Bold', 'Strong']) {
      const run = formatting.find((item) => item.text === text);
      assert.ok(run && run.weight > run.parentWeight, text);
    }
  });
});

test('diagram.css resolves Pele’s title weight, rounding, paint and mono label', async () => {
  const { html } = await renderMarkdown(
    `\`\`\`mermaid\n${DIAGRAMS['gantt']!}\n\`\`\`\n\n\`\`\`mermaid\nflowchart TD\n A["run <code>pnpm build</code> now"] --> B[Site]\n\`\`\`\n`,
  );
  await withDiagramPage(chromium.get(), html, async (page) => {
    const measured = await page.evaluate(() => {
      const svg = document.querySelector('svg.pele')!;
      const title = document.querySelector('svg.pele .pele-title')!;
      const rounded = document.querySelector('svg.pele rect.pele-rounded')!;
      const node = [...document.querySelectorAll('svg.pele rect')].find((r) => r.getAttribute('fill') === 'var(--_s)')!;
      const code = document.querySelector('svg.pele tspan[font-family]')!;
      const label = document.querySelector('svg.pele text.pele-label')!;
      const resolve = (property: string, value: string): string => {
        const probe = document.createElement('span');
        probe.style.setProperty(property, value);
        document.body.append(probe);
        const computed = getComputedStyle(probe).getPropertyValue(property);
        probe.remove();
        return computed;
      };
      const rxProbe = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rxProbe.style.setProperty('rx', 'var(--_r)');
      svg.append(rxProbe);
      const resolvedRx = getComputedStyle(rxProbe).rx;
      rxProbe.remove();
      return {
        titleWeight: getComputedStyle(title).fontWeight,
        labelWeight: getComputedStyle(label).fontWeight,
        roundedRx: getComputedStyle(rounded).rx,
        resolvedRx,
        nodeFill: getComputedStyle(node).fill,
        surface: resolve('color', 'var(--color-surface)'),
        codeFont: getComputedStyle(code).fontFamily,
        mono: resolve('font-family', 'var(--font-mono)'),
        rootFont: getComputedStyle(svg).fontFamily,
        sans: resolve('font-family', 'var(--font-sans)'),
      };
    });
    assert.equal(measured.titleWeight, '700');
    assert.equal(measured.labelWeight, '400');
    assert.match(measured.roundedRx, /^\d+(?:\.\d+)?px$/);
    assert.equal(measured.roundedRx, measured.resolvedRx);
    assert.equal(measured.nodeFill, measured.surface);
    assert.equal(measured.rootFont, measured.sans);
    assert.equal(measured.codeFont, measured.mono);
  });
});

test('the clamp and member-underline carriers resolve under the build-time policy', async () => {
  const { html } = await renderMarkdown(
    `\`\`\`mermaid\n${BRANCH_FIXTURES['classStaticMember']!}\n\`\`\`\n\n\`\`\`mermaid\n${BRANCH_FIXTURES['treemapClampVisible']!}\n\`\`\`\n`,
  );
  await withDiagramPage(chromium.get(), html, async (page) => {
    const measured = await page.evaluate(() => {
      const svg = document.querySelector('svg.pele')!;
      const member = document.querySelector('svg.pele .pele-static')!;
      const clamped = [...document.querySelectorAll('svg.pele rect[rx]')].find((r) =>
        r.getAttribute('rx')?.startsWith('min(var(--_r),'),
      )!;
      const rounded = document.querySelector('svg.pele rect.pele-rounded')!;
      const probeRx = (value: string): string => {
        const probe = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        probe.style.setProperty('rx', value);
        svg.append(probe);
        const computed = getComputedStyle(probe).rx;
        probe.remove();
        return computed;
      };
      const uProbe = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      uProbe.style.setProperty('text-decoration', 'underline');
      svg.append(uProbe);
      const probeUnderline = getComputedStyle(uProbe).textDecorationLine;
      uProbe.remove();
      const clamp = clamped.getAttribute('rx')!;
      return {
        memberUnderline: getComputedStyle(member).textDecorationLine,
        probeUnderline,
        clampedRx: getComputedStyle(clamped).rx,
        clampProbe: probeRx(clamp),
        roundedRx: getComputedStyle(rounded).rx,
        roundProbe: probeRx('var(--_r)'),
      };
    });
    assert.equal(measured.memberUnderline, measured.probeUnderline);
    assert.equal(measured.memberUnderline, 'underline');
    assert.equal(measured.roundedRx, measured.roundProbe);
    assert.equal(measured.clampedRx, measured.clampProbe);
    assert.notEqual(measured.clampedRx, measured.roundedRx);
  });
});

test('a rendered diagram follows the theme change', async () => {
  const { html } = await renderMarkdown(`\`\`\`mermaid\n${DIAGRAMS['flowchart']!}\n\`\`\`\n`);
  await withDiagramPage(chromium.get(), html, async (page) => {
    await page.emulateMedia({ colorScheme: 'light' });
    const measure = () =>
      page.evaluate(() => {
        const node = [...document.querySelectorAll('svg.pele rect')].find((r) => r.getAttribute('fill') === 'var(--_s)')!;
        const probe = document.createElement('span');
        probe.style.setProperty('color', 'var(--color-surface)');
        document.body.append(probe);
        const token = getComputedStyle(probe).color;
        probe.remove();
        return { paint: getComputedStyle(node).fill, token };
      });
    const light = await measure();
    await page.evaluate(() => {
      document.documentElement.dataset.scheme = 'dark';
    });
    const dark = await measure();
    assert.equal(light.paint, light.token);
    assert.equal(dark.paint, dark.token);
    assert.notEqual(light.token, dark.token);
    assert.notEqual(light.paint, dark.paint);

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'cyanotype';
    });
    const cyanotypeDark = await measure();
    assert.equal(cyanotypeDark.paint, cyanotypeDark.token);
    assert.notEqual(cyanotypeDark.paint, dark.paint);
  });
});

test('a critical-path Gantt task paints with the site token, not Pele’s own red', async () => {
  const { renderDiagram } = await import('../src/lib/pele-render.ts');
  const svg = await renderDiagram(CRIT_GANTT, 'critical', 'Critical path');
  assertCleanDiagramSvg(svg);
  assert.ok(inspectSvgMarkup(svg).elements.some(({ attributes }) => attributes['fill']?.startsWith('var(--pele-critical,')));
  await withDiagramPage(chromium.get(), `<figure class="diagram">${svg}</figure>`, async (page) => {
    const { painted, token } = await page.evaluate(() => {
      const element = document.querySelector('svg.pele .pele-crit rect')!;
      const probe = document.createElement('span');
      probe.style.setProperty('color', 'var(--color-syntax-literal)');
      document.body.append(probe);
      const resolved = getComputedStyle(probe).color;
      probe.remove();
      return { painted: getComputedStyle(element).fill, token: resolved };
    });
    assert.equal(painted, token);
    assert.notEqual(painted, 'rgb(228, 87, 86)');
  });
});

// Must remain last: `vi.resetModules()` invalidates module instances held by earlier tests.
test('a note without a diagram never requests the renderer', async () => {
  vi.resetModules();
  const requested: string[] = [];
  vi.doMock('../src/lib/pele-render.ts', async (importOriginal) => {
    requested.push('pele-render.ts');
    return { ...(await importOriginal<typeof PeleAdapter>()) };
  });
  const { renderMarkdown: renderFresh } = await import('../src/lib/markdown.ts');
  await renderFresh('Just prose, with no fence at all.\n');
  assert.deepEqual(requested, []);
  const diagram = await renderFresh('```mermaid\nflowchart TD\n A --> B\n```\n');
  assert.deepEqual(requested, ['pele-render.ts']);
  assert.match(diagram.html, /<svg\b/);
});
