/**
 * The gate over the gates: CI parity for `.harness/check.ts`.
 *
 * `pnpm run verify` is a pointer to `bun run .harness/check.ts`, and the workflow
 * calls that alias rather than restating its checks — but a pointer and a
 * workflow can still drift silently. Someone adds a check to the harness and
 * CI keeps passing without it; someone spells a gate out in YAML "just to be
 * explicit" and now there are two lists.
 *
 * The workflow is parsed with `yaml`, never pattern-matched, and every rule is
 * proven by mutating the real workflow and requiring the validator to reject
 * the mutation. A reader that silently sees fewer steps, or a rule that passes
 * on a file it cannot parse, is exactly how this gate would report success
 * while measuring nothing.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { CHECKS, checksForShard, DEFAULT_GROUP, GROUPS } from '../.harness/check.ts';
import { DIST_TESTS } from '../.harness/lib/dist-tests.ts';
import { createTimeoutBudgetScanner } from './support/timeout-budget.ts';
import { parseWorkflow, shardCommand, validateVerifyWorkflow } from './support/workflow-parity.ts';

const ROOT = new URL('../', import.meta.url);
const WORKFLOW_PATH = '.github/workflows/verify.yml';

const WORKFLOW = readFileSync(new URL(WORKFLOW_PATH, ROOT), 'utf8');

const SCRIPTS = (
  JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;

const CHECK_IDS = CHECKS.map((check) => check.id);
const ALIAS = 'pnpm run verify';
const VERIFY_OPTIONS = { alias: ALIAS, scripts: SCRIPTS, checkIds: CHECK_IDS } as const;
const WORKFLOW_DOCUMENT = parseWorkflow(WORKFLOW, WORKFLOW_PATH);
const COMMANDS = WORKFLOW_DOCUMENT.steps.flatMap((step) => step.commands);

const SHARD_COMMAND = shardCommand(ALIAS);

test('the workflow parses, and each shard runs the alias exactly once', () => {
  const proof = validateVerifyWorkflow(WORKFLOW, WORKFLOW_PATH, VERIFY_OPTIONS);
  assert.deepEqual(proof.aliasCommands, [SHARD_COMMAND], `${WORKFLOW_PATH}: the alias is not the only gate step`);
  // Non-vacuity: a workflow the parser read as empty would satisfy every rule.
  assert.ok(proof.commands >= 5, `only ${proof.commands} run commands were parsed, so the workflow was under-read`);
  assert.ok(COMMANDS.includes('pnpm install --frozen-lockfile'), 'the install command was not parsed out of the workflow');
});

test('the matrix the workflow declares runs every check', () => {
  const { shards } = validateVerifyWorkflow(WORKFLOW, WORKFLOW_PATH, VERIFY_OPTIONS);
  const runs = shards.flatMap((index) => checksForShard(CHECK_IDS, { index, count: shards.length }));
  for (const check of CHECKS) {
    const times = runs.filter((id) => id === check.id).length;
    assert.equal(times, check.sharding === undefined ? 1 : shards.length, `${check.id} runs on ${times} shard(s)`);
  }
});

/**
 * Mutations of the real workflow, each proving one rule catches the shape of
 * the mistake. A rule without a mutation here is a rule nobody has seen fail.
 */
const INSTALL = 'run: pnpm install --frozen-lockfile';
const ALIAS_LINE = `      - run: ${SHARD_COMMAND}\n`;
const AGGREGATE_RUN = `run: '[ "$SHARDS" = success ]'`;
/** Add one extra step to the shard job. */
const addStep = (step: string) => (text: string) => text.replace(ALIAS_LINE, () => `${ALIAS_LINE}      - ${step}\n`);
/** Add one extra step carrying `key`, running an otherwise harmless command. */
const withStep = (name: string, key: string) => addStep(`name: ${name}\n        ${key}\n        ${INSTALL}`);
/** Add one extra `run:` step. */
const withRun = (run: string) => addStep(`run: ${run}`);
/** Add `key` to one job. */
const onJob = (job: string, key: string) => (text: string) => text.replace(`  ${job}:\n`, `  ${job}:\n    ${key}\n`);
const replace = (from: string, to: string) => (text: string) => text.replace(from, () => to);

