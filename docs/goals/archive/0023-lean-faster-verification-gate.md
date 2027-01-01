# 0023 — Lean, faster verification gate

Status: completed 2027-01-01. Recorded: 2027-01-01, after the work merged; this
file states the outcome and its evidence rather than a plan written beforehand.
Source: the cost of the single merge gate, and 34 tests failing on Windows.

## Purpose

The gate took about 450 s on a 16-core Windows host and passed 8 of 9 checks,
and CI ran it as one job whose verify step took 260 s. An edit that could change
no verdict cost as much as one that could change all of them. Contributors need a
gate that is cheap enough to run while iterating and that proves as much as
before.

## Outcome

One gate, `pnpm run verify`, with the same coverage and shorter feedback. The
governing semantics are in
[Verification and evolution](../../core-design/verification-and-evolution.md#the-merge-gate);
the mechanics are in [`.harness/README.md`](../../../.harness/README.md).

- Redundant test files and assertions are gone; PR #104 reports that each removed
  assertion names the gate that still holds it. Shared helpers live in
  `tests/support/`.
- Most CLI runs in tests go to warm hosts (`tests/support/warm-cli*.ts`).
- Off CI, a passing verdict is cached by the content of its declared inputs and
  only affected test files rerun (`.harness/lib/cache.ts`,
  `.harness/lib/test-selection.ts`). CI and `--full` read no cached verdict.
- CI runs the gate as a matrix of `--shard=i/n` jobs plus an aggregate `verify`
  job.
- The suite starts beside the build; only the files in
  `.harness/lib/dist-tests.ts` wait for `dist/` (`.harness/lib/dist-signal.ts`).

## Pass condition

1. `pnpm run verify --full` passes every check, on Windows included.
2. No coverage is lost: every deleted assertion names a surviving gate, and
   ablating the guarded product behaviour turns that gate red.
3. An unchanged tree is answered locally in seconds, and a documentation-only
   edit reruns only the gates that read prose.
4. CI runs every check and every test file across its shards, and the one
   aggregate `verify` check fails unless every shard passed.

## Failure control

| Risk | Gate that must go red |
| --- | --- |
| A shard is missing or repeated, a gate is restated, a job or step is disabled, or the aggregate passes without every shard | `tests/verify.test.ts` |
| A stale verdict answers for changed inputs, or selection skips an affected test file | `.harness/tests/cache.test.ts`, `.harness/tests/selection.test.ts` |
| A test reads a stale or half-built `dist/`, or a dist-reading file is not listed | `.harness/tests/dist-overlap.test.ts`, `tests/verify.test.ts` |
| A warm host answers differently from a cold spawn | `tests/warm-cli.test.ts` |
| A consolidated test no longer guards its product behaviour | The ablation for that assertion: mutate, confirm red, revert |

## Completion record

Delivered by PR [#104](https://github.com/wxxb789/anc/pull/104), squash commit
`c92e32e` on `main`, released as `v0.0.9` (`9001e46`). Product code under
`src/`, `bin/` and `public/` is unchanged. Thirteen files under `tests/` were
deleted (twelve test files and one support helper). More than 40 ablations, each
mutating product code, confirming the surviving test red and reverting, are
reported in the PR. The per-assertion mapping and the ablation list are not
committed to the repository. `main` had no branch protection or ruleset when this
was recorded, so nothing yet enforces the `verify` check at merge time.

### Gate results

The `--full` and Vitest counts are as reported in the PR.

- `pnpm run verify --full`: **9 passed, 0 failed, 0 skipped**.
- Vitest: **128 files / 1,732 passed / 37 skipped**.
- PR checks: **11 of 11 green** (eight shards, the aggregate `verify`, and the two
  `action-parity` jobs).
- `verify.yml` on `main` at `c92e32e`: run `53115326349`, success.
- `fixture.yml` on `main` after the merge (at `9001e46`): run `53123835091`,
  success.

### Measurements (16-core Windows host unless stated)

| Scenario | Before | After |
| --- | --- | --- |
| `pnpm run verify`, inputs unchanged | ~450 s | 4 s |
| Documentation-only edit | ~450 s | a few seconds |
| Benchmark or packaging script edit | ~450 s | about 15 of 128 test files rerun |
| `pnpm run verify --full` | ~450 s (8 of 9, 34 Windows failures) | 125–193 s |
| CI (Linux) | 260 s verify step, one job | about 1–1.5 min per shard job |

### Limits

- Test selection is a static scan: a path assembled at run time from parts that
  name nothing is invisible to it. CI and `--full` run every file.
- The build overlaps tests that build with the same package, and both share
  `node_modules/.astro/vite-sync`. No Windows race was reproduced there, but none
  is ruled out. Follow-up: the race was later reproduced between concurrent
  builds, and every build and the type check now use their own Astro cache
  (`tests/astro-cache-isolation.test.ts`).
- Shard weights come from a Windows host and may need refreshing from CI timings.
  Follow-up: the table is now generated from Linux CI logs
  (`.harness/shard-weights.ts`).
