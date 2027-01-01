/**
 * Self-tests for the verdict cache and test-file selection: when a cached
 * answer is allowed to stand in for a run, and when it must not.
 *
 * Nearly all the time here is spent waiting on `git` and runner processes, so
 * the tests run concurrently (`bun:test`; `node:test` under Bun cannot), and
 * state they share is built once and copied, never mutated in place.
 */

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'bun:test';

import { main, type CheckDefinition, type CheckStatus } from '../check.ts';
import { openCache, takeSnapshot, type InputSpec } from '../lib/cache.ts';
import { environmentValue, runCommand } from '../lib/process.ts';
import { runSelectiveTests, SUITE_ENTRIES, testInputs, type InputTier } from '../lib/test-selection.ts';

/** Bun's default of 5s is too tight for a test that queues behind its neighbours' processes. */
const TIMEOUT_MS = 120_000;
const concurrently = (name: string, body: () => Promise<void>) => test.concurrent(name, body, TIMEOUT_MS);

/** Cleared `CI`, so these gates measure the local cache on a CI runner too. */
const LOCAL: NodeJS.ProcessEnv = { ...process.env, CI: '' };

const scratch: string[] = [];
afterAll(() => {
  for (const directory of scratch) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function scratchDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'anc-harness-cache-'));
  scratch.push(directory);
  return directory;
}

function write(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text, 'utf8');
  }
}

/** A directory built once per distinct `name`, then copied: process spawns dominate these tests. */
const templates = new Map<string, Promise<string>>();
async function copyOf(name: string, build: (root: string) => Promise<void>): Promise<string> {
  let template = templates.get(name);
  if (template === undefined) {
    const root = scratchDirectory();
    template = build(root).then(() => root);
    templates.set(name, template);
  }
  const copy = scratchDirectory();
  cpSync(await template, copy, { recursive: true });
  return copy;
}

async function initialize(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  write(root, {
    '.gitignore': 'node_modules/\nignored.txt\nruns.log\ndist/\nsrc/data/content.json\n',
    'node_modules/.pnpm/lock.yaml': 'installed: 1\n',
    ...files,
  });
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const outcome = await runCommand({ command: ['git', ...args], cwd: root, timeoutMs: 60_000 });
    assert.equal(outcome.status, 0, outcome.output);
  }
}

function repository(files: Readonly<Record<string, string>>): Promise<string> {
  return copyOf(JSON.stringify(files), (root) => initialize(root, files));
}

interface Probe {
  runs: number;
  status: CheckStatus;
  /** Runs inside the check, standing in for an edit made while it works. */
  during?: () => void;
}

const SPEC: InputSpec = { include: ['**'], exclude: ['**/*.md'], tools: ['deps'] };

function probeCheck(probe: Probe, inputs: InputSpec | undefined): CheckDefinition {
  return {
    id: 'probe',
    title: 'Probe',
    timeoutMs: 60_000,
    inputs,
    run: () => {
      probe.runs += 1;
      probe.during?.();
      return { status: probe.status, detail: 'ran' };
    },
  };
}