const MUTATIONS: readonly [string, (text: string) => string, RegExp][] = [
  ['a step disabled with if: false', withStep('skipped', 'if: false'), /disabled/],
  ['a step disabled with a case-shifted expression', withStep('skipped', 'if: ${{ False }}'), /disabled/],
  ['a step disabled with a quoted uppercase FALSE', withStep('skipped', 'if: "FALSE"'), /disabled/],
  ['a step disabled with if: 0', withStep('skipped', 'if: 0'), /disabled/],
  ['a step disabled with if: ${{ false }}', withStep('skipped', 'if: ${{ false }}'), /disabled/],
  ['a step that continues on error with 1', withStep('tolerated', 'continue-on-error: 1'), /continue-on-error/],
  [
    'a step that continues on error through a case-shifted expression',
    withStep('tolerated', "continue-on-error: '${{ TRUE }}'"),
    /continue-on-error/,
  ],
  ['a step skipped on one shard', withStep('skipped', 'if: matrix.shard != 3'), /disabled/],
  ['the alias step skipped on one shard', replace(ALIAS_LINE, `${ALIAS_LINE}        if: matrix.shard != 3\n`), /disabled/],
  ['a shard job disabled with if: ${{ false }}', onJob('verify-shard', 'if: ${{ false }}'), /disabled/],
  ['a shard job skipped on one shard', onJob('verify-shard', 'if: matrix.shard != 3'), /disabled/],
  ['a shard job that continues on error', onJob('verify-shard', 'continue-on-error: true'), /continue-on-error/],
  ['an aggregate that continues on error', onJob('verify', 'continue-on-error: true'), /continue-on-error/],
  ['a step that continues on error', withStep('tolerated', 'continue-on-error: true'), /continue-on-error/],
  [
    'a step that continues on error on one shard',
    withStep('tolerated', 'continue-on-error: ${{ matrix.shard == 8 }}'),
    /continue-on-error/,
  ],
  ['a job that replaces the shell', onJob('verify-shard', 'defaults: { run: { shell: "true {0}" } }'), /defaults/],
  ['a workflow that replaces the shell', replace('jobs:\n', 'defaults: { run: { shell: "true {0}" } }\njobs:\n'), /defaults/],
  ['an alias step with its own shell', replace(ALIAS_LINE, `${ALIAS_LINE}        shell: true {0}\n`), /bare run/],
  ['a shard missing from the matrix', replace('[1, 2, 3, 4, 5, 6, 7, 8]', '[1, 2, 4, 5, 6, 7, 8]'), /1\.\.n/],
  ['a shard run twice', replace('[1, 2, 3, 4, 5, 6, 7, 8]', '[1, 2, 2, 4, 5, 6, 7, 8]'), /1\.\.n/],
  ['a shard excluded from the matrix', replace('      matrix:\n', '      matrix:\n        exclude: [{ shard: 3 }]\n'), /only `shard`/],
  ['a second matrix axis', replace('      matrix:\n', '      matrix:\n        os: [a, b]\n'), /only `shard`/],
  ['shards that cancel each other', replace('fail-fast: false', 'fail-fast: true'), /fail-fast/],
  ['shards sharing a concurrency group', replace('-${{ matrix.shard }}\n', '\n'), /cancel each other/],
  ['a shard job gated on another job', onJob('verify-shard', 'needs: [verify]'), /skip every shard/],
  ['a hard-coded shard total', replace('${{ strategy.job-total }}', '9'), /restates a gate/],
  ['an extra unsharded run of the whole gate', withRun(ALIAS), /restates a gate/],
  ['the alias run without `run`', withRun('pnpm verify'), /restates a gate/],
  ['a shard step that runs the whole gate', replace(SHARD_COMMAND, ALIAS), /restates a gate/],
  ['a second alias step', withRun(SHARD_COMMAND), /not exactly once/],
  ['no alias step at all', replace(SHARD_COMMAND, 'pnpm install --frozen-lockfile'), /not exactly once/],
  ['an aggregate that a failed shard would skip', replace('    if: ${{ always() }}\n', ''), /skipped check passes/],
  ['an aggregate that only runs on success', replace('${{ always() }}', '${{ success() }}'), /disabled/],
  ['an aggregate that does not need the shards', replace('    needs: [verify-shard]\n', ''), /must need exactly/],
  ['an aggregate that ignores the shard results', replace(AGGREGATE_RUN, 'run: exit 0'), /every shard succeeded/],
  ['an aggregate that reads another result', replace('needs.verify-shard.result', 'job.status'), /every shard succeeded/],
  ['an aggregate renamed out from under branch protection', onJob('verify', 'name: gate'), /check name/],
  ['a third job', (text) => `${text}  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: exit 0\n`, /exactly the jobs/],
  ['a lint gate spelled out', withRun('pnpm run lint'), /restates a gate/],
  ['a type check spelled out through the toolchain', withRun('pnpm exec astro check'), /restates a gate/],
  ['a test gate spelled out through the toolchain', withRun('pnpm exec vitest run'), /restates a gate/],
  ['the runner invoked directly', withRun('node .harness/check.ts --group ci'), /restates a gate/],
  ['the Bun runner invoked directly', withRun('bun run .harness/check.ts --group ci'), /restates a gate/],
  ['the Bun self-tests spelled out', withRun('bun test ./.harness/tests'), /restates a gate/],
  ['a gate run through the Bun script runner', withRun('bun run lint'), /restates a gate/],
  ['the build and secret scan restated', withRun('node scripts/build-site.ts --scan-secrets'), /restates a gate/],
  ['a gate hidden in a block scalar', withRun('|\n          pnpm run check'), /restates a gate/],
];

