/**
 * Rendered-page browser gates for layout, progressive enhancement, and
 * no-script reading surfaces (320 px overflow, tables, images, JS-only
 * controls, TOC, math, code copy, relationships, and collection rail).
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Page } from 'playwright';

import { assetDimensions, entries, publishedAssets } from '../src/lib/content.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';
import { collectionNeighbours } from '../src/lib/relations.ts';
import { noteRoute } from '../src/lib/routes.ts';
import { useDistBrowser } from './support/dist-browser.ts';

const NARROWEST_PX = 320;
const VIEWPORT_HEIGHT_PX = 800;
const CASCADE_WIDTHS_PX = [NARROWEST_PX, 1280] as const;

const dist = useDistBrowser();

interface Overflow {
  scrollWidth: number;
  innerWidth: number;
  culprits: string[];
  clippedCount: number;
}

function measureOverflow(page: Page, limit: number): Promise<Overflow | undefined> {
  return page.evaluate(
    ({ edge }) => {
      const root = document.documentElement;
      if (root.scrollWidth <= window.innerWidth) return undefined;

      const overflowing = [...document.querySelectorAll<HTMLElement>('*')].filter(
        (element) => element.getBoundingClientRect().right > edge + 1,
      );
      const isClipped = (element: HTMLElement): boolean => {
        for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
          const overflowX = getComputedStyle(parent).overflowX;
          if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'hidden') {
            return parent.getBoundingClientRect().right <= edge + 1;
          }
        }
        return false;
      };
      const clipped = overflowing.filter(isClipped);
      const culprits = overflowing
        .filter((element) => !isClipped(element))
        .map((element) => {
          const right = Math.round(element.getBoundingClientRect().right);
          const name = element.id !== '' ? `#${element.id}` : `.${element.className || '(no class)'}`;
          return `<${element.localName}${name}> extends to ${right}px`;
        });
      return {
        scrollWidth: root.scrollWidth,
        innerWidth: window.innerWidth,
        culprits: culprits.slice(0, 5),
        clippedCount: clipped.length,
      };
    },
    { edge: limit },
  );
}

function jsOnlyControls(page: Page): Promise<{ name: string; display: string }[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-js-only]')].map((element) => ({
      name: `<${element.localName}${element.id !== '' ? `#${element.id}` : ''}>`,
      display: getComputedStyle(element).display,
    })),
  );
}

async function forEachRenderedRoute(
  page: Page,
  visitRoute: (page: Page, route: string, width: number) => Promise<number>,
): Promise<void> {
  for (const width of CASCADE_WIDTHS_PX) {
    await page.setViewportSize({ width, height: VIEWPORT_HEIGHT_PX });
    let seen = 0;
    for (const route of dist.routes) {
      await dist.visit(page, route);
      seen += await visitRoute(page, route, width);
    }
    assert.ok(seen > 0, `no [data-js-only] control was rendered at ${width}px, so nothing was checked`);
  }
}

test('no built page overflows horizontally at 320 px', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    for (const route of dist.routes) {
      await dist.visit(page, route);
      const overflow = await measureOverflow(page, NARROWEST_PX);
      if (overflow === undefined) continue;
      assert.fail(
        `${route}: lays out ${overflow.scrollWidth}px wide in a ${overflow.innerWidth}px viewport — ` +
          `${overflow.culprits.join('; ') || 'no element could be named as the cause'}` +
          (overflow.clippedCount > 0
            ? ` (${overflow.clippedCount} further element(s) sit inside a scroll container and cannot widen the page)`
            : ''),
      );
    }
  });
}, 120_000);

test('a wide Markdown table scrolls inside a focusable container at 320 px', async (context) => {
  if (!dist.routes.includes('/notes/table-heavy-comparison/')) {
    return context.skip('the published corpus has no wide-table route; run `pnpm run build:fixture`');
  }
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await dist.visit(page, '/notes/table-heavy-comparison/');
    const measured = await page.evaluate(() => {
      const wrappers = [...document.querySelectorAll<HTMLElement>('.prose div.table-scroll')];
      const first = wrappers[0];
      first?.focus();
      return {
        wrappers: wrappers.length,
        withTable: wrappers.filter((wrapper) => wrapper.querySelector(':scope > table') !== null).length,
        focusable: wrappers.filter((wrapper) => wrapper.tabIndex === 0).length,
        wide: wrappers.filter((wrapper) => wrapper.scrollWidth > wrapper.clientWidth + 1).length,
        focused: document.activeElement === first,
        pageWidth: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      };
    });
    assert.ok(measured.wrappers > 0, 'no table scroll container was rendered');
    assert.equal(measured.withTable, measured.wrappers, 'a wrapper does not contain its table as a direct child');
    assert.equal(measured.focusable, measured.wrappers, 'a table scroll container is not keyboard-focusable');
    assert.ok(measured.wide > 0, 'the wide-table route has no container that actually scrolls at 320 px');
    assert.ok(measured.focused, 'focusing a table scroll container did not make it the active element');
    assert.ok(measured.pageWidth <= measured.viewport, `page is ${measured.pageWidth}px in ${measured.viewport}px`);
  });
}, 60_000);

test.runIf(entries.some((entry) => entry.markdown.includes('/_assets/')))(
  'a built image page reserves dimensions and keeps its figures readable at 320 px',
  async (context) => {
    const entry = entries.find((candidate) => candidate.markdown.includes('/_assets/'))!;
    await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
      await dist.visit(page, noteRoute(entry.slug));
      const count = await page.locator('article img').count();
      assert.ok(count > 0, 'the image page carries no img');
      for (let index = 0; index < count; index += 1) {
        await page.locator('article img').nth(index).scrollIntoViewIfNeeded();
      }
      await page.waitForFunction(() =>
        [...document.querySelectorAll('article img')].every((image) => (image as HTMLImageElement).complete),
      );

      const measured = await page.evaluate(() => {
        const article = document.querySelector('article.prose') as HTMLElement;
        const images = [...document.querySelectorAll('article img')] as HTMLImageElement[];
        return {
          articleClient: article.clientWidth,
          articleScroll: article.scrollWidth,
          images: images.map((image) => ({
            src: image.getAttribute('src') ?? '',
            width: image.getAttribute('width'),
            height: image.getAttribute('height'),
            naturalWidth: image.naturalWidth,
            naturalHeight: image.naturalHeight,
            loading: image.getAttribute('loading'),
            decoding: image.getAttribute('decoding'),
          })),
          captions: [...document.querySelectorAll('article figcaption')].map((caption) => ({
            text: caption.textContent ?? '',
            parent: caption.parentElement?.tagName ?? '',
            images: caption.parentElement?.querySelectorAll('img').length ?? 0,
          })),
        };
      });

      assert.ok(measured.articleScroll <= measured.articleClient, `image page overflows at ${NARROWEST_PX} px`);
      assert.equal(measured.images[0]!.loading, 'eager', 'the lead image does not load eagerly');
      for (const [index, image] of measured.images.entries()) {
        assert.ok(image.naturalWidth > 0 && image.naturalHeight > 0, `browser decoded nothing for ${image.src}`);
        assert.equal(image.decoding, 'async', `${image.src}: decoding hint`);
        if (index > 0) assert.equal(image.loading, 'lazy', `${image.src}: below-the-fold loading`);
      }

      const published = measured.images.filter((image) => image.src.startsWith('/_assets/'));
      assert.ok(published.length > 0, 'the image page carries no published asset');
      const withoutDimensions: typeof published = [];
      for (const image of published) {
        const reserved = assetDimensions.get(image.src);
        if (reserved === undefined) {
          assert.equal(image.width, null, `${image.src}: undeclared asset got width`);
          assert.equal(image.height, null, `${image.src}: undeclared asset got height`);
          withoutDimensions.push(image);
          continue;
        }
        assert.equal(image.width, String(reserved.width), `${image.src}: width disagrees with artifact`);
        assert.equal(image.height, String(reserved.height), `${image.src}: height disagrees with artifact`);
        assert.equal(image.naturalWidth, reserved.width, `${image.src}: naturalWidth disagrees with header`);
        assert.equal(image.naturalHeight, reserved.height, `${image.src}: naturalHeight disagrees with header`);
      }
      assert.equal(withoutDimensions.length, 1, `unexpected no-dimension assets: ${JSON.stringify(withoutDimensions)}`);
      assert.match(withoutDimensions[0]!.src, /-oriented\.jpg$/, 'no-dimension asset is not oriented fixture');
      assert.equal(withoutDimensions[0]!.naturalWidth, 6, 'oriented fixture naturalWidth');
      assert.equal(withoutDimensions[0]!.naturalHeight, 8, 'oriented fixture naturalHeight');

      assert.ok(measured.captions.length >= 1, 'the fixture page carried no caption to inspect');
      for (const caption of measured.captions) {
        assert.equal(caption.parent, 'FIGURE', 'a figcaption is not inside a figure');
        assert.ok(caption.text.trim() !== '', 'an empty figcaption shipped');
        assert.equal(caption.images, 1, 'a captioned figure does not hold exactly one image');
      }
    });
  },
  90_000,
);

test('JavaScript-only controls are hidden when scripting is unavailable', async (context) => {
  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      await forEachRenderedRoute(page, async (p, route, width) => {
        const controls = await jsOnlyControls(p);
        for (const control of controls) {
          assert.equal(control.display, 'none', `${route} at ${width}px: ${control.name} visible without JS`);
        }
        return controls.length;
      });
    },
  );
}, 120_000);

test('JavaScript-only controls are offered when scripting is available', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await forEachRenderedRoute(page, async (p, route, width) => {
      const controls = await jsOnlyControls(p);
      const hidden = controls.filter((c) => c.display === 'none').map((c) => c.name);
      assert.deepEqual(hidden, [], `${route} at ${width}px: control stays hidden with scripting enabled`);
      return controls.length;
    });
  });
}, 120_000);

test('the table of contents is visible and operable with scripting disabled', async (context) => {
  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      let checked = 0;
      for (const width of CASCADE_WIDTHS_PX) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT_PX });
        for (const route of dist.routes.filter((candidate) => candidate.startsWith('/notes/'))) {
          await dist.visit(page, route);
          const toc = await page.evaluate(() => {
            const nav = document.querySelector<HTMLElement>('nav.toc');
            if (nav === null) return undefined;
            const details = nav.querySelector('details');
            const summary = nav.querySelector<HTMLElement>('summary');
            const links = [...nav.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')];
            return {
              navDisplay: getComputedStyle(nav).display,
              isOpen: details?.open ?? false,
              summaryDisplay: summary === null ? 'missing' : getComputedStyle(summary).display,
              visibleLinks: links.filter((link) => link.getBoundingClientRect().height > 0).length,
              linkCount: links.length,
              resolved: links.filter((link) => document.getElementById(link.getAttribute('href')!.slice(1)) !== null)
                .length,
            };
          });
          if (toc === undefined) continue;
          checked += 1;
          assert.notEqual(toc.navDisplay, 'none', `${route} at ${width}px: TOC hidden`);
          assert.equal(toc.isOpen, true, `${route} at ${width}px: disclosure starts closed`);
          assert.notEqual(toc.summaryDisplay, 'none', `${route} at ${width}px: summary hidden`);
          assert.ok(toc.linkCount > 0, `${route} at ${width}px: TOC has no links`);
          assert.equal(toc.visibleLinks, toc.linkCount, `${route} at ${width}px: zero-height TOC links`);
          assert.equal(toc.resolved, toc.linkCount, `${route} at ${width}px: dangling TOC fragment`);
        }
      }
      assert.ok(checked > 0, 'no note page rendered a table of contents, so nothing was measured');
    },
  );
}, 180_000);

test.runIf(entries.length > 1)(
  'the TOC marks the section crossing the reading offset',
  async (context) => {
    await dist.withContext(
      context,
      { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX }, reducedMotion: 'reduce' },
      async (_, page) => {
        await dist.visit(page, '/notes/long-form-essay/');
        const links = page.locator('.toc a[href^="#"]');
        const count = await links.count();
        assert.ok(count > 2, 'the fixture page has too few TOC entries to track scrolling');
        const target = links.nth(Math.floor(count / 2));
        const hash = await target.getAttribute('href');
        if (!hash?.startsWith('#')) assert.fail('the tracked TOC link has no heading fragment');
        await target.click();
        await page.waitForFunction(
          (href) => document.querySelector(`.toc a[href="${href}"]`)?.getAttribute('aria-current') === 'location',
          hash,
        );
        assert.equal(await target.getAttribute('aria-current'), 'location');
        assert.equal(await page.locator('.toc a[aria-current="location"]').count(), 1);
        const position = await page.evaluate((id) => {
          const heading = document.getElementById(id)!;
          const padding = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
          return { top: heading.getBoundingClientRect().top, padding };
        }, decodeURIComponent(hash.slice(1)));
        assert.ok(Math.abs(position.top - position.padding) <= 2);
      },
    );
  },
  120_000,
);

test('math is typeset and readable with scripting disabled', async (context) => {
  dist.requireBrowser(context);
  const fixture = entries.find((entry) => entry.slug === 'math-and-diagrams');
  if (fixture === undefined) {
    return context.skip('the published corpus has no math fixture — run `pnpm run build:fixture`');
  }
  const rendered = await renderMarkdown(fixture.markdown, {
    pageTitle: fixture.title,
    publishedAssets,
    assetDimensions,
  });
  assert.ok(rendered.hasMath, 'the math fixture no longer reports math');

  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: 800, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      const route = noteRoute(fixture.slug);
      await dist.visit(page, route);
      const state = await page.evaluate(() => {
        const maths = [...document.querySelectorAll<HTMLElement>('math')];
        return {
          count: maths.length,
          unrendered: maths.filter((math) => {
            const box = math.getBoundingClientRect();
            const style = getComputedStyle(math);
            return box.width <= 0 || box.height <= 0 || style.display === 'none' || style.visibility === 'hidden';
          }).length,
          ignored: maths.filter((math) => math.hasAttribute('data-pagefind-ignore')).length,
          hiddenFromAccessibility: maths.filter((math) => math.closest('[aria-hidden="true"]') !== null).length,
          displayHosts: document.querySelectorAll<HTMLElement>('.math-display').length,
          displayFocusable: [...document.querySelectorAll<HTMLElement>('.math-display')].every(
            (host) => host.tabIndex === 0,
          ),
          sources: document.querySelectorAll('code.language-math').length,
          inlineCount: maths.filter((math) => math.getAttribute('display') !== 'block').length,
          displayCount: maths.filter((math) => math.getAttribute('display') === 'block').length,
        };
      });
      assert.ok(state.count > 0, `${route}: reports math but renders no MathML`);
      assert.equal(state.unrendered, 0, `${route}: unrendered math expressions`);
      assert.equal(state.ignored, state.count, `${route}: missing data-pagefind-ignore`);
      assert.equal(state.hiddenFromAccessibility, 0, `${route}: math hidden from accessibility tree`);
      assert.equal(state.sources, 0, `${route}: TeX source still present`);
      assert.ok(state.inlineCount > 0, `${route}: missing inline math`);
      assert.ok(state.displayCount > 0, `${route}: missing display math`);
      assert.equal(state.displayHosts, state.displayCount, `${route}: display math carrier mismatch`);
      assert.ok(state.displayFocusable, `${route}: display-math scroll container not focusable`);
    },
  );
}, 120_000);

test.runIf(entries.length > 1)(
  'a code fence gains a working copy control only with scripting',
  async (context) => {
    const browser = dist.requireBrowser(context);
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              const state = window as typeof window & { __copiedCode?: string; __copyFails?: boolean };
              if (state.__copyFails) {
                state.__copyFails = false;
                throw new Error('simulated clipboard denial');
              }
              state.__copiedCode = text;
            },
          },
        });
        (window as typeof window & { __copyFails?: boolean }).__copyFails = true;
      });
      await dist.visit(page, '/notes/code-heavy-shell-recipes/');
      const button = page.locator('.code-copy').first();
      const code = page.locator('.code-block > pre > code').first();
      assert.ok((await button.count()) > 0, 'a code page has no runtime copy control');
      const expected = await code.textContent();
      const copiedLabel = await page.getAttribute('.prose', 'data-code-copied');
      const failedLabel = await page.getAttribute('.prose', 'data-code-copy-failed');
      assert.ok(copiedLabel !== null && copiedLabel !== '');
      assert.ok(failedLabel !== null && failedLabel !== '');

      await button.click();
      await page.waitForFunction((label) => document.querySelector('.code-copy')?.textContent === label, failedLabel);
      assert.equal(await page.textContent('.code-block [role="status"]'), failedLabel);

      await button.click();
      await page.waitForFunction((label) => document.querySelector('.code-copy')?.textContent === label, copiedLabel);
      assert.equal(
        await page.evaluate(() => (window as typeof window & { __copiedCode?: string }).__copiedCode),
        expected,
      );
      assert.equal(await page.textContent('.code-block [role="status"]'), copiedLabel);

      await dist.withContext(context, { javaScriptEnabled: false }, async (_, noScriptPage) => {
        await noScriptPage.goto(`${dist.origin}/notes/code-heavy-shell-recipes/`);
        assert.equal(await noScriptPage.locator('.code-copy').count(), 0);
      });
    } finally {
      await page.close();
    }
  },
  120_000,
);

test('the relationship sections are readable and complete with scripting disabled', async (context) => {
  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      let sectionsChecked = 0;
      let linksChecked = 0;
      let pagersChecked = 0;

      for (const width of CASCADE_WIDTHS_PX) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT_PX });
        for (const route of dist.routes.filter((candidate) => candidate.startsWith('/notes/'))) {
          await dist.visit(page, route);
          const measured = await page.evaluate(() => {
            const box = (element: Element) => element.getBoundingClientRect();
            const sections = [...document.querySelectorAll<HTMLElement>('aside.relations')].map((section) => {
              const links = [...section.querySelectorAll<HTMLAnchorElement>('a[href^="/notes/"]')];
              const outer = box(section);
              return {
                name: section.getAttribute('aria-labelledby') ?? '(unlabelled)',
                display: getComputedStyle(section).display,
                height: outer.height,
                headingVisible: (() => {
                  const h = section.querySelector('h2');
                  return h !== null && box(h).height > 0;
                })(),
                itemCount: section.querySelectorAll('li').length,
                linkCount: links.length,
                visibleLinks: links.filter((l) => box(l).height > 0 && box(l).width > 0).length,
                containedLinks: links.filter((l) => box(l).top >= outer.top - 1 && box(l).bottom <= outer.bottom + 1)
                  .length,
                emptyStateVisible: (() => {
                  const e = section.querySelector('.empty-state');
                  return e !== null && box(e).height > 0;
                })(),
              };
            });
            const pagerElement = document.querySelector<HTMLElement>('nav.collection-pager');
            const pager =
              pagerElement === null
                ? undefined
                : {
                    display: getComputedStyle(pagerElement).display,
                    links: [...pagerElement.querySelectorAll<HTMLAnchorElement>('a')].map((l) => ({
                      href: l.getAttribute('href') ?? '',
                      height: box(l).height,
                      text: (l.textContent ?? '').replaceAll(/\s+/g, ' ').trim(),
                    })),
                  };
            return { sections, pager };
          });

          assert.equal(measured.sections.length, 3, `${route} at ${width}px: expected 3 relationship sections`);
          for (const section of measured.sections) {
            const where = `${route} at ${width}px, ${section.name}`;
            assert.notEqual(section.display, 'none', `${where}: hidden`);
            assert.ok(section.height > 0, `${where}: zero height`);
            assert.ok(section.headingVisible, `${where}: heading not visible`);
            if (section.itemCount === 0) {
              assert.ok(section.emptyStateVisible, `${where}: empty state not visible`);
            } else {
              assert.equal(section.linkCount, section.itemCount, `${where}: list items without link`);
              assert.equal(section.visibleLinks, section.linkCount, `${where}: zero-size links`);
              assert.equal(section.containedLinks, section.linkCount, `${where}: clipped links`);
              linksChecked += section.linkCount;
            }
            sectionsChecked += 1;
          }
          if (measured.pager !== undefined) {
            assert.notEqual(measured.pager.display, 'none', `${route} at ${width}px: pager hidden`);
            assert.ok(measured.pager.links.length > 0, `${route} at ${width}px: pager has no links`);
            for (const link of measured.pager.links) {
              assert.ok(link.height > 0, `${route} at ${width}px: zero-height pager link`);
              assert.match(link.href, /^\/notes\//, `${route} at ${width}px: pager link leaves note routes`);
              assert.ok(!/^(Previous|Next)$/.test(link.text), `${route} at ${width}px: bare "${link.text}" pager link`);
            }
            pagersChecked += 1;
          }
        }
      }
      assert.ok(sectionsChecked > 0, 'no relationship section was measured');
      if (entries.some((entry) => entry.outgoing.length + entry.backlinks.length > 0)) {
        assert.ok(linksChecked > 0, 'the corpus has edges but no relationship link was measured');
      }
      if (entries.some((entry) => collectionNeighbours(entry, entries).next !== undefined)) {
        assert.ok(pagersChecked > 0, 'the corpus has a collection sequence but no pager was measured');
      }
    },
  );
}, 180_000);

/**
 * Visibility uses `checkVisibility()`, not `getBoundingClientRect()`: Chromium
 * hides a closed `<details>` via `content-visibility: hidden` on
 * `::details-content`, leaving collapsed links with non-zero bounding boxes
 * while unrendered and unreachable (referenced by `src/styles/graph.css`).
 */
