/** Self-tests for test-file selection: which files must run again after an edit. */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'bun:test';

import { openCache, takeSnapshot } from '../lib/cache.ts';
import { runSelectiveTests, testInputs, type InputTier } from '../lib/test-selection.ts';
import { copyOf, initialize, LOCAL, repository, removeScratch, scratchDirectory, write } from './repositories.ts';

afterAll(removeScratch);

/**
 * Bun's default of 5s is too tight for a test that queues behind its neighbours'
 * processes. Spelled `test.concurrent(..., SLOW)` with a file-level constant, not
 * a wrapper, so `tests/support/timeout-budget.ts` still reads each budget.
 */
const SLOW = 120_000;

/** A miniature of this repository, one test file per way of depending on it. */
const PROJECT: Readonly<Record<string, string>> = {
  'package.json': '{}\n',
  'vitest.config.ts': "export default { setupFiles: [] };\n",
  'src/pure.ts': 'export const pure = 1;\n',
  'src/other.ts': 'export const other = 1;\n',
  'docs/named.md': 'named\n',
  'docs/unread.md': 'unread\n',
  'tests/support/helper.ts': "import { spawnSync } from 'node:child_process';\nexport const run = () => spawnSync('x');\n",
  'tests/fixtures/corpus.json': '{}\n',
  'tests/pure.test.ts': "import { pure } from '../src/pure.ts';\nexport default pure;\n",
  'tests/named.test.ts': "export const path = new URL('../docs/named.md', import.meta.url);\n",
  'tests/spawn.test.ts': "import { run } from './support/helper.ts';\nrun();\n",
  'tests/computed.test.ts': 'export const load = (name: string) => import(name);\n',
  'tests/dist.test.ts': 'export {};\n',
  'tests/listing.test.ts': "export const args = ['ls-files'];\n",
  // The build reaches `scripts/` only by import, from an entry whose shebang the scan must read past.
  'bin/anc.mjs': "#!/usr/bin/env node\nimport '../scripts/built.ts';\n",
  // Names `scripts` as a directory to copy, as `scripts/build-workspace.ts` does; that loads nothing.
  'scripts/built.ts': "export const surface = ['scripts', 'src'];\n",
  // Astro loads pages by convention, so a script a page imports is as built as one the CLI imports.
  'src/pages/index.ts': "import '../../scripts/page-data.ts';\n",
  'scripts/page-data.ts': 'export const data = 1;\n',
  'scripts/tool.ts': 'export const tool = 1;\n',
  'scripts/run.ts': "import './dep.ts';\n",
  'scripts/dep.ts': 'export const dep = 1;\n',
  'scripts/dynamic.ts': 'export const load = (name: string) => import(name);\n',
  'tests/script.test.ts': "import { spawnSync } from 'node:child_process';\nspawnSync('node', ['scripts/run.ts']);\n",
  'tests/dynamic.test.ts': "import { spawnSync } from 'node:child_process';\nspawnSync('node', ['scripts/dynamic.ts']);\n",
};

const DIST = ['tests/dist.test.ts'];

const TIERS: Readonly<Record<string, InputTier>> = {
  'tests/pure.test.ts': 'closure',
  'tests/named.test.ts': 'closure',
  'tests/spawn.test.ts': 'product',
  'tests/computed.test.ts': 'product',
  'tests/dist.test.ts': 'product',
  'tests/listing.test.ts': 'repository',
  'tests/script.test.ts': 'product',
  'tests/dynamic.test.ts': 'product',
};

test.concurrent('each test file is keyed on what it can reach', async () => {
  const root = await repository(PROJECT);
  const inputs = testInputs(root, await takeSnapshot(root, LOCAL), DIST);
  assert.deepEqual(Object.fromEntries([...inputs].map(([file, entry]) => [file, entry?.tier])), TIERS);
  const pure = inputs.get('tests/pure.test.ts')!.paths;
  assert.ok(pure.includes('src/pure.ts') && pure.includes('package.json'));
  assert.ok(!pure.includes('src/other.ts'));
}, SLOW);

test.concurrent('a test file whose imports cannot be resolved is never cached', async () => {
  const root = await repository({ 'tests/broken.test.ts': "import './missing.ts';\n" });
  const inputs = testInputs(root, await takeSnapshot(root, LOCAL), []);
  assert.deepEqual([...inputs], [['tests/broken.test.ts', undefined]]);
}, SLOW);

/**
 * Stands in for Vitest: runs the files named on its command line (all of them
 * when none is), logs them, fails those containing `FAIL`, leaves `OMIT` ones
 * out of the report.
 */
const RUNNER = `
const fs = require('node:fs');
const path = require('node:path');
const [log, ...args] = process.argv.slice(2);
const report = args.find((arg) => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
let files = args.filter((arg) => !arg.startsWith('--'));
if (files.length === 0) files = [...new Bun.Glob('tests/**/*.test.ts').scanSync('.')].map((f) => f.replaceAll('\\\\', '/'));
fs.appendFileSync(log, JSON.stringify(files.sort()) + '\\n');
const results = files
  .filter((file) => !fs.readFileSync(file, 'utf8').includes('OMIT'))
  .map((file) => ({ name: path.resolve(file), status: fs.readFileSync(file, 'utf8').includes('FAIL') ? 'failed' : 'passed' }));
fs.writeFileSync(report, JSON.stringify({ testResults: results }));
process.exit(results.some((result) => result.status === 'failed') ? 1 : 0);
`;

let runner = '';
beforeAll(() => {
  const directory = scratchDirectory();
  runner = join(directory, 'runner.js');
  writeFileSync(runner, RUNNER);
});