/** One `main()` over a one-check registry, returning the parsed JSON report. */
async function verify(
  root: string,
  check: CheckDefinition,
  options: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<{ status: string; cached?: string }> {
  let stdout = '';
  await main(['--json', ...(options.args ?? [])], { ...LOCAL, ...options.env }, {
    stdout: (chunk) => { stdout += chunk; },
    project: { root, registry: [check] },
  });
  const report = JSON.parse(stdout) as { checks: { status: string; cached?: string }[] };
  return report.checks[0]!;
}

/** A repository where `check` already has a recorded pass; `probe` counts only the runs after it. */
async function cachedRepository(spec: InputSpec = SPEC) {
  const root = await copyOf(`recorded pass ${JSON.stringify(spec)}`, async (template) => {
    await initialize(template, { 'a.txt': 'one\n' });
    const first: Probe = { runs: 0, status: 'PASS' };
    await verify(template, probeCheck(first, spec));
    // Without a record, every row expecting a miss would pass vacuously.
    const again = await verify(template, probeCheck(first, spec));
    assert.equal(first.runs, 1);
    assert.ok(again.cached, 'the template recorded no pass');
  });
  const probe: Probe = { runs: 0, status: 'PASS' };
  return { root, probe, check: probeCheck(probe, spec) };
}

concurrently('an unchanged tree is answered from the cache, and both reports say so', async () => {
  const { root, probe, check } = await cachedRepository();
  const hit = await verify(root, check);
  assert.equal(probe.runs, 0, 'a cache hit ran the command');
  assert.equal(hit.status, 'PASS');
  assert.match(hit.cached ?? '', /^[0-9a-f]{8}$/);

  let text = '';
  await main([], LOCAL, { stdout: (chunk) => { text += chunk; }, project: { root, registry: [check] } });
  assert.ok(text.includes(`PASS (cached ${hit.cached})`), text);
});

/** Each row edits the tree after a recorded pass; `miss` says whether the check must run again. */
const EDITS: readonly (readonly [string, (root: string) => unknown, boolean])[] = [
  ['one byte of a tracked file', (root) => write(root, { 'a.txt': 'One\n' }), true],
  ['a new untracked file', (root) => write(root, { 'new.txt': '' }), true],
  ['a deleted file', (root) => rmSync(join(root, 'a.txt')), true],
  ['an ignored file the toolchain reads', (root) => write(root, { 'src/data/content.json': '{}' }), true],
  ['the installed dependency tree', (root) => write(root, { 'node_modules/.pnpm/lock.yaml': 'installed: 2\n' }), true],
  ['the harness itself', (root) => write(root, { '.harness/lib/x.ts': '// changed\n' }), true],
  [
    'the index alone, the working tree unchanged',
    async (root) => {
      write(root, { 'a.txt': 'staged\n' });
      await runCommand({ command: ['git', 'add', 'a.txt'], cwd: root, timeoutMs: 60_000 });
      write(root, { 'a.txt': 'one\n' });
    },
    true,
  ],
  ['an excluded file', (root) => write(root, { 'notes.md': 'prose\n' }), false],
  ['an ignored file nothing declares', (root) => write(root, { 'ignored.txt': 'x' }), false],
];

for (const [what, edit, miss] of EDITS) {
  concurrently(`${what} ${miss ? 'misses' : 'still hits'}`, async () => {
    const { root, probe, check } = await cachedRepository();
    await edit(root);
    const next = await verify(root, check);
    assert.equal(probe.runs, miss ? 1 : 0);
    assert.equal(next.cached === undefined, miss);
  });
}

concurrently('the harness is in every key, even one whose globs do not reach it', async () => {
  // `SPEC` includes `**`, so the row above would pass without the harness rule.
  const { root, probe, check } = await cachedRepository({ include: ['a.txt'], tools: ['deps'] });
  write(root, { '.harness/lib/x.ts': '// changed\n' });
  const next = await verify(root, check);
  assert.equal(probe.runs, 1);
  assert.equal(next.cached, undefined);
});

/** Ways of asking for a run that must not be answered from the cache. */
const BYPASSES: readonly (readonly [string, { args?: readonly string[]; env?: NodeJS.ProcessEnv }])[] = [
  ['CI=1', { env: { CI: '1' } }],
  ['CI=true', { env: { CI: 'true' } }],
  ['any other non-empty CI', { env: { CI: 'woodpecker' } }],
  ['--full', { args: ['--full'] }],
  ['a variable naming an undeclared input', { env: { CONTENT_ARTIFACT: 'elsewhere.json' } }],
  ['a changed build variable', { env: { PUBLISH_SITE_TITLE: 'Other' } }],
];

for (const [what, options] of BYPASSES) {
  concurrently(`${what} runs a check that has a recorded pass`, async () => {
    const { root, probe, check } = await cachedRepository();
    const forced = await verify(root, check, options);
    assert.equal(probe.runs, 1);
    assert.equal(forced.cached, undefined);
  });
}

concurrently('CI leaves no verdict behind for a local run', async () => {
  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS' };
  const check = probeCheck(probe, SPEC);
  await verify(root, check, { env: { CI: '1' } });
  assert.equal(existsSync(join(root, '.git', 'anc-verify-cache')), false);
  await verify(root, check);
  assert.equal(probe.runs, 2);
});

/** The tool tests above declare only `deps`, which reads a file; this one goes through a real version probe. */
concurrently('a tool that reports another version misses', async () => {
  // A stand-in `gitleaks`, first on PATH, whose reported version is a file.
  const bin = scratchDirectory();
  const windows = process.platform === 'win32';
  const shim = join(bin, windows ? 'gitleaks.cmd' : 'gitleaks');
  writeFileSync(shim, windows ? '@type "%~dp0version.txt"\r\n' : '#!/bin/sh\ncat "$(dirname "$0")/version.txt"\n');
  if (!windows) chmodSync(shim, 0o755);
  const env = { PATH: `${bin}${delimiter}${environmentValue(process.env, 'PATH')}` };

  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS' };
  const check = probeCheck(probe, { include: ['**'], tools: ['gitleaks'] });
  for (const [version, runs] of [['1.0.0', 1], ['1.0.0', 1], ['2.0.0', 2]] as const) {
    write(bin, { 'version.txt': version });
    await verify(root, check, { env });
    assert.equal(probe.runs, runs, `after reporting ${version}`);
  }
});

/** Verdicts and checks the cache must never answer for. */
const UNCACHEABLE: readonly (readonly [string, CheckStatus, InputSpec | undefined, ((root: string) => void)?])[] = [
  ['a FAIL', 'FAIL', SPEC],
  ['a SKIP', 'SKIP', SPEC],
  ['a BOUNDARY', 'BOUNDARY', SPEC],
  ['a check that declares no inputs', 'PASS', undefined],
  ['an undeterminable tool input', 'PASS', SPEC, (root) => rmSync(join(root, 'node_modules'), { recursive: true })],
];

for (const [what, status, spec, prepare] of UNCACHEABLE) {
  concurrently(`${what} is run every time`, async () => {
    const root = await repository({ 'a.txt': 'one\n' });
    prepare?.(root);
    const probe: Probe = { runs: 0, status };
    const check = probeCheck(probe, spec);
    await verify(root, check);
    await verify(root, check);
    assert.equal(probe.runs, 2);
  });
}

concurrently('an input edited while the check runs leaves no verdict', async () => {
  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS', during: () => write(root, { 'a.txt': 'two\n' }) };
  const check = probeCheck(probe, SPEC);
  await verify(root, check);
  probe.during = undefined;
  write(root, { 'a.txt': 'one\n' });
  await verify(root, check);
  assert.equal(probe.runs, 2);
});

concurrently('a cached build misses once its output directory changes', async () => {
  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS', during: () => write(root, { 'dist/index.html': 'built' }) };
  const check = probeCheck(probe, { ...SPEC, outputs: ['dist'] });
  await verify(root, check);
  await verify(root, check);
  assert.equal(probe.runs, 1);
  for (const change of [
    () => write(root, { 'dist/index.html': 'rebuilt by hand' }),
    () => write(root, { 'dist/extra.html': '' }),
    () => rmSync(join(root, 'dist'), { recursive: true }),
  ]) {
    const runsBefore: number = probe.runs;
    change();
    await verify(root, check);
    assert.equal(probe.runs, runsBefore + 1);
  }
});

test('every suite setup file the Vitest config names is part of every test key', () => {
  const config = readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8');
  const named = [...config.matchAll(/'\.\/(tests\/[\w./-]+\.ts)'/g)].map((match) => match[1]!);
  assert.ok(named.length >= 3, `only ${named.length} setup files were read from vitest.config.ts`);
  assert.deepEqual(named.filter((file) => !SUITE_ENTRIES.includes(file)), []);
});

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
};

