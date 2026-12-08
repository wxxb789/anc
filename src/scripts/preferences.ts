/**
 * Theme preset, color-scheme polarity, and reader-mode controls.
 *
 * Bundled by Astro as an external module, so the built HTML carries no inline
 * script and no inline event handler. `theme-init.js` has already applied the
 * stored preferences before paint; this module only handles later changes.
 *
 * Theme identity (`data-theme`) and color-scheme polarity (`data-scheme`) are
 * orthogonal attributes on `<html>`:
 * - Selecting back to the publisher's default (`data-site-theme`) removes
 *   `publish:theme` from storage so future publisher theme changes flow through.
 * - Switching presets briefly suppresses CSS transitions (`data-theme-switching`)
 *   and locks the top visible reading block's viewport offset so sans <-> serif
 *   measure/leading changes do not jump the reader's position.
 */

import {
  DEFAULT_THEME_PRESET,
  SCHEME_NAMES,
  isThemePreset,
  type SchemeName,
  type ThemePreset,
} from '../lib/themes.ts';
import { SCHEME_DATASET } from '../lib/translations.ts';
import { dismissTransientSurfaces } from './surfaces.ts';

/*
 * These three keys are also read by `src/scripts/theme-init.js`, which cannot
 * import them: it must stay a classic, import-free script to load render-
 * blocking before first paint. `tests/design-tokens.test.ts` asserts both
 * files declare the exact same storage keys and preset allowlist.
 */
const THEME_KEY = 'publish:theme';
const SCHEME_KEY = 'publish:scheme';
const READER_KEY = 'publish:reader';

const root = document.documentElement;

/** Storage can be unavailable or full; a failed write must not break controls. */
function persist(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* Preference is not persisted; the current page still reflects the choice. */
  }
}

function siteDefaultTheme(): ThemePreset {
  const value = root.dataset.siteTheme;
  return isThemePreset(value) ? value : DEFAULT_THEME_PRESET;
}

function currentTheme(): ThemePreset {
  const value = root.dataset.theme;
  return isThemePreset(value) ? value : siteDefaultTheme();
}

function currentScheme(): SchemeName {
  const value = root.dataset.scheme;
  return SCHEME_NAMES.includes(value as SchemeName) ? (value as SchemeName) : 'system';
}

function showScheme(scheme: SchemeName, button: HTMLButtonElement): void {
  button.textContent = button.dataset[SCHEME_DATASET[scheme]] ?? scheme;
}

function showReader(on: boolean, button: HTMLButtonElement): void {
  button.setAttribute('aria-pressed', String(on));
}

/** Capture the top visible reading block so preset font/measure swaps preserve position. */
function captureReadingAnchor(): { element: HTMLElement; top: number } | undefined {
  if (window.scrollY <= 0) return undefined;
  const headerHeight = document.querySelector<HTMLElement>('.site-header')?.getBoundingClientRect().height ?? 0;
  // Check leaf prose reading blocks first: querying `main > article` in the
  // same tree-order list would always match the outer `<article>` wrapper
  // ahead of its inner paragraphs and defeat scroll preservation on note pages.
  const selectorGroups = [
    'main .prose :is(h1, h2, h3, h4, p, li, pre, blockquote, figure, table)',
    'main > :is(section, header)',
  ];
  for (const selector of selectorGroups) {
    for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      const rect = element.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.bottom > headerHeight + 8 && rect.top < window.innerHeight) {
        return { element, top: rect.top };
      }
    }
  }
  return undefined;
}

function restoreReadingAnchor(anchor: { element: HTMLElement; top: number } | undefined): void {
  if (anchor === undefined || !anchor.element.isConnected) return;
  const delta = anchor.element.getBoundingClientRect().top - anchor.top;
  if (Math.abs(delta) >= 1) {
    window.scrollBy({ top: delta, behavior: 'instant' });
  }
}

let switchingFrame = 0;

/** Suppress transitions for one paint frame so preset switches never stagger-flicker. */
function withoutTransitions(apply: () => void): void {
  root.dataset.themeSwitching = 'on';
  apply();
  if (switchingFrame !== 0) cancelAnimationFrame(switchingFrame);
  switchingFrame = requestAnimationFrame(() => {
    switchingFrame = requestAnimationFrame(() => {
      delete root.dataset.themeSwitching;
      switchingFrame = 0;
    });
  });
}

function applyTheme(preset: ThemePreset, select: HTMLSelectElement): void {
  dismissTransientSurfaces();
  const anchor = captureReadingAnchor();
  withoutTransitions(() => {
    root.dataset.theme = preset;
    // Selecting back to the publisher's default removes the stored override so
    // future site-default changes take effect automatically.
    persist(THEME_KEY, preset === siteDefaultTheme() ? null : preset);
    select.value = preset;
    restoreReadingAnchor(anchor);
  });
}

function applyScheme(scheme: SchemeName, button: HTMLButtonElement): void {
  dismissTransientSurfaces();
  withoutTransitions(() => {
    if (scheme === 'system') delete root.dataset.scheme;
    else root.dataset.scheme = scheme;
    persist(SCHEME_KEY, scheme === 'system' ? null : scheme);
    showScheme(scheme, button);
  });
}

function applyReader(on: boolean, button: HTMLButtonElement): void {
  dismissTransientSurfaces();
  if (on) root.dataset.reader = 'on';
  else delete root.dataset.reader;
  persist(READER_KEY, on ? 'on' : null);
  showReader(on, button);
}

/*
 * Initial sync only reads the DOM, never writes storage, so a failed
 * `theme-init.js` load cannot wipe a stored preference.
 */
const themeSelect = document.querySelector<HTMLSelectElement>('#theme-select');
if (themeSelect) {
  themeSelect.value = currentTheme();
  themeSelect.addEventListener('change', () => {
    const chosen = themeSelect.value;
    if (isThemePreset(chosen)) applyTheme(chosen, themeSelect);
  });
}

const schemeButton = document.querySelector<HTMLButtonElement>('#scheme-toggle');
if (schemeButton) {
  showScheme(currentScheme(), schemeButton);
  schemeButton.addEventListener('click', () => {
    const next = SCHEME_NAMES[(SCHEME_NAMES.indexOf(currentScheme()) + 1) % SCHEME_NAMES.length] ?? 'system';
    applyScheme(next, schemeButton);
  });
}

const readerButton = document.querySelector<HTMLButtonElement>('#reader-toggle');
if (readerButton) {
  showReader(root.dataset.reader === 'on', readerButton);
  readerButton.addEventListener('click', () => {
    applyReader(root.dataset.reader !== 'on', readerButton);
  });
}