function selectionIn(root: string) {
  // Ignored, and named relatively on the command line: the command is part of every key.
  const log = join(root, 'runs.log');
  writeFileSync(log, '');
  const run = async (read = true) => {
    const cache = await openCache(root, LOCAL, { read });
    assert.ok(cache);
    const before = readFileSync(log, 'utf8').split('\n').length;
    const outcome = await runSelectiveTests({
      root,
      env: LOCAL,
      cache,
      command: [process.execPath, runner, 'runs.log'],
      timeoutMs: 60_000,
      distTests: DIST,
      tools: ['deps'],
    });
    const after = readFileSync(log, 'utf8').split('\n');
    const ran = after.length > before ? (JSON.parse(after.at(-2)!) as string[]) : [];
    return { ...outcome, ran };
  };
  return { root, run };
}

async function selection(files: Readonly<Record<string, string>>) {
  return selectionIn(await repository(files));
}

/** A repository whose every test file already has a recorded pass. */
async function primed() {
  return selectionIn(
    await copyOf('primed', async (root) => {
      await initialize(root, PROJECT);
      assert.deepEqual((await selectionIn(root).run()).ran, ALL);
    }),
  );
}

const ALL = Object.keys(TIERS).sort();
const PRODUCT = [
  'tests/computed.test.ts',
  'tests/dist.test.ts',
  'tests/dynamic.test.ts',
  'tests/listing.test.ts',
  'tests/script.test.ts',
  'tests/spawn.test.ts',
];
/**
 * What an edit under `scripts/` reaches when no build imports it: the tests that
 * enumerate the repository, and those whose scan reaches a computed import
 * (`tests/computed.test.ts` itself, `tests/dynamic.test.ts` through the script it runs).
 */
const ANY_SCRIPT = ['tests/computed.test.ts', 'tests/dynamic.test.ts', 'tests/listing.test.ts'];

/** Each row edits the tree after a full recorded pass and names the files that must run again. */
const SELECTIONS: readonly (readonly [string, Record<string, string>, readonly string[]])[] = [
  ['nothing', {}, []],
  ['an imported module', { 'src/pure.ts': 'export const pure = 2;\n' }, ['tests/pure.test.ts', ...PRODUCT]],
  ['a module no test imports', { 'src/other.ts': 'export const other = 2;\n' }, PRODUCT],
  ['a file a test names', { 'docs/named.md': 'renamed\n' }, ['tests/listing.test.ts', 'tests/named.test.ts']],
  ['a file no test names', { 'docs/unread.md': 'edited\n' }, ['tests/listing.test.ts']],
  ['a script the build imports', { 'scripts/built.ts': "export const surface = ['scripts'];\n" }, PRODUCT],
  ['a script a page imports', { 'scripts/page-data.ts': 'export const data = 2;\n' }, PRODUCT],
  ['a script only one test runs', { 'scripts/dep.ts': 'export const dep = 2;\n' }, [...ANY_SCRIPT, 'tests/script.test.ts']],
  ['a script nothing runs', { 'scripts/tool.ts': 'export const tool = 2;\n' }, ANY_SCRIPT],
  ['a fixture', { 'tests/fixtures/corpus.json': '{"a":1}\n' }, PRODUCT],
  ['a support helper', { 'tests/support/helper.ts': `${PROJECT['tests/support/helper.ts']}// x\n` }, ['tests/listing.test.ts', 'tests/spawn.test.ts']],
  ['the Vitest config', { 'vitest.config.ts': 'export default {};\n' }, ALL],
  ['the manifest', { 'package.json': '{ "a": 1 }\n' }, ALL],
];

for (const [what, edit, expected] of SELECTIONS) {
  test.concurrent(`changing ${what} reruns exactly the files that depend on it`, async () => {
    const { root, run } = await primed();
    write(root, edit);
    const next = await run();
    assert.deepEqual(next.ran, [...expected].sort());
    assert.equal(next.status, 'PASS');
    assert.equal(next.cached !== undefined, expected.length === 0);
  }, SLOW);
}

/**
 * Unstaged deletions: a deleted test file leaves the suite rather than being
 * named to the runner, and a test whose import was deleted cannot be keyed.
 */
const DELETIONS: readonly (readonly [string, string, readonly string[]])[] = [
  ['a test file', 'tests/named.test.ts', ['tests/listing.test.ts']],
  ['an imported module', 'src/pure.ts', ['tests/pure.test.ts', ...PRODUCT]],
];

for (const [what, path, expected] of DELETIONS) {
  test.concurrent(`deleting ${what} reruns exactly the files that depend on it`, async () => {
    const { root, run } = await primed();
    rmSync(join(root, path));
    const next = await run();
    assert.deepEqual(next.ran, [...expected].sort());
    assert.equal(next.status, 'PASS', next.detail);
  }, SLOW);
}

test.concurrent('--full runs every test file despite recorded passes', async () => {
  const { run } = await primed();
  assert.deepEqual((await run(false)).ran, ALL);
}, SLOW);

/** A file that did not pass has no record, so it runs again while its neighbours do not. */
const UNPASSED: readonly (readonly [string, string])[] = [
  ['fails', 'FAIL'],
  ['is missing from the report', 'OMIT'],
];

for (const [what, marker] of UNPASSED) {
  test.concurrent(`a test file that ${what} fails the check and is never cached`, async () => {
    const { run } = await selection({ ...PROJECT, 'tests/pure.test.ts': `export default '${marker}';\n` });
    for (const expected of [ALL, ['tests/pure.test.ts']]) {
      const outcome = await run();
      assert.equal(outcome.status, 'FAIL');
      assert.equal(outcome.cached, undefined);
      assert.deepEqual(outcome.ran, expected);
    }
  }, SLOW);
}