const DIST = ['tests/dist.test.ts'];

const TIERS: Readonly<Record<string, InputTier>> = {
  'tests/pure.test.ts': 'closure',
  'tests/named.test.ts': 'closure',
  'tests/spawn.test.ts': 'product',
  'tests/computed.test.ts': 'product',
  'tests/dist.test.ts': 'product',
  'tests/listing.test.ts': 'repository',
};

concurrently('each test file is keyed on what it can reach', async () => {
  const root = await repository(PROJECT);
  const inputs = testInputs(root, await takeSnapshot(root, LOCAL), DIST);
  assert.deepEqual(Object.fromEntries([...inputs].map(([file, entry]) => [file, entry?.tier])), TIERS);
  const pure = inputs.get('tests/pure.test.ts')!.paths;
  assert.ok(pure.includes('src/pure.ts') && pure.includes('package.json'));
  assert.ok(!pure.includes('src/other.ts'));
});

concurrently('a test file whose imports cannot be resolved is never cached', async () => {
  const root = await repository({ 'tests/broken.test.ts': "import './missing.ts';\n" });
  const inputs = testInputs(root, await takeSnapshot(root, LOCAL), []);
  assert.deepEqual([...inputs], [['tests/broken.test.ts', undefined]]);
});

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
const PRODUCT = ['tests/computed.test.ts', 'tests/dist.test.ts', 'tests/listing.test.ts', 'tests/spawn.test.ts'];