test('the collection rail is complete and operable with scripting disabled', async (context) => {
  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      const visibleLinksIn = (selector: string): Promise<number> =>
        page.evaluate(
          (query) => [...document.querySelectorAll<HTMLAnchorElement>(query)].filter((l) => l.checkVisibility()).length,
          selector,
        );

      let checked = 0;
      let toggled = 0;
      for (const width of CASCADE_WIDTHS_PX) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT_PX });
        for (const route of dist.routes) {
          await dist.visit(page, route);
          const measured = await page.evaluate(() => {
            const rail = document.querySelector<HTMLElement>('nav.explorer');
            if (rail === null) return undefined;
            const box = (element: Element) => element.getBoundingClientRect();
            const outer = box(rail);
            const open = rail.querySelector<HTMLDetailsElement>('details[open]');
            const links = open === null ? [] : [...open.querySelectorAll<HTMLAnchorElement>('a[href]')];
            return {
              display: getComputedStyle(rail).display,
              height: outer.height,
              groupCount: rail.querySelectorAll('details').length,
              hasOpenGroup: open !== null,
              hiddenSummaries: [...rail.querySelectorAll<HTMLElement>('summary')].filter((s) => !s.checkVisibility())
                .length,
              openLinks: links.length,
              visibleLinks: links.filter((l) => l.checkVisibility()).length,
              containedLinks: links.filter((link) => {
                const rect = box(link);
                const group = box(open!);
                return (
                  rect.left >= outer.left - 1 &&
                  rect.right <= outer.right + 1 &&
                  rect.top >= group.top - 1 &&
                  rect.bottom <= group.bottom + 1
                );
              }).length,
            };
          });
          if (measured === undefined) continue;
          const where = `${route} at ${width}px`;
          checked += 1;
          assert.notEqual(measured.display, 'none', `${where}: rail hidden`);
          assert.ok(measured.height > 0, `${where}: rail zero height`);
          assert.ok(measured.groupCount > 0, `${where}: rail has no groups`);
          assert.equal(measured.hiddenSummaries, 0, `${where}: hidden disclosure summaries`);
          if (measured.hasOpenGroup) {
            assert.ok(measured.openLinks > 0, `${where}: open group has no links`);
            assert.equal(measured.visibleLinks, measured.openLinks, `${where}: hidden links in open group`);
            assert.equal(measured.containedLinks, measured.openLinks, `${where}: rail links outside container`);
          }
        }

        const first = dist.routes[0];
        if (first === undefined) continue;
        await dist.visit(page, first);
        const closed = page.locator('nav.explorer details:not([open]) > summary').first();
        if ((await closed.count()) === 0) continue;
        assert.equal(await visibleLinksIn('nav.explorer details:not([open]) a[href]'), 0, `closed links visible`);
        await closed.click();
        let revealed = 0;
        for (let attempt = 0; attempt < 25 && revealed === 0; attempt += 1) {
          revealed = await visibleLinksIn('nav.explorer details[open] a[href]');
          if (revealed === 0) await page.waitForTimeout(40);
        }
        assert.ok(revealed > 0, `at ${width}px: opening a group with scripting disabled revealed no links`);
        toggled += 1;
      }
      if (entries.length > 1) {
        assert.ok(checked > 0, 'the corpus has notes to browse but no rail was measured');
        assert.ok(toggled > 0, 'no closed group was ever toggled, so the collapse was not exercised');
      }
    },
  );
}, 180_000);