test.each(MUTATIONS)('the parity proof rejects %s', (what, mutate, expected) => {
  const mutated = mutate(WORKFLOW);
  assert.notEqual(mutated, WORKFLOW, `${what}: the mutation did not change the workflow, so it proves nothing`);
  assert.throws(
    () => validateVerifyWorkflow(mutated, WORKFLOW_PATH, VERIFY_OPTIONS),
    expected,
    `${what} was accepted; the parity proof has a hole`,
  );
});

test('the workflow deploys nothing and needs no secret', () => {
  // Requirements section 21.1 stage 13: deployment is a separately approved
  // action. A workflow that could deploy would turn a green build into
  // publication authority, which the agent contract forbids.
  //
  // The load-bearing guards are the first two: no secret reference, and a
  // narrowed `permissions` block. A deployment needs credentials, so a workflow
  // that can read none and holds a read-only token cannot publish regardless of
  // what any step is named.
  assert.doesNotMatch(WORKFLOW, /\$\{\{\s*secrets\./, `${WORKFLOW_PATH}: reads a secret`);
  assert.deepEqual(
    WORKFLOW_DOCUMENT.permissions,
    { contents: 'read' },
    `${WORKFLOW_PATH}: does not narrow permissions to \`contents: read\``,
  );

  // The name check is a tripwire on top of those, not the guarantee — a step
  // could always deploy under some name this list does not know. It reads only
  // non-comment lines, so the file stays free to *explain* that it does not
  // deploy; an earlier version scanned comments too and survived only because
  // the word it used happened to be "deploys".
  const instructions = WORKFLOW.split('\n').filter((line) => !line.trimStart().startsWith('#'));
  for (const forbidden of [/wrangler/i, /cloudflare/i, /pages[- ]deploy/i, /\bdeploy\b/i, /npm publish/]) {
    for (const line of instructions) {
      assert.doesNotMatch(line, forbidden, `${WORKFLOW_PATH}: step matches ${forbidden}, and CI must not deploy`);
    }
  }
});

test('the workflow pins Node and pnpm to the files that already pin them', () => {
  // Two pins for one version is how they disagree. `.nvmrc` and
  // `packageManager` are the existing ones — `tests/deployment.test.ts` gates
  // `.nvmrc` against `engines.node` — so the workflow must read them rather
  // than name a version of its own.
  const nodePins = WORKFLOW_DOCUMENT.steps
    .map((step) => step.step['with'] as Record<string, unknown> | undefined)
    .filter((input) => input !== undefined && ('node-version-file' in input || 'node-version' in input));
  assert.equal(nodePins.length, 1, `${WORKFLOW_PATH}: pins Node nowhere, or pins two versions`);
  assert.equal(nodePins[0]?.['node-version-file'], '.nvmrc', `${WORKFLOW_PATH}: does not pin Node from .nvmrc`);
  assert.ok(
    !WORKFLOW_DOCUMENT.steps.some((step) => (step.step['with'] as Record<string, unknown> | undefined)?.['version'] !== undefined),
    `${WORKFLOW_PATH}: pins a literal pnpm version, which can disagree with packageManager in package.json`,
  );
  assert.ok(
    COMMANDS.includes('pnpm install --frozen-lockfile'),
    `${WORKFLOW_PATH}: installs without --frozen-lockfile, so CI could resolve versions the lockfile does not name`,
  );
});

test('CI runs the browser gates rather than letting them skip', () => {
  // `tests/rendered-page.test.ts` skips its four gates when Chromium is
  // absent, which is right for a fresh clone and wrong for CI: the whole point
  // of this ticket is that a gate nothing guarantees runs is not a gate. A
  // green CI run that silently skipped them would be worse than no CI.
  assert.ok(
    COMMANDS.some((command) => /playwright install\b.*\bchromium\b/.test(command)),
    `${WORKFLOW_PATH}: does not install Chromium, so the rendered gates would skip and CI would report green`,
  );
});

test('verify runs every gate, and no test reads the build before it has passed', () => {
  // One pointer, never an `&&` chain: a second spelling of the check list is
  // the drift this file exists to prevent.
  assert.equal(
    SCRIPTS['verify'],
    'bun run .harness/check.ts',
    'package.json `verify` is not the one-line Bun pointer at the harness runner',
  );
  assert.doesNotMatch(SCRIPTS['verify']!, /&&|;/, 'the verify alias chains commands again');

  // Named individually rather than as a count: a count stays satisfied while
  // one check is swapped for another.
  assert.deepEqual(
    CHECK_IDS,
    ['lint', 'check', 'harness-test', 'scan-secrets', 'test', 'eol', 'lockfile-hygiene', 'source-loc', 'gitleaks'],
    'the harness registry lost, renamed, or reordered a gate',
  );

  // Ordering is a real defect class here, not pedantry. Part of the suite reads
  // `dist/` — the CSP gates, the residue-adjacent page scans, the byte budget —
  // and a file that runs before the build measures the *previous* build, so a
  // change that breaks the output would pass on stale files. The suite starts
  // beside the build, so the order is per file: the registry gates `test` on the
  // build, and the setup file holds each dist reader until the gate answers
  // (`tests/dist-overlap.test.ts` drives that wiring).
  const scan = CHECKS.find((check) => check.id === 'scan-secrets');
  assert.deepEqual(
    scan?.command,
    ['node', 'scripts/build-site.ts', '--scan-secrets'],
    'the build and secret scan is not the command the release path runs',
  );
  const suite = CHECKS.find((check) => check.id === 'test');
  assert.deepEqual(
    suite?.gatedBy,
    ['scan-secrets'],
    'the tests are no longer gated on the build, so they would measure the previous build',
  );
  assert.ok(
    suite?.holds !== undefined && suite.holds === scan?.holds,
    'the suite and the build no longer hold one dist/ lock, so another build could empty it between them',
  );

  // The default group is the set CI gets by calling the alias with no
  // arguments; every check must be in it.
  assert.equal(DEFAULT_GROUP, 'ci');
  assert.deepEqual(GROUPS[DEFAULT_GROUP], CHECK_IDS, 'the default group does not cover every check');
});

test('the residue scan is a blocking link of the build, not an advisory step', () => {
  const build = SCRIPTS['build'];
  assert.ok(build, 'package.json declares no `build` script');

  // In `build` rather than only in `verify`: any host invoking the build chain
  // must receive a residue-gated artifact. The external secret scanner differs:
  // it gates repository `verify` and packaged release qualification while an
  // ordinary preview remains usable without an extra host tool.
  //
  // **The chain moved out of `package.json` and into `scripts/build-site.ts`**,
  // a wrapper that holds the `dist/` lock across every step — which no single
  // step can do, since the six are separate processes and writing spans three
  // of them. So the property is read where the chain now lives. It is a stronger
  // form than the string match it replaces: the steps are an ordered array, so
  // "last" is a position rather than a regex anchor, and "blocking" is a
  // non-zero return rather than an `&&`.
  assert.match(build, /scripts\/build-site\.ts/, '`build` no longer runs the chain wrapper');

  const wrapper = readFileSync(new URL('../scripts/build-site.ts', import.meta.url), 'utf8');
  const previewSteps = /const STEPS[^=]*= \[([\s\S]*?)\n\];/.exec(wrapper)?.[1] ?? '';
  assert.ok(previewSteps, 'the build wrapper preview step array is unreadable');
  const steps = [...previewSteps.matchAll(/\['node', 'scripts\/([\w-]+)\.ts'\]|\['pnpm', 'exec', '(astro)'/g)].map(
    (match) => match[1] ?? match[2]!,
  );
  assert.ok(steps.length >= 4, `the wrapper declares only ${steps.length} steps`);
  assert.equal(
    steps.at(-1),
    'scan-residue',
    `the residue scan is not the last step of the build chain (${steps.join(' -> ')}), so a build ` +
      'could ship an unscanned dist/',
  );
  // And a failing step stops the chain, which is what `&&` used to buy.
  assert.match(
    wrapper,
    /if \(result\.status !== 0\) return/,
    'the wrapper does not stop on a failing step, so a later gate could measure a half-written dist/',
  );
  assert.ok(SCRIPTS['scan:residue'], 'package.json declares no `scan:residue` script');
});

/**
 * What makes a test file's verdict depend on `dist/` or the corpus behind it:
 * a dist-reading support helper, the default artifact, or the repository's `dist/`.
 */
const DIST_DEPENDENCIES: readonly RegExp[] = [
  /from '\.\/support\/(built-routes|dist-browser|search)\.ts'/,
  /from '\.\.\/src\/lib\/(content|artifact-source)\.ts'/,
  /'\.\.\/dist\/|new URL\('dist\/', ROOT\)|join\(ROOT, 'dist'[,)]/,
];

// The list also decides which files wait for the build, so a missing name is a
// file that may read a half-written or previous `dist/`.
test('the dist list names every test file that reads dist/ or its corpus', () => {
  const tests = new URL('tests/', ROOT);
  const readers = readdirSync(tests)
    .filter((name) => name.endsWith('.test.ts') && name !== 'verify.test.ts')
    .filter((name) => {
      const source = readFileSync(new URL(name, tests), 'utf8');
      return DIST_DEPENDENCIES.some((dependency) => dependency.test(source));
    })
    .map((name) => `tests/${name}`);
  assert.ok(readers.length >= 10, `only ${readers.length} dist readers were detected, so the patterns are stale`);
  assert.deepEqual(
    readers.filter((file) => !DIST_TESTS.includes(file)),
    [],
    'these files read dist/ or its corpus but would not wait for the build, and `build:fixture` would skip them (.harness/lib/dist-tests.ts)',
  );
  for (const file of DIST_TESTS) assert.ok(existsSync(new URL(file, ROOT)), `${file} is listed but does not exist`);
});

/**
 * A gate's own clock cannot beat the clock it delegates to.
 *
 * Three gates in this repository have shipped with an inner budget larger than
 * the outer one that contains it, and each was found the same way: as a red run
 * whose message named the wrong thing. `tests/math-and-diagrams.test.ts`'s
 * across-processes gate once gave each of two children 120 s under a 90 s outer,
 * so a hung child reported as "the test was slow". `tests/preview-server.test.ts`'s
 * announce gate waited 25 s under a 40 s outer, which left no room for the
 * command it spawns to be slow *and* fail with its own message.
 *
 * The shape is mechanical, so the TypeScript compiler parses each file as AST
 * rather than matching text. For every `test(...)` in every test file — the
 * vitest suite under `tests/` and the Bun-run harness self-tests under
 * `.harness/tests/` — the outer budget is the trailing argument, the
 * `{ timeout }` option, or the global `testTimeout` when neither is declared;
 * the inner budgets are the `timeout:` options and `setTimeout(…, N)` bounds in
 * its body. A test whose largest inner budget meets or exceeds its outer one
 * is the defect.
 *
 * **Not a sum, a maximum**, and that is a deliberate weakening: two sequential
 * children of 60 s each under a 100 s outer is a real hazard this will not
 * catch. Summing would demand knowing which inner waits are sequential and which
 * are alternatives on one path, which needs the control flow rather than the
 * text. The property asserted is the one that can be read honestly: no single
 * delegated wait may outlive the gate waiting on it.
 *
 * ### Support helpers and remaining blind spots
 *
 * Helper functions imported from `tests/support/*.ts` (such as
 * `tests/support/search.ts`'s `openSearch`/`waitStatusEquals`/`waitStatusNot`
 * and `tests/support/graph-runtime.ts`'s `waitForStatus`/`waitForAnswer`/
 * `waitForCenter`/`waitForReplyCount`) are parsed from their TypeScript
 * signatures and scanned for `timeout:` options, `timeout = N` parameter
 * defaults, and `setTimeout(…, N)` bounds. Each call inside a test body is
 * measured at the helper's `timeout` parameter position: a numeric-literal or
 * file-level-constant override replaces the helper's default, so an oversized
 * `waitForStatus(page, loc, 200_000)` cannot hide behind the helper's default
 * budget. Calls without an override contribute the helper's maximum inner
 * budget.
 *
 * Remaining blind spots: file-local module helpers (e.g.
 * `preview-server.test.ts`'s `fetchPath` or `.harness/tests/check.test.ts`'s
 * `harness()`), namespace and default imports of support helpers,
 * property-access callees such as `g.waitForStatus(...)`, helper timeout
 * parameters not named `timeout` (such as `timeoutMs`), destructured
 * `{ timeout = N }` parameter defaults, `page.waitForTimeout(N)`, timeout
 * expressions other than numeric literals and file-level constants (including
 * shorthand `{ timeout }` options in test bodies), helper-to-helper calls
 * inside `tests/support/*.ts`, and hook `timeout:` options remain outside this
 * window.
 */
test('no gate budgets an inner wait longer than its own', () => {
  // Recursive, because `vitest.config.ts` includes `tests/**/*.test.ts` and a
  // flat `readdirSync` missed `tests/support/css-cascade.test.ts` — one file of
  // 33, read by the suite and not by this gate.
  const files: string[] = [];
  const collect = (directory: string, relative: string): void => {
    for (const entry of readdirSync(new URL(`${directory}/${relative}`, ROOT), { withFileTypes: true })) {
      if (entry.isDirectory()) collect(directory, `${relative}${entry.name}/`);
      else if (entry.name.endsWith('.test.ts')) files.push(`${directory}/${relative}${entry.name}`);
    }
  };
  // `.harness/tests/` runs under Bun rather than vitest, but the budget rule is
  // the same: a test that spawns the runner must outlive the child it delegates to.
  for (const directory of ['tests', '.harness/tests']) collect(directory, '');
  assert.ok(files.length > 30, `only ${files.length} test files were found, so this gate read almost nothing`);
  assert.ok(
    files.some((file) => file.startsWith('.harness/tests/')),
    'the harness self-tests were not read, so their budgets went unmeasured',
  );

  const scanner = createTimeoutBudgetScanner();
  for (const file of files) scanner.addFile(file, readFileSync(new URL(file, ROOT), 'utf8'));
  const scan = scanner.finish();

  // Non-vacuity, and it has to be **per extractor**. The first version asserted
  // one count over both, and measured, deleting the whole `setTimeout` half left
  // 17 of 19 — green. A planted regression that only that half could see was
  // then missed with the control still passing, which is exactly
  // `docs/gate-reading.md` case 4: a control that cannot distinguish an intact
  // instrument from a half-blinded one is measuring neither.
  //
  // Measured on the tree that wrote this: 133 files, 1490 tests parsed, 86
  // `timeout:` options, 3 `setTimeout` bounds, 49 support-helper calls, and 14
  // call-site timeout overrides read. The thresholds sit below those so a gate
  // added tomorrow does not redden them, and far enough above zero that a
  // broken extractor cannot satisfy one.
  assert.ok(scan.parsed > 500, `only ${scan.parsed} tests were parsed at all, so the window never closed properly`);
  assert.ok(scan.examined.option >= 20, `only ${scan.examined.option} \`timeout:\` options were read`);
  // The tree holds few \`setTimeout\` bounds after the suite was consolidated, so
  // this floor only proves the extractor ran; the planted probes below prove it
  // can flag an oversized bound.
  assert.ok(scan.examined.setTimeout >= 1, `only ${scan.examined.setTimeout} \`setTimeout\` bounds were read`);
  assert.ok(scan.examined.supportHelper >= 20, `only ${scan.examined.supportHelper} support-helper timeout calls were read`);
  assert.ok(
    scan.examined.callSiteOverride >= 7,
    `only ${scan.examined.callSiteOverride} support-helper call-site timeout overrides were read`,
  );
  assert.deepEqual(scan.offenders, [], `a gate cannot fail with its own message:\n${scan.offenders.join('\n')}`);
});

/**
 * Scan one synthetic test file calling `waitForStatus(page, expected, timeout = 20_000)`
 * from `tests/support/graph-runtime.ts`, whose override sits at index 2.
 */
function probeOverride(name: string, override: number) {
  const scanner = createTimeoutBudgetScanner();
  scanner.addFile(
    'tests/__timeout_probe__.test.ts',
    [
      "import { waitForStatus } from './support/graph-runtime.ts';",
      "const variant = 'slow';",
      '',
      `test(${name}, async ({ page }) => {`,
      `  await waitForStatus(page, 'loading', ${override});`,
      '}, 120_000);',
    ].join('\n'),
  );
  return scanner.finish();
}

/** Scan one synthetic test whose body holds a single `setTimeout(…, bound)` under a 120 s budget. */
function probeSetTimeout(bound: number) {
  const scanner = createTimeoutBudgetScanner();
  scanner.addFile(
    'tests/__timeout_probe__.test.ts',
    [
      "test('timer wait', async () => {",
      `  await new Promise((resolve) => setTimeout(resolve, ${bound}));`,
      '}, 120_000);',
    ].join('\n'),
  );
  return scanner.finish();
}

test.each([
  [119_999, false],
  [120_000, true],
  [200_000, true],
])('a setTimeout bound of %i ms inside a 120 s test is rejected: %s', (bound, rejected) => {
  const scan = probeSetTimeout(bound);
  assert.equal(scan.examined.setTimeout, 1, 'the planted setTimeout bound was not read');
  if (!rejected) return assert.deepEqual(scan.offenders, []);
  assert.equal(scan.offenders.length, 1);
  assert.match(scan.offenders[0]!, new RegExp(`waits ${bound} ms inside a 120000 ms budget`));
});

test.each([
  ['a string-named test, one millisecond under its budget', "'override wait'", 119_999, false],
  ['a string-named test, exactly at its budget', "'override wait'", 120_000, true],
  ['a string-named test, over its budget', "'override wait'", 200_000, true],
  ['a template-literal-named test, over its budget', '`oversized wait for ${variant}`', 200_000, true],
])('a support-helper call-site override is judged in %s', (_, name, override, rejected) => {
  const scan = probeOverride(name, override);
  assert.equal(scan.parsed, 1, 'the probe test was not parsed');
  if (!rejected) return assert.deepEqual(scan.offenders, []);
  assert.equal(scan.offenders.length, 1);
  assert.match(scan.offenders[0]!, /^tests\/__timeout_probe__\.test\.ts:5\b/);
  assert.ok(scan.offenders[0]!.includes(name.slice(1, -1)), `the offender does not name the test: ${scan.offenders[0]}`);
  assert.match(scan.offenders[0]!, /waitForStatus/);
  assert.match(scan.offenders[0]!, new RegExp(`waits ${override} ms inside a 120000 ms budget`));
});

test('every workflow job is bounded, deduplicated, and calls third-party actions by commit SHA', () => {
  // A tag on a third-party action can be moved to different code after review;
  // a 40-character SHA cannot. Local actions (`./…`) are this repository's own
  // code at the checked-out commit and need no pin. Every job also carries a
  // timeout, so a hang fails in bounded time instead of the six-hour default,
  // and a concurrency group, so superseded pull-request runs are cancelled.
  const directory = new URL('.github/workflows/', ROOT);
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length >= 3, `only ${files.length} workflow files found, so this gate is reading the wrong place`);
  let usesSeen = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, directory), 'utf8');
    const workflow = parseYaml(text) as {
      jobs?: Record<string, { 'timeout-minutes'?: unknown; concurrency?: unknown; steps?: { uses?: string }[] }>;
    };
    const jobs = Object.entries(workflow.jobs ?? {});
    assert.ok(jobs.length > 0, `${file}: declares no jobs`);
    for (const [name, job] of jobs) {
      assert.equal(typeof job['timeout-minutes'], 'number', `${file}: job ${name} has no timeout-minutes`);
      assert.ok(job.concurrency, `${file}: job ${name} has no concurrency group`);
      // Spelled per job rather than through `github.job`, which job-level
      // `concurrency` cannot read: measured on PR #12, both action-parity jobs
      // resolved one group and `shallow-clone-refusal` was cancelled at 0 steps
      // by its sibling. The job's own name in the group is what keeps them apart.
      const group = (job.concurrency as { group?: string }).group ?? '';
      assert.ok(!group.includes('github.job'), `${file}: job ${name} keys its concurrency group on github.job`);
      assert.ok(group.includes(name), `${file}: job ${name}'s concurrency group does not name the job`);
      for (const step of job.steps ?? []) {
        if (step.uses === undefined || step.uses.startsWith('./')) continue;
        usesSeen += 1;
        assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file}: ${step.uses} is not pinned to a commit SHA`);
      }
    }
    // The resolved release travels as a trailing comment, which is what
    // Dependabot rewrites alongside the SHA and what a reviewer reads.
    for (const line of text.split('\n')) {
      if (/^\s*-?\s*uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}/.test(line)) {
        assert.match(line, /# v\d+\.\d+\.\d+\s*$/, `${file}: a pinned action carries no # vX.Y.Z comment: ${line.trim()}`);
      }
    }
  }
  assert.ok(usesSeen > 0, 'no third-party action was read, so the pin rule held vacuously');
});
