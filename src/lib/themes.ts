/**
 * The curated built-in theme presets and color-scheme polarities.
 *
 * Separated from `translations.ts` so client scripts (`preferences.ts`),
 * build-time configuration (`scripts/load-config.ts`), Astro layouts, and tests
 * share one canonical closed roster without pulling locale tables into any
 * client bundle.
 */

/** The seven built-in visual theme presets, in owner-defined order. */
export const THEME_PRESETS = [
  'garden',
  'songban',
  'cyanotype',
  'zettel',
  'marginalia',
  'instrument',
  'interchange',
] as const;

export type ThemePreset = (typeof THEME_PRESETS)[number];

/** The default visual preset when `publish.config.yaml` omits `theme:`. */
export const DEFAULT_THEME_PRESET: ThemePreset = 'garden';

/** The three color-scheme polarity choices, in cycle order. */
export const SCHEME_NAMES = ['system', 'light', 'dark'] as const;
export type SchemeName = (typeof SCHEME_NAMES)[number];

/**
 * Environment variable carrying the publisher's configured default `theme:`
 * from `scripts/load-config.ts` into the Astro build.
 */
export const SITE_THEME_VARIABLE = 'PUBLISH_SITE_THEME';

/** Narrow an unknown value to a built-in {@link ThemePreset}. */
export function isThemePreset(value: unknown): value is ThemePreset {
  return typeof value === 'string' && (THEME_PRESETS as readonly string[]).includes(value);
}

/**
 * The publisher's configured default theme preset for this build, falling back
 * to {@link DEFAULT_THEME_PRESET} when unset.
 *
 * Read lazily via a function rather than frozen at import time, because
 * `scripts/load-config.ts` imports `THEME_PRESETS` from this module before
 * `configForBuild()` sets `PUBLISH_SITE_THEME`.
 */
export function siteTheme(): ThemePreset {
  const configured = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.[SITE_THEME_VARIABLE];
  return isThemePreset(configured) ? configured : DEFAULT_THEME_PRESET;
}