/** Each row edits the tree after a full recorded pass and names the files that must run again. */
const SELECTIONS: readonly (readonly [string, Record<string, string>, readonly string[]])[] = [
  ['nothing', {}, []],
  ['an imported module', { 'src/pure.ts': 'export const pure = 2;\n' }, ['tests/pure.test.ts', ...PRODUCT]],
  ['a module no test imports', { 'src/other.ts': 'export const other = 2;\n' }, PRODUCT],
  ['a file a test names', { 'docs/named.md': 'renamed\n' }, ['tests/listing.test.ts', 'tests/named.test.ts']],
  ['a file no test names', { 'docs/unread.md': 'edited\n' }, ['tests/listing.test.ts']],
  ['a fixture', { 'tests/fixtures/corpus.json': '{"a":1}\n' }, PRODUCT],
  ['a support helper', { 'tests/support/helper.ts': `${PROJECT['tests/support/helper.ts']}// x\n` }, ['tests/listing.test.ts', 'tests/spawn.test.ts']],
  ['the Vitest config', { 'vitest.config.ts': 'export default {};\n' }, ALL],
  ['the manifest', { 'package.json': '{ "a": 1 }\n' }, ALL],
];

for (const [what, edit, expected] of SELECTIONS) {
  concurrently(`changing ${what} reruns exactly the files that depend on it`, async () => {
    const { root, run } = await primed();
    write(root, edit);
    const next = await run();
    assert.deepEqual(next.ran, [...expected].sort());
    assert.equal(next.status, 'PASS');
    assert.equal(next.cached !== undefined, expected.length === 0);
  });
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
  concurrently(`deleting ${what} reruns exactly the files that depend on it`, async () => {
    const { root, run } = await primed();
    rmSync(join(root, path));
    const next = await run();
    assert.deepEqual(next.ran, [...expected].sort());
    assert.equal(next.status, 'PASS', next.detail);
  });
}

concurrently('--full runs every test file despite recorded passes', async () => {
  const { run } = await primed();
  assert.deepEqual((await run(false)).ran, ALL);
});

/** A file that did not pass has no record, so it runs again while its neighbours do not. */
const UNPASSED: readonly (readonly [string, string])[] = [
  ['fails', 'FAIL'],
  ['is missing from the report', 'OMIT'],
];

for (const [what, marker] of UNPASSED) {
  concurrently(`a test file that ${what} fails the check and is never cached`, async () => {
    const { run } = await selection({ ...PROJECT, 'tests/pure.test.ts': `export default '${marker}';\n` });
    for (const expected of [ALL, ['tests/pure.test.ts']]) {
      const outcome = await run();
      assert.equal(outcome.status, 'FAIL');
      assert.equal(outcome.cached, undefined);
      assert.deepEqual(outcome.ran, expected);
    }
  });
}
