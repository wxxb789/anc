/**
 * The test files whose verdict depends on the site in `dist/` or on the corpus it
 * was built from. The runner starts the suite beside the build and holds only
 * these until it has passed (`dist-signal.ts`), and `build:fixture` runs only
 * these; every other file builds its own corpus and cannot change between
 * corpora.
 *
 * `tests/verify.test.ts` fails when a file that reads either one is missing here.
 */
export const DIST_TESTS: readonly string[] = [
  'tests/agent-output.test.ts',
  'tests/built-output.test.ts',
  'tests/built-routes-graph.test.ts',
  'tests/built-routes-i18n.test.ts',
  'tests/built-routes-surfaces.test.ts',
  'tests/built-routes.test.ts',
  'tests/deployment.test.ts',
  'tests/legacy-payload.test.ts',
  'tests/markdown.test.ts',
  'tests/math-and-diagrams.test.ts',
  'tests/metadata.test.ts',
  'tests/output-inventory.test.ts',
  'tests/rendered-page-interactive.test.ts',
  'tests/rendered-page.test.ts',
  'tests/search-resilience.test.ts',
  'tests/search.test.ts',
  'tests/secret-scan.test.ts',
  'tests/themes-browser.test.ts',
];
