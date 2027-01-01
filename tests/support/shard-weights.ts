/**
 * Relative cost of the test files that dominate the suite, used only to balance
 * `--shard` (`shard-sequencer.ts`). Seconds of one file's run, rounded, from
 * one full run on one development host; only the ratios matter.
 *
 * A file absent from this table costs {@link DEFAULT_WEIGHT}, so a new test is
 * sharded and run without an edit here. A wrong number unbalances the shards
 * and cannot drop a file. Refresh from `vitest run --reporter=json` when the CI
 * shards' wall times drift apart.
 */

export const DEFAULT_WEIGHT = 1;

export const SHARD_WEIGHTS: Readonly<Record<string, number>> = {
  'tests/publish-set-cli.test.ts': 32,
  'tests/check-deployed-site-browser.test.ts': 31,
  'tests/svg-security.test.ts': 30,
  'tests/media-r2-build.test.ts': 27,
  'tests/adoption.test.ts': 26,
  'tests/stranger-surface.test.ts': 26,
  'tests/deletion-roundtrip.test.ts': 21,
  'tests/svg-raster.test.ts': 14,
  'tests/dist-lock.test.ts': 13,
  'tests/publish-set-review.test.ts': 13,
  'tests/adoption-scale.test.ts': 12,
  'tests/agent-output.test.ts': 12,
  'tests/dist-overlap.test.ts': 11,
  'tests/preview-server.test.ts': 11,
  'tests/secret-scan.test.ts': 11,
  'tests/tag-browser-window.test.ts': 10,
  'tests/benchmark-snapshot.test.ts': 9,
  'tests/config-integration.test.ts': 9,
  'tests/reading-components-browser.test.ts': 9,
  'tests/seed-gitignore.test.ts': 9,
  'tests/backlink-surfaces.test.ts': 8,
  'tests/media-dual-model.test.ts': 8,
  'tests/rendered-page-interactive.test.ts': 8,
  'tests/tag-browser.test.ts': 8,
  'tests/cards-graph-map-browser.test.ts': 6,
  'tests/csp-meta.test.ts': 6,
  'tests/secret-scan-database.test.ts': 6,
  'tests/diagram-engine.test.ts': 5,
  'tests/disclosure.test.ts': 5,
  'tests/media-browser.test.ts': 5,
  'tests/media-pipeline.test.ts': 5,
  'tests/producer-metadata.test.ts': 5,
  'tests/report-gates.test.ts': 5,
  'tests/graph-runtime.test.ts': 4,
  'tests/preview-content.test.ts': 4,
  'tests/preview-failure.test.ts': 4,
  'tests/preview-integrity.test.ts': 4,
  'tests/preview-intent.test.ts': 4,
  'tests/release-failure-preservation.test.ts': 4,
  'tests/benchmark-identity.test.ts': 3,
  'tests/generate-corpus.test.ts': 3,
  'tests/git-dates.test.ts': 3,
  'tests/media-codec.test.ts': 3,
  'tests/output-inventory.test.ts': 3,
  'tests/preview-lifecycle.test.ts': 3,
  'tests/rendered-page.test.ts': 3,
  'tests/search.test.ts': 3,
  'tests/themes-browser.test.ts': 3,
  'tests/verify.test.ts': 3,
};
