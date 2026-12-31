/**
 * Rendered-page browser gates for hover/focus link previews and static/print
 * graph operability.
 *
 * Negative preview cases never sleep: the page clock is advanced past the open
 * delay, and the evidence is that no `preview` request was posted to the Worker
 * (posted synchronously when the delay elapses). Alias titles are owned by
 * `preview-content.test.ts`.
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Page } from 'playwright';

import { entries, getEntry } from '../src/lib/content.ts';
import { localGraph } from '../src/lib/graph.ts';
import { noteRoute } from '../src/lib/routes.ts';
import { recordWorkerMessages, workerMessages } from './support/browser-site.ts';
import { useDistBrowser, waitForPreview } from './support/dist-browser.ts';

const NARROWEST_PX = 320;
const VIEWPORT_HEIGHT_PX = 800;
const CASCADE_WIDTHS_PX = [NARROWEST_PX, 1280] as const;

const dist = useDistBrowser();

/** Comfortably past every preview open and close delay. */
const PAST_DELAYS_MS = 1_000;

/** Call before the first navigation: a controllable clock, and a record of preview requests. */
async function instrumentPreview(page: Page): Promise<void> {
  await page.clock.install();
  await recordWorkerMessages(page, 'preview');
}

async function previewRequests(page: Page): Promise<number> {
  return (await workerMessages(page)).length;
}

/** Let every pending delay elapse, then require that nothing was asked for or shown. */
async function assertNoPreview(page: Page, message: string): Promise<void> {
  await page.clock.runFor(PAST_DELAYS_MS);
  assert.equal(await previewRequests(page), 0, `${message}: a preview was requested`);
  assert.ok(await isPreviewHidden(page), `${message}: a preview opened`);
}

/** Find the first built route carrying a note link and return `{ route, target }`. */
async function findFirstNoteLink(
  page: Page,
  navigate: (route: string) => Promise<void> = (route) => dist.visit(page, route),
): Promise<{ route: string; target: string }> {
  for (const candidate of dist.routes) {
    await navigate(candidate);
    const href = await page.evaluate(
      () => document.querySelector<HTMLAnchorElement>('a[href^="/notes/"]')?.getAttribute('href') ?? '',
    );
    if (href !== '') return { route: candidate, target: href };
  }
  assert.fail('no built route carries a note link');
}

function isPreviewHidden(page: Page): Promise<boolean> {
  return page.evaluate(() => document.querySelector<HTMLElement>('#link-preview')?.hidden !== false);
}

