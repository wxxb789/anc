/**
 * Real-Chromium verification of the seven built-in theme presets, orthogonal
 * `data-theme` / `data-scheme` switching, publisher default without JS,
 * default-reset storage cleanup, scroll-anchor preservation, CJK IME `/`
 * shortcut, and transient surface coordination.
 */

import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';
import type { ConsoleMessage, Page } from 'playwright';

import { THEME_PRESETS } from '../src/lib/themes.ts';
import { entries } from '../src/lib/content.ts';
import { isSearchShortcut, isTypingTarget } from '../src/scripts/search-dialog.ts';
import { serveDist, type ServedSite } from './support/browser-site.ts';
import { useBrowser } from './support/browser.ts';
import { useSite } from './support/markdown-browser.ts';
import { COMPONENTS_SITE } from './support/markdown-corpus.ts';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));

const chromium = useBrowser();
const published = useSite(COMPONENTS_SITE);
let served: ServedSite;
let origin = '';

beforeAll(async () => {
  served = await serveDist(DIST);
  origin = served.origin;
});

afterAll(async () => {
  await served?.close();
});

function attachErrorCollector(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error: Error) => errors.push(`pageerror: ${error.message}`));
  return errors;
}

test('search shortcut recognises ASCII /, full-width ／, and IME Process/Unidentified Slash', () => {
  assert.equal(isSearchShortcut({ key: '/', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isSearchShortcut({ key: '/', code: 'Digit7', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true }), true);
  assert.equal(isSearchShortcut({ key: '／', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isSearchShortcut({ key: 'Process', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isSearchShortcut({ key: 'Unidentified', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), true);
  // Active IME composition, Shift+Slash (`?`), and modifier chords must never trigger.
  assert.equal(isSearchShortcut({ key: '/', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: true }), false);
  assert.equal(isSearchShortcut({ key: 'Process', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: true }), false);
  assert.equal(isSearchShortcut({ key: 'Process', code: 'Slash', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true }), false);
  assert.equal(isSearchShortcut({ key: '/', code: 'Slash', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }), false);
  assert.equal(isSearchShortcut({ key: 'a', code: 'KeyA', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }), false);
  assert.equal(isTypingTarget(null), false);
});

test('all 7 theme presets and orthogonal light/dark schemes render cleanly with persistence and default cleanup', async (context) => {
  const browserContext = await chromium.get(context).newContext({ viewport: { width: 1280, height: 800 } });
  const page = await browserContext.newPage();
  const errors = attachErrorCollector(page);

  try {
    // Collect CSP violations on the Node side across EVERY navigation & reload
    // (a window-local array would reset on reload/goto).
    const cspViolations: string[] = [];
    await page.exposeFunction('__recordCspViolation', (detail: string) => {
      cspViolations.push(detail);
    });
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        const record = (window as typeof window & { __recordCspViolation?: (detail: string) => void })
          .__recordCspViolation;
        record?.(`${event.violatedDirective}:${event.blockedURI}`);
      });
    });

    // Pick a rich note when running under fixture corpus, else the first published note.
    const richSlug =
      entries.find((entry) => entry.slug === 'math-and-diagrams')?.slug ??
      entries.find((entry) => entry.slug === 'code-heavy-shell-recipes')?.slug ??
      entries[0]?.slug;
    const route = richSlug ? `/notes/${richSlug}/` : '/';

    await page.goto(`${origin}${route}`, { waitUntil: 'load' });

    // Default state: publisher theme is `garden`, no `data-scheme` override, no storage written.
    const initial = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      siteTheme: document.documentElement.dataset.siteTheme,
      scheme: document.documentElement.dataset.scheme,
      storedTheme: localStorage.getItem('publish:theme'),
      storedScheme: localStorage.getItem('publish:scheme'),
      selectValue: document.querySelector<HTMLSelectElement>('#theme-select')?.value,
      optionCount: document.querySelectorAll('#theme-select option').length,
    }));
    assert.equal(initial.theme, 'garden');
    assert.equal(initial.siteTheme, 'garden');
    assert.equal(initial.scheme, undefined);
    assert.equal(initial.storedTheme, null);
    assert.equal(initial.storedScheme, null);
    assert.equal(initial.selectValue, 'garden');
    assert.equal(initial.optionCount, THEME_PRESETS.length);

    // Switch across every preset × light/dark and verify computed surface colors change and zero overflow.
    const seenLightBackgrounds = new Set<string>();
    const seenDarkBackgrounds = new Set<string>();

    for (const preset of THEME_PRESETS) {
      await page.selectOption('#theme-select', preset);
      await page.waitForFunction(
        (expected) => document.documentElement.dataset.theme === expected,
        preset,
      );

      // Verify default cleanup: selecting back to siteTheme removes publish:theme from localStorage.
      const stored = await page.evaluate(() => localStorage.getItem('publish:theme'));
      if (preset === initial.siteTheme) {
        assert.equal(stored, null, 'selecting site default must remove publish:theme from localStorage');
      } else {
        assert.equal(stored, preset, `selecting ${preset} must persist publish:theme`);
      }

      // Force light, measure bg, then dark, measure bg — verify orthogonal polarity flips.
      await page.evaluate(() => {
        document.documentElement.dataset.scheme = 'light';
      });
      const lightState = await page.evaluate(() => ({
        bg: getComputedStyle(document.body).backgroundColor,
        proseFont: getComputedStyle(document.querySelector('.prose') ?? document.body).fontFamily,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }));
      await page.evaluate(() => {
        document.documentElement.dataset.scheme = 'dark';
      });
      const darkState = await page.evaluate(() => ({
        bg: getComputedStyle(document.body).backgroundColor,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }));
      assert.notEqual(
        lightState.bg,
        darkState.bg,
        `${preset}: light and dark background colors did not differ (${lightState.bg})`,
      );
      assert.equal(lightState.overflow, false, `${preset}/light overflowed viewport`);
      assert.equal(darkState.overflow, false, `${preset}/dark overflowed viewport`);
      seenLightBackgrounds.add(lightState.bg);
      seenDarkBackgrounds.add(darkState.bg);

      if (preset === 'songban' || preset === 'marginalia') {
        assert.match(lightState.proseFont, /Georgia|Palatino|Iowan|Songti|serif/i, `${preset} prose must use serif stack`);
      }
    }

    assert.ok(seenLightBackgrounds.size >= 5, `expected distinct light palettes across presets, got ${seenLightBackgrounds.size}`);
    assert.ok(seenDarkBackgrounds.size >= 6, `expected distinct dark palettes across presets, got ${seenDarkBackgrounds.size}`);

    // Test independent persistence across reload (zero FOUC via theme-init.js): select cyanotype + dark.
    await page.evaluate(() => {
      delete document.documentElement.dataset.scheme;
      localStorage.removeItem('publish:scheme');
    });
    await page.selectOption('#theme-select', 'cyanotype');
    // Click #scheme-toggle twice: system -> light -> dark.
    await page.click('#scheme-toggle');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), 'light');
    await page.click('#scheme-toggle');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.scheme), 'dark');

    // Verify zero FOUC: `theme-init.js` must be a render-blocking classic <script>
    // in <head>, AND apply stored preset & scheme on reload even when all deferred
    // module scripts (`preferences.ts` etc.) are blocked.
    const errorsBeforeAbortProbe = errors.length;
    let initScriptUrl = '';
    await page.route('**/_astro/*.js', (r) => {
      const url = r.request().url();
      if (url.includes('theme-init')) {
        initScriptUrl = url;
        return r.continue();
      }
      return r.abort();
    });
    await page.reload({ waitUntil: 'load' });
    const preModule = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.dataset.scheme,
      js: document.documentElement.dataset.js,
      bg: getComputedStyle(document.body).backgroundColor,
      initTag: (() => {
        const script = document.querySelector<HTMLScriptElement>('head > script[src]');
        return script
          ? { defer: script.defer, async: script.async, type: script.type }
          : null;
      })(),
    }));
    assert.ok(initScriptUrl.includes('theme-init'), 'theme-init.js was not requested as its own classic script');
    assert.deepEqual(preModule.initTag, { defer: false, async: false, type: '' }, 'theme-init.js must stay render-blocking');
    assert.equal(preModule.theme, 'cyanotype', 'theme-init.js did not apply theme without deferred module scripts');
    assert.equal(preModule.scheme, 'dark', 'theme-init.js did not apply scheme without deferred module scripts');
    assert.equal(preModule.js, 'on', 'theme-init.js did not mark data-js=on');
    assert.equal(preModule.bg, 'rgb(12, 22, 34)', 'cyanotype dark bg #0c1622 did not apply pre-paint');

    await page.unroute('**/_astro/*.js');
    // Drop only the expected network-abort console error caused by intentionally aborting module chunks above.
    errors.length = errorsBeforeAbortProbe;
    await page.reload({ waitUntil: 'load' });
    const reloaded = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.dataset.scheme,
      selectValue: document.querySelector<HTMLSelectElement>('#theme-select')?.value,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(reloaded.theme, 'cyanotype');
    assert.equal(reloaded.scheme, 'dark');
    assert.equal(reloaded.selectValue, 'cyanotype');
    assert.equal(reloaded.bg, 'rgb(12, 22, 34)', 'cyanotype dark bg #0c1622 did not apply on reload');

    // Full 3-state scheme cycle: dark -> system clears data-scheme & publish:scheme.
    await page.click('#scheme-toggle');
    const afterSystem = await page.evaluate(() => ({
      scheme: document.documentElement.dataset.scheme,
      storedScheme: localStorage.getItem('publish:scheme'),
      label: document.querySelector('#scheme-toggle')?.textContent ?? '',
    }));
    assert.equal(afterSystem.scheme, undefined, 'cycling to system must remove data-scheme');
    assert.equal(afterSystem.storedScheme, null, 'cycling to system must remove publish:scheme');
    assert.ok(afterSystem.label.trim() !== '', '#scheme-toggle label must not be empty');

    // Switch back to dark to verify resetting theme to publisher default preserves scheme.
    await page.click('#scheme-toggle');
    await page.click('#scheme-toggle');

    // Selecting back to publisher default (`garden`) removes `publish:theme` while keeping `publish:scheme`.
    await page.selectOption('#theme-select', 'garden');
    const afterReset = await page.evaluate(() => ({
      storedTheme: localStorage.getItem('publish:theme'),
      storedScheme: localStorage.getItem('publish:scheme'),
      scheme: document.documentElement.dataset.scheme,
    }));
    assert.equal(afterReset.storedTheme, null);
    assert.equal(afterReset.storedScheme, 'dark');
    assert.equal(afterReset.scheme, 'dark');

    // Verify full-width `／` opens search dialog and does not trigger when typing in text input,
    // does not hijack focused `<select>` (#theme-select), and still triggers on non-text inputs (checkbox).
    await page.focus('#theme-select');
    await page.keyboard.press('/');
    assert.equal(
      await page.evaluate(() => document.querySelector<HTMLDialogElement>('#search-dialog')?.open),
      false,
      'pressing / while #theme-select is focused must not hijack focus into #search-dialog',
    );
    await page.evaluate(() => {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.id = 'non-text-probe';
      document.querySelector('main')?.append(box);
      box.focus();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: '／', code: 'Slash', bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => document.querySelector<HTMLDialogElement>('#search-dialog')?.open === true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector<HTMLDialogElement>('#search-dialog')?.open === false);

    // Verify surface coordination: opening search or changing theme dismisses an active #link-preview.
    const firstNoteLink = await page.evaluate(
      (current) =>
        [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/notes/"]')]
          .map((link) => link.getAttribute('href'))
          .find((href) => href !== null && href !== current && !href.includes('#')) ?? null,
      route,
    );
    if (firstNoteLink !== null && firstNoteLink !== route) {
      await page.locator(`a[href="${firstNoteLink}"]`).first().hover();
      await page.waitForFunction(
        () => document.querySelector<HTMLElement>('#link-preview')?.hidden === false,
        undefined,
        { timeout: 5_000 },
      );
      await page.selectOption('#theme-select', 'zettel');
      await page.waitForFunction(
        () => document.querySelector<HTMLElement>('#link-preview')?.hidden === true,
        undefined,
        { timeout: 5_000 },
      );
      await page.mouse.move(1, 1);
      await page.locator(`a[href="${firstNoteLink}"]`).first().hover();
      await page.waitForFunction(
        () => document.querySelector<HTMLElement>('#link-preview')?.hidden === false,
        undefined,
        { timeout: 5_000 },
      );
      // Open search via `/` keyboard shortcut without moving pointer off the hovered link,
      // proving `dismissTransientSurfaces()` (not pointerout/focusin) closed `#link-preview`.
      await page.keyboard.press('/');
      await page.waitForFunction(
        () => document.querySelector<HTMLElement>('#link-preview')?.hidden === true,
        undefined,
        { timeout: 5_000 },
      );
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelector<HTMLDialogElement>('#search-dialog')?.open === false);
    }

    // Verify print media forces light paper tokens even while dark scheme is active
    // (checking token-driven computed properties, not hardcoded body #fff/#000).
    await page.selectOption('#theme-select', 'instrument');
    await page.evaluate(() => {
      document.documentElement.dataset.scheme = 'dark';
    });
    await page.emulateMedia({ media: 'print' });
    const printColors = await page.evaluate(() => {
      const link = document.querySelector<HTMLElement>('main a');
      return {
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        surfaceAlt: getComputedStyle(document.documentElement).getPropertyValue('--color-surface-alt').trim(),
        linkColor: link ? getComputedStyle(link).color : null,
      };
    });
    assert.equal(printColors.colorScheme, 'light', 'print media did not override data-scheme=dark to light');
    assert.equal(printColors.surfaceAlt, '#f5f5f5', 'print media did not apply light paper --color-surface-alt');
    if (printColors.linkColor !== null) {
      assert.equal(printColors.linkColor, 'rgb(0, 94, 112)', 'instrument link token did not resolve to light #005e70 in print');
    }
    await page.emulateMedia({ media: 'screen' });

    // Verify scroll-anchor preservation when switching sans (garden) -> serif (songban) mid-article.
    await page.setViewportSize({ width: 320, height: 600 });
    for (const preset of THEME_PRESETS) {
      await page.selectOption('#theme-select', preset);
      const overflow320 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(overflow320, false, `${preset} overflowed horizontally at 320px`);
    }
    await page.selectOption('#theme-select', 'garden');
    const scrollAnchor = await page.evaluate(() => {
      window.scrollTo({ top: Math.min(800, document.documentElement.scrollHeight / 2), behavior: 'instant' });
      if (window.scrollY <= 0) return null;
      const headerH = document.querySelector<HTMLElement>('.site-header')?.getBoundingClientRect().height ?? 0;
      const blocks = [...document.querySelectorAll<HTMLElement>('main .prose :is(h1, h2, h3, h4, p, li, pre, blockquote, figure, table)')];
      const index = blocks.findIndex((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().bottom > headerH + 8);
      if (index === -1) return null;
      return { index, topBefore: blocks[index]!.getBoundingClientRect().top };
    });
    if (scrollAnchor !== null) {
      await page.selectOption('#theme-select', 'songban');
      const topAfter = await page.evaluate((index) => {
        const blocks = [...document.querySelectorAll<HTMLElement>('main .prose :is(h1, h2, h3, h4, p, li, pre, blockquote, figure, table)')];
        return blocks[index]!.getBoundingClientRect().top;
      }, scrollAnchor.index);
      assert.ok(
        Math.abs(topAfter - scrollAnchor.topBefore) <= 4,
        `scroll anchor jumped by ${(topAfter - scrollAnchor.topBefore).toFixed(1)}px on garden -> songban switch`,
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Verify rich surfaces (prose, syntax highlighting, build-time pele diagrams, NoteGraph)
    // across all 7 × 2 = 14 preset × polarity combinations on the fixture corpus, failing if
    // any expected surface is missing instead of silently passing.
    if (entries.length > 1) {
      const richChecks = [
        { targetRoute: '/notes/code-heavy-shell-recipes/', selector: '.code-block pre .token-keyword', prop: 'color' as const, label: 'syntax highlighting' },
        { targetRoute: '/notes/math-and-diagrams/', selector: '.diagram svg.pele', prop: 'color' as const, label: 'pele diagram' },
        { targetRoute: '/graph/', selector: 'svg.graph-svg .graph-label', prop: 'fill' as const, label: 'NoteGraph' },
      ];
      for (const { targetRoute, selector, prop, label } of richChecks) {
        await page.goto(`${origin}${targetRoute}`, { waitUntil: 'load' });
        const observed = new Set<string>();
        for (const preset of THEME_PRESETS) {
          await page.selectOption('#theme-select', preset);
          for (const scheme of ['light', 'dark'] as const) {
            await page.evaluate((s) => {
              document.documentElement.dataset.scheme = s;
            }, scheme);
            const value = await page.evaluate(
              ({ sel, cssProp }) => {
                const el = document.querySelector(sel);
                return el ? getComputedStyle(el)[cssProp] : null;
              },
              { sel: selector, cssProp: prop },
            );
            assert.ok(value !== null && value !== '', `${targetRoute} (${preset}/${scheme}): missing ${label} element (${selector})`);
            observed.add(`${scheme}:${value}`);
          }
        }
        assert.ok(observed.size >= 10, `${targetRoute}: ${label} computed ${prop} did not vary across 14 preset × scheme palettes (saw ${observed.size})`);
      }
    }

    assert.deepEqual(cspViolations, [], `CSP violations recorded: ${cspViolations.join('; ')}`);
    assert.deepEqual(errors, [], `unexpected browser/CSP errors during theme switching: ${errors.join('; ')}`);
  } finally {
    await browserContext.close();
  }
}, 180_000);

test('publisher theme: in publish.config.yaml applies statically with JavaScript disabled', async (context) => {
  await chromium.withPage(
    async (page) => {
      await page.goto(`${published.origin}/notes/plain/`, { waitUntil: 'load' });
      const state = await page.evaluate(() => ({
        theme: document.documentElement.getAttribute('data-theme'),
        siteTheme: document.documentElement.getAttribute('data-site-theme'),
        scheme: document.documentElement.getAttribute('data-scheme'),
        bg: getComputedStyle(document.body).backgroundColor,
        proseFont: getComputedStyle(document.querySelector('.prose')!).fontFamily,
        selectDisplay: getComputedStyle(document.querySelector('#theme-select')!).display,
        schemeDisplay: getComputedStyle(document.querySelector('#scheme-toggle')!).display,
      }));
      assert.equal(state.theme, 'songban');
      assert.equal(state.siteTheme, 'songban');
      assert.equal(state.scheme, null);
      assert.equal(state.bg, 'rgb(246, 241, 231)', 'songban light background #f6f1e7 did not render without JS');
      assert.match(state.proseFont, /Georgia|Palatino|Iowan|Songti|serif/i);
      assert.equal(state.selectDisplay, 'none', '#theme-select must stay hidden without JavaScript');
      assert.equal(state.schemeDisplay, 'none', '#scheme-toggle must stay hidden without JavaScript');
    },
    { javaScriptEnabled: false, viewport: { width: 1280, height: 800 } },
    context,
  );
}, 180_000);
