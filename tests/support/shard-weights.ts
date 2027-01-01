/**
 * Relative cost of the test files that dominate the suite, used only to balance
 * `--shard` (`shard-sequencer.ts`). Seconds of one file's run, rounded, averaged
 * over two full runs on one development host; only the ratios matter.
 *
 * A file absent from this table costs {@link DEFAULT_WEIGHT}, so a new test is
 * sharded and run without an edit here. A wrong number unbalances the shards
 * and cannot drop a file. Refresh from `vitest run --reporter=json` when the CI
 * shards' wall times drift apart.
 */

export const DEFAULT_WEIGHT = 1;

export const SHARD_WEIGHTS: Readonly<Record<string, number>> = {
  'tests/publish-set-cli.test.ts': 63,
  'tests/svg-security.test.ts': 59,
  'tests/adoption.test.ts': 55,
  'tests/media-r2-build.test.ts': 54,
  'tests/stranger-surface.test.ts': 38,
  'tests/deletion-roundtrip.test.ts': 33,
  'tests/secret-scan.test.ts': 32,
  'tests/agent-output.test.ts': 28,
  'tests/svg-raster.test.ts': 27,
  'tests/secret-scan-database.test.ts': 26,
  'tests/producer-metadata.test.ts': 25,
  'tests/config-integration.test.ts': 22,
  'tests/dist-lock.test.ts': 22,
  'tests/report-gates.test.ts': 22,
  'tests/preview-server.test.ts': 21,
  'tests/check-deployed-site-browser.test.ts': 21,
  'tests/publish-set-review.test.ts': 19,
  'tests/generate-corpus.test.ts': 19,
  'tests/media-dual-model.test.ts': 18,
  'tests/benchmark-snapshot.test.ts': 16,
  'tests/tag-browser.test.ts': 16,
  'tests/cards-graph-map-browser.test.ts': 12,
  'tests/seed-gitignore.test.ts': 11,
  'tests/database-residue.test.ts': 11,
  'tests/reading-components-browser.test.ts': 10,
  'tests/snapshot-workspace.test.ts': 10,
  'tests/rendered-page-interactive.test.ts': 10,
  'tests/tag-browser-window.test.ts': 10,
  'tests/adoption-scale.test.ts': 9,
  'tests/disclosure.test.ts': 8,
  'tests/backlink-surfaces.test.ts': 8,
  'tests/output-inventory.test.ts': 7,
  'tests/packaging.test.ts': 7,
  'tests/snapshot-hydration.test.ts': 7,
  'tests/verify.test.ts': 7,
  'tests/dist-overlap.test.ts': 12,
  'tests/media-pipeline.test.ts': 6,
  'tests/graph-runtime.test.ts': 6,
  'tests/media-r2.test.ts': 6,
  'tests/preview-intent.test.ts': 6,
  'tests/media-browser.test.ts': 5,
  'tests/media-codec.test.ts': 5,
  'tests/diagram-engine.test.ts': 5,
  'tests/preview-snapshot.test.ts': 5,
};