/** Install a MutationObserver counting transitions to `hidden === expectedHidden`. */
function observePreviewHiddenTransitions(page: Page, key: string, countWhenHidden: boolean): Promise<void> {
  return page.evaluate(
    ({ prop, targetHidden }) => {
      const panel = document.querySelector<HTMLElement>('#link-preview')!;
      const counter = { count: 0 };
      (window as unknown as Record<string, { count: number }>)[prop] = counter;
      new MutationObserver(() => {
        if (panel.hidden === targetHidden) counter.count += 1;
      }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
    },
    { prop: key, targetHidden: countWhenHidden },
  );
}

function readObservedCount(page: Page, key: string): Promise<number> {
  return page.evaluate((prop) => (window as unknown as Record<string, { count: number }>)[prop]!.count, key);
}

// --- Link previews ------------------------------------------------------------

test('the link preview opens on hover and on focus, and never leaves the viewport', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    const panelState = () =>
      page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('#link-preview');
        if (panel === null) return undefined;
        const rect = panel.getBoundingClientRect();
        return {
          isHidden: panel.hidden,
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          title: panel.querySelector('strong')?.textContent ?? '',
          excerpt: panel.querySelector('p')?.textContent ?? '',
          elements: [...panel.querySelectorAll('*')].map((node) => node.localName).sort(),
        };
      });

    const { route, target } = await findFirstNoteLink(page);
    await dist.visit(page, route);
    const link = page.locator(`a[href="${target}"]`).first();

    // Hover
    await link.hover();
    await waitForPreview(page, true);
    const hovered = (await panelState())!;
    assert.ok(hovered.title.length > 0, 'the preview opened with no title');
    assert.deepEqual(hovered.elements, ['p', 'strong'], 'unexpected nodes inside preview panel');
    assert.ok(hovered.left >= 0 && hovered.top >= 0, `panel clipped top/left: (${hovered.left}, ${hovered.top})`);
    assert.ok(hovered.right <= NARROWEST_PX, `panel exceeds ${NARROWEST_PX}px (${hovered.right}px)`);
    assert.ok(hovered.bottom <= VIEWPORT_HEIGHT_PX, `panel exceeds ${VIEWPORT_HEIGHT_PX}px (${hovered.bottom}px)`);
    assert.equal(await link.getAttribute('aria-describedby'), 'link-preview');

    // Escape
    await page.keyboard.press('Escape');
    await waitForPreview(page, false);
    assert.equal(await link.getAttribute('aria-describedby'), null);

    // Keyboard focus via Tab
    await page.mouse.move(0, 0);
    let reached = false;
    for (let press = 0; press < 40 && !reached; press += 1) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate((href) => document.activeElement?.getAttribute('href') === href, target);
    }
    assert.ok(reached, `tabbing never reached ${target}`);
    await waitForPreview(page, true);
    const focused = (await panelState())!;
    assert.equal(focused.title, hovered.title, 'focus and hover produced different titles');
    assert.equal(focused.excerpt, hovered.excerpt, 'focus and hover produced different excerpts');

    // Scroll dismisses
    await page.mouse.wheel(0, 200);
    await waitForPreview(page, false);

    // Heading target
    await page.evaluate((href) => {
      const probe = document.createElement('a');
      probe.href = `${href}#introduction`;
      probe.id = 'probe-heading-target';
      probe.textContent = 'probe';
      document.querySelector('main')!.append(probe);
    }, target);
    await page.locator('#probe-heading-target').hover();
    await waitForPreview(page, true);
    const withHeading = (await panelState())!;
    assert.equal(withHeading.title, hovered.title, 'a heading target previewed a different note');
    assert.deepEqual(withHeading.elements, ['p', 'span', 'strong']);
    assert.equal(
      await page.evaluate(() => document.querySelector('#link-preview .preview-fragment')?.textContent ?? ''),
      '#introduction',
    );
    await page.keyboard.press('Escape');
    await waitForPreview(page, false);

    // Link still navigates
    await link.click();
    await page.waitForURL(`**${target}`, { timeout: 10_000 });
    assert.match(new URL(page.url()).pathname, /^\/notes\//, 'following a previewed link did not navigate');
  });
}, 180_000);

test('no link previews the page it is already on', async (context) => {
  await dist.withContext(context, { viewport: { width: 1280, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await instrumentPreview(page);
    let checked = 0;
    for (const route of dist.routes.filter((candidate) => candidate.startsWith('/notes/')).slice(0, 4)) {
      await dist.visit(page, route);
      const selfLinks = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLAnchorElement>('a[href]')]
          .filter((link) => link.pathname === location.pathname)
          .map((link) => link.getAttribute('href') ?? ''),
      );
      assert.ok(selfLinks.length > 0, `${route}: no same-page link found`);

      await page.keyboard.press('Tab');
      await assertNoPreview(page, `${route}: first Tab`);
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-describedby') ?? null),
        null,
        `${route}: first focusable control described by preview panel`,
      );

      for (const href of selfLinks.slice(0, 8)) {
        try {
          await page.locator(`a[href="${href}"]`).first().hover({ timeout: 2_000 });
        } catch {
          continue;
        }
        await assertNoPreview(page, `${route}: hovering "${href}"`);
        checked += 1;
      }
    }
    assert.ok(checked > 0, 'no same-page link was hovered, so nothing was measured');
  });
}, 180_000);

