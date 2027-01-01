/**
 * Self-tests for the verdict cache: when a recorded answer is allowed to stand
 * in for a run, and when it must not.
 */

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, test } from 'bun:test';

import { main, type CheckDefinition, type CheckStatus } from '../check.ts';
import type { InputSpec } from '../lib/cache.ts';
import { environmentValue, runCommand } from '../lib/process.ts';
import { SUITE_ENTRIES } from '../lib/test-selection.ts';
import { copyOf, initialize, LOCAL, repository, removeScratch, scratchDirectory, write } from './repositories.ts';

afterAll(removeScratch);

/**
 * Bun's default of 5s is too tight for a test that queues behind its neighbours'
 * processes. Spelled `test.concurrent(..., SLOW)` with a file-level constant, not
 * a wrapper, so `tests/support/timeout-budget.ts` still reads each budget.
 */
const SLOW = 120_000;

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

test.concurrent('an unchanged tree is answered from the cache, and both reports say so', async () => {
  const { root, probe, check } = await cachedRepository();
  const hit = await verify(root, check);
  assert.equal(probe.runs, 0, 'a cache hit ran the command');
  assert.equal(hit.status, 'PASS');
  assert.match(hit.cached ?? '', /^[0-9a-f]{8}$/);

  let text = '';
  await main([], LOCAL, { stdout: (chunk) => { text += chunk; }, project: { root, registry: [check] } });
  assert.ok(text.includes(`PASS (cached ${hit.cached})`), text);
}, SLOW);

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
  test.concurrent(`${what} ${miss ? 'misses' : 'still hits'}`, async () => {
    const { root, probe, check } = await cachedRepository();
    await edit(root);
    const next = await verify(root, check);
    assert.equal(probe.runs, miss ? 1 : 0);
    assert.equal(next.cached === undefined, miss);
  }, SLOW);
}

test.concurrent('the harness is in every key, even one whose globs do not reach it', async () => {
  // `SPEC` includes `**`, so the row above would pass without the harness rule.
  const { root, probe, check } = await cachedRepository({ include: ['a.txt'], tools: ['deps'] });
  write(root, { '.harness/lib/x.ts': '// changed\n' });
  const next = await verify(root, check);
  assert.equal(probe.runs, 1);
  assert.equal(next.cached, undefined);
}, SLOW);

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
  test.concurrent(`${what} runs a check that has a recorded pass`, async () => {
    const { root, probe, check } = await cachedRepository();
    const forced = await verify(root, check, options);
    assert.equal(probe.runs, 1);
    assert.equal(forced.cached, undefined);
  }, SLOW);
}

test.concurrent('CI leaves no verdict behind for a local run', async () => {
  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS' };
  const check = probeCheck(probe, SPEC);
  await verify(root, check, { env: { CI: '1' } });
  assert.equal(existsSync(join(root, '.git', 'anc-verify-cache')), false);
  await verify(root, check);
  assert.equal(probe.runs, 2);
}, SLOW);

/** The tool tests above declare only `deps`, which reads a file; this one goes through a real version probe. */
test.concurrent('a tool that reports another version misses', async () => {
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
}, SLOW);

/** Verdicts and checks the cache must never answer for. */
const UNCACHEABLE: readonly (readonly [string, CheckStatus, InputSpec | undefined, ((root: string) => void)?])[] = [
  ['a FAIL', 'FAIL', SPEC],
  ['a SKIP', 'SKIP', SPEC],
  ['a BOUNDARY', 'BOUNDARY', SPEC],
  ['a check that declares no inputs', 'PASS', undefined],
  ['an undeterminable tool input', 'PASS', SPEC, (root) => rmSync(join(root, 'node_modules'), { recursive: true })],
];

for (const [what, status, spec, prepare] of UNCACHEABLE) {
  test.concurrent(`${what} is run every time`, async () => {
    const root = await repository({ 'a.txt': 'one\n' });
    prepare?.(root);
    const probe: Probe = { runs: 0, status };
    const check = probeCheck(probe, spec);
    await verify(root, check);
    await verify(root, check);
    assert.equal(probe.runs, 2);
  }, SLOW);
}

test.concurrent('an input edited while the check runs leaves no verdict', async () => {
  const root = await repository({ 'a.txt': 'one\n' });
  const probe: Probe = { runs: 0, status: 'PASS', during: () => write(root, { 'a.txt': 'two\n' }) };
  const check = probeCheck(probe, SPEC);
  await verify(root, check);
  probe.during = undefined;
  write(root, { 'a.txt': 'one\n' });
  await verify(root, check);
  assert.equal(probe.runs, 2);
}, SLOW);

test.concurrent('a cached build misses once its output directory changes', async () => {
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
}, SLOW);

test('every suite setup file the Vitest config names is part of every test key', () => {
  const config = readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8');
  const named = [...config.matchAll(/'\.\/(tests\/[\w./-]+\.ts)'/g)].map((match) => match[1]!);
  assert.ok(named.length >= 3, `only ${named.length} setup files were read from vitest.config.ts`);
  assert.deepEqual(named.filter((file) => !SUITE_ENTRIES.includes(file)), []);
});
