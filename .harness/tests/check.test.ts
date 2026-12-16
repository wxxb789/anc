/**
 * Self-tests for `.harness/check.ts` CLI, registry, and verdict contracts.
 *
 * Uses `node:test` so `astro check` / `tsc --noEmit` check assertions against
 * `@types/node` without adding `@types/bun`; `bun test --parallel ./.harness/tests`
 * runs this file in parallel with `lib.test.ts`. Usage-error permutations run
 * in-process against `main()` / `parseArguments()`, reserving real subprocess
 * spawns for end-to-end integration (`--list` from `$TEMP`, `--json --group fast`).
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHECKS,
  evaluate,
  formatHuman,
  formatList,
  gateLine,
  main,
  optionalChecksForEnv,
  parseArguments,
  UsageError,
  type CheckResult,
  type CheckStatus,
} from '../check.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNNER = join(ROOT, '.harness', 'check.ts');
const CHECK_IDS = CHECKS.map((check) => check.id);

function harness(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, RUNNER, ...args], {
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 180_000,
    windowsHide: true,
  });
  return {
    status: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

async function runMainInProcess(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const status = await main(argv, env, {
    stdout: (chunk) => { stdout += chunk; },
    stderr: (chunk) => { stderr += chunk; },
  });
  return { status, stdout, stderr };
}

test('the runner resolves the repository root from $TEMP and emits --list', { timeout: 240_000 }, () => {
  const listing = harness(['--list'], tmpdir());
  assert.equal(listing.status, 0, `--list failed from $TEMP: ${listing.stderr}`);
  for (const id of CHECK_IDS) assert.ok(listing.stdout.includes(id), `$TEMP: --list omits ${id}`);
  assert.equal(listing.stdout.trim(), formatList());
});

test('--json emits one object with the documented schema', { timeout: 240_000 }, () => {
  const run = harness(['--json', '--group', 'fast'], tmpdir());
  assert.equal(run.status, 0, `--json --group fast failed: ${run.stderr}\n${run.stdout}`);
  const payload = JSON.parse(run.stdout) as {
    schema_version: number;
    ok: boolean;
    partial: string[];
    checks: Record<string, unknown>[];
  };
  assert.deepEqual(Object.keys(payload).sort(), ['checks', 'ok', 'partial', 'schema_version']);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.partial, []);
  assert.deepEqual(payload.checks.map((check) => check['id']), ['lint', 'eol', 'lockfile-hygiene', 'source-loc']);
  for (const check of payload.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['detail', 'id', 'ms', 'status']);
    assert.equal(check['status'], 'PASS');
    assert.equal(typeof check['ms'], 'number');
  }
});

test('malformed invocations print usage to stderr and exit 2 in-process without running checks', async () => {
  const cases: readonly string[][] = [
    ['--help', '--bogus'],
    ['--bogus'],
    ['--list', '--json'],
    ['--list', '--group', 'ci'],
    ['--group', 'nope'],
    ['--group'],
    ['--group', 'ci', '--group', 'fast'],
    ['positional'],
  ];
  for (const args of cases) {
    assert.throws(() => parseArguments(args), UsageError, `${args.join(' ')} did not throw UsageError`);
    const run = await runMainInProcess(args);
    assert.equal(run.status, 2, `${args.join(' ')} exited ${run.status}, not 2`);
    assert.equal(run.stdout, '', `${args.join(' ')} printed a report before refusing the invocation`);
    assert.match(run.stderr, /usage:/, `${args.join(' ')} did not print usage`);
  }

  const help = await runMainInProcess(['--help']);
  assert.equal(help.status, 0, '--help alone must succeed');
  assert.match(help.stdout, /usage:/);
  const list = await runMainInProcess(['--list']);
  assert.equal(list.status, 0, '--list alone must succeed');
  assert.equal(list.stdout.trim(), formatList());
  assert.deepEqual(parseArguments([]), { kind: 'run', options: { group: 'ci', json: false } });
});

test('a missing required executable is a harness error (exit 2), not a failed check', async () => {
  const run = await runMainInProcess(['--group', 'fast'], { ...process.env, PATH: '', Path: '' });
  assert.equal(run.status, 2, `a missing executable exited ${run.status}, not 2: ${run.stderr}`);
  assert.match(run.stderr, /harness cannot run/, 'the setup error was not named');
  assert.equal(run.stdout, '', 'a report was printed for a harness that could not run');
});

function result(id: string, status: CheckStatus, ms = 1): CheckResult {
  return { id, title: id, status, detail: 'probe', ms };
}

test('a non-PASS on a required check is rewritten to FAIL before it is counted', () => {
  const evaluation = evaluate([result('lint', 'PASS'), result('eol', 'SKIP')]);
  assert.deepEqual(evaluation.checks.map((check) => check.status), ['PASS', 'FAIL']);
  assert.equal(evaluation.failed, 1);
  assert.equal(evaluation.ok, false);
  assert.equal(gateLine(evaluation), 'GATE: FAIL');
});

test('a run that executed nothing fails rather than passing vacuously', () => {
  const evaluation = evaluate([result('lint', 'SKIP'), result('eol', 'BOUNDARY')], { optional: ['lint', 'eol'] });
  assert.equal(evaluation.executed, 0);
  assert.equal(evaluation.ok, false);
  assert.equal(gateLine(evaluation), 'GATE: FAIL');
});

test('an optional skip is reported as a partial pass, never as a bare pass', () => {
  const evaluation = evaluate([result('lint', 'PASS'), result('gitleaks', 'SKIP')], { optional: ['gitleaks'] });
  assert.equal(evaluation.ok, true);
  assert.deepEqual(evaluation.partial, ['gitleaks']);
  assert.equal(gateLine(evaluation), 'GATE: PASS (partial: gitleaks)');
  assert.match(formatHuman(evaluation), /1 passed, 0 failed, 1 skipped/);
  assert.deepEqual(optionalChecksForEnv({ CI: 'true' }), []);
  assert.deepEqual(optionalChecksForEnv({}), ['gitleaks']);
});

test('timing is reported slowest first', () => {
  const report = formatHuman(evaluate([result('lint', 'PASS', 5), result('test', 'PASS', 900)]));
  const slowest = report.indexOf('  0.9s  test');
  const fastest = report.indexOf('  0.0s  lint');
  assert.ok(slowest !== -1 && fastest !== -1, `the timing section is unreadable:\n${report}`);
  assert.ok(slowest < fastest, 'the timing section no longer lists the slowest check first');
});

test('the registry is non-empty and every check has a title and a bound', () => {
  assert.ok(CHECKS.length >= 3);
  for (const check of CHECKS) {
    assert.match(check.id, /^[a-z][a-z-]*$/, `${check.id} is not a kebab-case id`);
    assert.ok(check.title.length > 0 && check.timeoutMs > 0);
  }
  assert.equal(CHECKS.some((check) => check.id === 'scan-secrets'), true);
  assert.equal(CHECKS.some((check) => check.id === 'lockfile-hygiene'), true);
  assert.equal(CHECKS.some((check) => check.id === 'gitleaks'), true);
  assert.deepEqual(
    CHECKS.find((check) => check.id === 'harness-test')?.command,
    ['bun', 'test', '--parallel', './.harness/tests'],
  );
});