test('a tap opens no preview', async (context) => {
  await dist.withContext(
    context,
    { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true },
    async (_, page) => {
      await instrumentPreview(page);
      const { route, target } = await findFirstNoteLink(page);
      await dist.visit(page, route);
      await page.evaluate(() => document.addEventListener('click', (event) => event.preventDefault(), true));
      await observePreviewHiddenTransitions(page, 'tapShown', false);

      const box = (await page.locator(`a[href="${target}"]`).first().boundingBox())!;
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await assertNoPreview(page, 'a tap');
      assert.equal(await readObservedCount(page, 'tapShown'), 0, 'a tap opened a preview');
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('href') ?? ''),
        target,
        'the tap did not land on the link',
      );

      // Re-measure box after reload so layout settling cannot cause a coordinate flake.
      await dist.visit(page, route);
      const link = page.locator(`a[href="${target}"]`).first();
      await link.scrollIntoViewIfNeeded();
      const settled = (await link.boundingBox())!;
      await page.touchscreen.tap(settled.x + settled.width / 2, settled.y + settled.height / 2);
      await page.waitForURL(`**${target}`, { timeout: 10_000 });
      assert.match(new URL(page.url()).pathname, /^\/notes\//, 'the tap did not follow the link');
    },
  );
}, 120_000);

test('a link with child elements is one link, and an internal crossing retries after a failure', async (context) => {
  await dist.withContext(context, { viewport: { width: 1280, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await page.clock.install();
    let foundRoute: string | undefined;
    for (const route of dist.routes.filter((candidate) => candidate.startsWith('/notes/'))) {
      await dist.visit(page, route);
      const children = await page.evaluate(
        () => document.querySelector<HTMLAnchorElement>('nav.collection-pager a[href^="/notes/"]')?.children.length ?? 0,
      );
      if (children > 1) {
        foundRoute = route;
        break;
      }
    }
    if (foundRoute === undefined) {
      return context.skip('no built route carries a pager link with child elements — run `pnpm run build:fixture`');
    }

    const targetSlug = await page.evaluate(
      () =>
        document
          .querySelector<HTMLAnchorElement>('nav.collection-pager a[href^="/notes/"]')
          ?.pathname.replace(/^\/notes\/|\/$/g, '') ?? '',
    );
    assert.ok(
      await page.evaluate(async (slug) => (await fetch(`/notes/${slug}/`)).ok, targetSlug),
      `${foundRoute}: pager target "${targetSlug}" not served`,
    );

    const first = page.locator('nav.collection-pager a .pager-direction').first();
    const second = page.locator('nav.collection-pager a .pager-title').first();
    await first.scrollIntoViewIfNeeded();
    const centre = (box: { x: number; y: number; width: number; height: number }) =>
      [box.x + box.width / 2, box.y + box.height / 2] as const;

    // 1. Internal child crossing does not dismiss or flicker.
    await page.mouse.move(...centre((await first.boundingBox())!));
    await waitForPreview(page, true);
    await observePreviewHiddenTransitions(page, 'crossingHides', true);
    await page.mouse.move(...centre((await second.boundingBox())!));
    await page.clock.runFor(PAST_DELAYS_MS);
    assert.equal(await readObservedCount(page, 'crossingHides'), 0, 'crossing children hid preview');
    assert.equal(await isPreviewHidden(page), false, 'crossing children left preview dismissed');

    // 2. Internal child crossing retries after a failed snapshot fetch.
    let isFailing = true;
    await page.route('**/data/site.*', (route) =>
      isFailing ? route.fulfill({ status: 500, body: 'nope' }) : route.fallback(),
    );
    await page.goto(`${dist.origin}${foundRoute}`, { waitUntil: 'load' });
    await first.scrollIntoViewIfNeeded();
    const refused = page.waitForResponse('**/data/site.*');
    await page.mouse.move(...centre((await first.boundingBox())!));
    await page.clock.runFor(PAST_DELAYS_MS);
    await refused;
    assert.ok(await isPreviewHidden(page), 'failed snapshot request still opened preview');

    isFailing = false;
    await page.mouse.move(...centre((await second.boundingBox())!));
    await waitForPreview(page, true).catch(() => {
      assert.fail('after a failed snapshot load, crossing between child elements never retried');
    });
  });
}, 180_000);

test('a link that is not a published note previews nothing and requests nothing', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await instrumentPreview(page);
    // Arms the client's `snapshot-result` event, the signal that a reply was handled.
    await page.addInitScript(() => {
      const state = window as unknown as { __snapshotMeasurement: boolean; __replies: number };
      state.__snapshotMeasurement = true;
      state.__replies = 0;
      document.addEventListener('snapshot-result', () => {
        state.__replies += 1;
      });
    });
    await dist.visit(page, '/');
    const published = await page.evaluate(
      () => document.querySelector<HTMLAnchorElement>('a[href^="/notes/"]')?.getAttribute('href') ?? '',
    );
    assert.notEqual(published, '', '/ carries no note link');

    const probes = [`//example.invalid${published}`, 'https://example.invalid/x', '/tags/probe/'];
    const unknownSlug = '/notes/not-a-published-note/';
    const probeId = (href: string) => `probe-${href.replaceAll(/\W/g, '')}`;

    const requested: string[] = [];
    page.on('request', (request) => requested.push(request.url()));

    await page.evaluate((hrefs) => {
      const main = document.querySelector('main')!;
      for (const href of hrefs) {
        const link = document.createElement('a');
        link.href = href;
        link.id = `probe-${href.replaceAll(/\W/g, '')}`;
        link.textContent = 'probe';
        main.append(link);
      }
    }, [...probes, unknownSlug]);

    for (const href of probes) {
      await page.locator(`#${probeId(href)}`).hover();
      await assertNoPreview(page, `hovering ${href}`);
    }
    assert.deepEqual(
      requested.filter((url) => !url.startsWith(`${dist.origin}/`)),
      [],
      'hovering non-note link issued an off-origin request',
    );
    assert.deepEqual(
      requested.filter((url) => url.includes('/data/site.')),
      [],
      'hovering non-note link fetched the snapshot',
    );

    await page.locator(`#${probeId(unknownSlug)}`).hover();
    await page.clock.runFor(PAST_DELAYS_MS);
    await page.waitForFunction(() => (window as unknown as { __replies: number }).__replies === 1);
    assert.ok(await isPreviewHidden(page), `hovering ${unknownSlug} previewed an unpublished slug`);
  });
}, 120_000);

test('a link brushed past opens no preview, and a shown preview closes when the pointer leaves', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    await instrumentPreview(page);
    const { route, target } = await findFirstNoteLink(page);
    await dist.visit(page, route);
    await observePreviewHiddenTransitions(page, 'previewShown', false);

    // The dwell is measured on the page clock, so harness latency cannot exceed the open delay.
    const dispatchPointer = (type: 'pointerover' | 'pointerout') =>
      page.evaluate(
        ({ selector, event }) => {
          document.querySelector(selector)!.dispatchEvent(
            new PointerEvent(event, { bubbles: true, pointerType: 'mouse', relatedTarget: document.querySelector('main') }),
          );
        },
        { selector: `a[href="${target}"]`, event: type },
      );
    await page.clock.pauseAt(new Date(Date.now() + 60_000));
    await dispatchPointer('pointerover');
    await page.clock.runFor(40);
    await dispatchPointer('pointerout');
    await assertNoPreview(page, 'brushing past');
    assert.equal(await readObservedCount(page, 'previewShown'), 0, 'brushing past opened a preview');
    await page.clock.resume();

    await page.locator(`a[href="${target}"]`).first().hover();
    await waitForPreview(page, true);
    await page.mouse.move(1, VIEWPORT_HEIGHT_PX - 1);
    await waitForPreview(page, false);
  });
}, 120_000);

test('a failed snapshot request fails silently and is retried', async (context) => {
  await dist.withContext(context, { viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } }, async (_, page) => {
    let isFailing = true;
    await page.route('**/data/site.*', (route) =>
      isFailing ? route.fulfill({ status: 500, body: 'nope' }) : route.fallback(),
    );

    const noise: string[] = [];
    page.on('console', (message) => {
      if (message.type() !== 'error' || message.location().url.includes('/data/site.')) return;
      noise.push(`console: ${message.text()}`);
    });
    page.on('pageerror', (error) => noise.push(`uncaught: ${error.message}`));
    await page.clock.install();

    const { target } = await findFirstNoteLink(page, async (candidate) => {
      await page.goto(`${dist.origin}${candidate}`, { waitUntil: 'load' });
    });

    const link = page.locator(`a[href="${target}"]`).first();
    const refused = page.waitForResponse('**/data/site.*');
    await link.hover();
    await refused;
    await page.clock.runFor(PAST_DELAYS_MS);
    assert.ok(await isPreviewHidden(page), 'failed snapshot request opened a preview');
    assert.deepEqual(noise, [], 'failed snapshot request logged console/page error');
    assert.equal(await link.getAttribute('href'), target);

    isFailing = false;
    const box = (await link.boundingBox())!;
    await page.mouse.move(0, 0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await waitForPreview(page, true);
    assert.deepEqual(noise, [], 'retry logged console/page error');
  });
}, 120_000);

// --- Static and print graph operability ---------------------------------------

test('the graph is drawn, linked, and operable with scripting disabled', async (context) => {
  await dist.withContext(
    context,
    { javaScriptEnabled: false, viewport: { width: NARROWEST_PX, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      let figuresChecked = 0;
      let emptyStatesChecked = 0;

      for (const width of CASCADE_WIDTHS_PX) {
        await page.setViewportSize({ width, height: VIEWPORT_HEIGHT_PX });
        for (const route of dist.routes.filter((c) => c.startsWith('/notes/') || c === '/graph/')) {
          await dist.visit(page, route);
          const measured = await page.evaluate(() => {
            const box = (element: Element) => element.getBoundingClientRect();
            const region = document.querySelector<HTMLElement>('section.graph-region');
            if (region === null) return undefined;
            const svg = region.querySelector<SVGSVGElement>('svg.graph-svg');
            const emptyState = region.querySelector<HTMLElement>('.empty-state');
            if (svg === null) {
              return {
                hasFigure: false,
                emptyVisible: emptyState !== null && box(emptyState).height > 0,
                nodes: [],
                tableOpens: false,
                svgWidth: 0,
                svgHeight: 0,
              };
            }
            const details = region.querySelector<HTMLDetailsElement>('details.graph-table');
            if (details !== null) details.open = true;
            return {
              hasFigure: true,
              emptyVisible: false,
              svgWidth: box(svg).width,
              svgHeight: box(svg).height,
              nodes: [...region.querySelectorAll<SVGAElement>('a.graph-node')].map((node) => ({
                href: node.getAttribute('href') ?? '',
                name: node.getAttribute('aria-label') ?? '',
                width: box(node).width,
                height: box(node).height,
              })),
              tableOpens:
                details !== null &&
                [...details.querySelectorAll<HTMLElement>('tbody tr')].every((row) => box(row).height > 0),
            };
          });

          const where = `${route} at ${width}px`;
          assert.ok(measured !== undefined, `${where}: no graph region at all`);
          if (!measured.hasFigure) {
            assert.ok(measured.emptyVisible, `${where}: no figure and no visible empty state`);
            emptyStatesChecked += 1;
            continue;
          }
          assert.ok(measured.svgWidth > 0 && measured.svgHeight > 0, `${where}: graph zero size`);
          assert.ok(measured.nodes.length > 0, `${where}: graph draws no node links`);
          for (const node of measured.nodes) {
            assert.match(node.href, /^\/notes\/[^/]+\/$/, `${where}: invalid node href "${node.href}"`);
            assert.ok(node.name.trim() !== '', `${where}: node missing accessible name`);
            assert.ok(node.width > 0 && node.height > 0, `${where}: node "${node.name}" zero size`);
          }
          assert.ok(measured.tableOpens, `${where}: equivalent table does not open without scripting`);
          figuresChecked += 1;
        }
      }
      assert.ok(emptyStatesChecked > 0 || figuresChecked > 0, 'no graph region was inspected');
      assert.ok(
        figuresChecked > 0 || entries.every((entry) => localGraph(entry, getEntry).edges.length === 0),
        'no drawn graph was inspected and the corpus is not edge-free',
      );
    },
  );
}, 180_000);

test('the keyboard reaches every graph node, in the order the layout documents', async (context) => {
  const drawn = entries.filter((entry) => localGraph(entry, getEntry).edges.length > 0);
  context.skip(drawn.length === 0, 'no note draws a graph on this corpus — run `pnpm run build:fixture`');

  await dist.withContext(
    context,
    { viewport: { width: CASCADE_WIDTHS_PX.at(-1)!, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      const subject = [...drawn].sort((a, b) => {
        const diff = localGraph(b, getEntry).nodes.length - localGraph(a, getEntry).nodes.length;
        return diff !== 0 ? diff : a.slug < b.slug ? -1 : 1;
      })[0]!;
      const expected = localGraph(subject, getEntry).nodes.map((node) => noteRoute(node.entry.slug));

      await dist.visit(page, noteRoute(subject.slug));
      await page.focus('.graph-canvas');

      const reached: string[] = [];
      for (let step = 0; step < expected.length + 2; step += 1) {
        await page.keyboard.press('Tab');
        const href = await page.evaluate(() => {
          const active = document.activeElement;
          return active !== null && active.classList.contains('graph-node') ? active.getAttribute('href') : undefined;
        });
        if (href === undefined || href === null) break;
        reached.push(href);
      }
      assert.deepEqual(reached, expected, `${subject.slug}: graph tab order mismatch`);
    },
  );
}, 120_000);

/**
 * Measured with `checkVisibility()` under `media: print`, never a bounding box:
 * a closed `<details>` hides its body via `content-visibility: hidden` on
 * `::details-content` while keeping non-zero box geometry (same trap recorded
 * for the explorer rail in `tests/rendered-page.test.ts`). Both screen-hidden
 * and print-visible directions are asserted.
 */
test('the graph table prints even when its disclosure is closed', async (context) => {
  const drawn = entries.filter((entry) => localGraph(entry, getEntry).edges.length > 0);
  context.skip(drawn.length === 0, 'no note draws a graph on this corpus — run `pnpm run build:fixture`');

  await dist.withContext(
    context,
    { viewport: { width: CASCADE_WIDTHS_PX.at(-1)!, height: VIEWPORT_HEIGHT_PX } },
    async (_, page) => {
      let inspected = 0;
      for (const route of [noteRoute(drawn[0]!.slug), '/graph/']) {
        if (!dist.routes.includes(route)) continue;
        await dist.visit(page, route);

        const measure = () =>
          page.evaluate(() => {
            const details = document.querySelector<HTMLDetailsElement>('details.graph-table');
            if (details === null) return undefined;
            const rows = [...details.querySelectorAll<HTMLElement>('tbody tr')];
            const summary = details.querySelector('summary');
            return {
              isOpen: details.open,
              rows: rows.length,
              visibleRows: rows.filter((row) => row.checkVisibility()).length,
              summaryVisible: summary?.checkVisibility() ?? false,
              marker: summary === null ? '' : getComputedStyle(summary).listStyleType,
            };
          });

        const onScreen = await measure();
        if (onScreen === undefined) continue;
        assert.equal(onScreen.isOpen, false, `${route}: table starts open`);
        assert.ok(onScreen.rows > 0, `${route}: table has no rows`);
        assert.ok(onScreen.summaryVisible, `${route}: disclosure control hidden`);
        assert.equal(onScreen.visibleRows, 0, `${route}: closed disclosure shows rows on screen`);

        await page.emulateMedia({ media: 'print' });
        const onPaper = await measure();
        assert.ok(onPaper !== undefined, `${route}: table disappeared under print`);
        assert.equal(onPaper.visibleRows, onPaper.rows, `${route}: rows missing from printed table`);
        assert.ok(onPaper.summaryVisible, `${route}: table caption missing on print`);
        assert.equal(onPaper.marker, 'none', `${route}: disclosure marker shown on print`);
        await page.emulateMedia({ media: 'screen' });
        inspected += 1;
      }
      assert.ok(inspected > 0, 'no graph table was inspected under print media');
    },
  );
}, 120_000);
