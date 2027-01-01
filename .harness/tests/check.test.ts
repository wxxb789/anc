/**
 * Self-tests for `.harness/check.ts` CLI, registry, and verdict contracts.
 *
 * Assertions come from `node:assert` so `astro check` / `tsc --noEmit` check them
 * against `@types/node` without adding `@types/bun`; `test` is `bun:test` (typed
 * in `../bun.d.ts`) for `test.concurrent`. Usage-error permutations run
 * in-process against `main()` / `parseArguments()`, reserving real subprocess
 * spawn for end-to-end integration (`--list` from `$TEMP`).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'bun:test';

import {
  CHECKS,
  checksForShard,
  evaluate,
  formatHuman,
  formatJson,
  formatList,
  gateLine,
  main,
  optionalChecksForEnv,
  parseArguments,
  runChecks,
  UsageError,
  type CheckDefinition,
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

test('the runner resolves the repository root from $TEMP and emits --list', () => {
  const listing = harness(['--list'], tmpdir());
  assert.equal(listing.status, 0, `--list failed from $TEMP: ${listing.stderr}`);
  for (const id of CHECK_IDS) assert.ok(listing.stdout.includes(id), `$TEMP: --list omits ${id}`);
  assert.equal(listing.stdout.trim(), formatList());
}, 240_000);

test('--json emits one object with the documented schema', () => {
  const payload = JSON.parse(formatJson(evaluate([{ ...result('lint', 'PASS'), output: 'noise' }]))) as {
    schema_version: number;
    ok: boolean;
    partial: string[];
    checks: Record<string, unknown>[];
  };
  assert.deepEqual(Object.keys(payload).sort(), ['checks', 'ok', 'partial', 'schema_version']);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.partial, []);
  assert.deepEqual(payload.checks, [{ id: 'lint', status: 'PASS', detail: 'probe', ms: 1 }]);
});

// Bun overlaps adjacent concurrent tests only, so the two slow ones sit together.
test.concurrent('main() prints the JSON report under --json', async () => {
  // `CI` keeps this run out of the developer's own verdict cache.
  const run = await runMainInProcess(['--json', '--group', 'fast'], { ...process.env, CI: '1' });
  const payload = JSON.parse(run.stdout) as { schema_version: number; checks: Record<string, unknown>[] };
  assert.equal(payload.schema_version, 1);
  assert.deepEqual(payload.checks.map((check) => check['id']), ['lint', 'eol', 'lockfile-hygiene', 'source-loc']);
}, 240_000);

test.concurrent('the suite is handed its slice, and the whole suite without one', async () => {
  // A project whose `test` script echoes its arguments, so what `pnpm` actually
  // forwards is observed. A dropped flag would run the whole suite on every
  // shard: green, and no faster.
  const root = mkdtempSync(join(tmpdir(), 'anc-shard-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'probe', scripts: { test: 'node echo.js' } }));
    const file = '✓ tests/a.test.ts (1 test) 25ms';
    const script = `console.log('ARGS=' + JSON.stringify(process.argv.slice(2))); console.log(' ${file}');`;
    writeFileSync(join(root, 'echo.js'), script);
    // Without this, each `pnpm test` first installs the (empty) project, and the two runs race to do it.
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\n');
    const suite = CHECKS.find((check) => check.id === 'test')!;
    const slices = [[{ index: 2, count: 4 }, '["--shard=2/4"]'], [undefined, '[]']] as const;
    await Promise.all(
      slices.map(async ([shard, forwarded]) => {
        const outcome = await suite.run({ root, env: process.env, ...(shard === undefined ? {} : { shard }) });
        assert.equal(outcome.status, 'PASS', outcome.output);
        assert.ok(outcome.output?.includes(`ARGS=${forwarded}`), outcome.output);
        // A passing check prints no output, so a shard reprints what each file cost.
        assert.equal(outcome.report, shard === undefined ? undefined : file);
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 240_000);

test('malformed invocations print usage to stderr and exit 2 in-process without running checks', async () => {
  const cases: readonly string[][] = [
    ['--help', '--bogus'],
    ['--bogus'],
    ['--list', '--json'],
    ['--list', '--group', 'ci'],
    ['--list', '--shard=1/2', '--json'],
    ['--shard=1/2', '--group', 'ci'],
    ['--shard=1/2', '--shard=2/2'],
    ['--shard'],
    ['--shard', '1/2'],
    ['--shard='],
    ['--shard=0/2'],
    ['--shard=3/2'],
    ['--shard=1/0'],
    ['--shard=1/2/3'],
    ['--shard=a/b'],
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
  assert.deepEqual(parseArguments([]), { kind: 'run', options: { group: 'ci', json: false, full: false } });
  assert.deepEqual(parseArguments(['--full']), { kind: 'run', options: { group: 'ci', json: false, full: true } });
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
  assert.deepEqual(
    CHECKS.find((check) => check.id === 'harness-test')?.command,
    ['bun', 'test', '--parallel', './.harness/tests'],
  );
});

function probe(id: string, run: () => Promise<CheckStatus> | CheckStatus, needs?: string[]): CheckDefinition {
  return { id, title: id, timeoutMs: 1_000, needs, run: async () => ({ status: await run(), detail: 'probe' }) };
}

test('independent checks overlap, dependents wait, and the report keeps the named order', async () => {
  const events: string[] = [];
  const release = Promise.withResolvers<void>();
  const registry = [
    probe('slow', async (): Promise<CheckStatus> => {
      await release.promise;
      events.push('slow');
      return 'PASS';
    }),
    probe('after', () => {
      events.push('after');
      return 'PASS';
    }, ['slow']),
    probe('free', () => {
      events.push('free');
      release.resolve();
      return 'PASS';
    }),
  ];
  const results = await runChecks(['slow', 'after', 'free'], {}, registry);
  assert.deepEqual(events, ['free', 'slow', 'after']);
  assert.deepEqual(results.map((entry) => entry.id), ['slow', 'after', 'free']);
}, 30_000);

test('a check whose need did not pass fails as blocked without running', async () => {
  for (const status of ['FAIL', 'SKIP'] as const) {
    let ran = false;
    const registry = [
      probe('build', () => status),
      probe('suite', () => {
        ran = true;
        return 'PASS';
      }, ['build']),
    ];
    const [, suite] = await runChecks(['build', 'suite'], {}, registry);
    assert.equal(suite?.status, 'FAIL');
    assert.equal(suite?.detail, 'blocked by build');
    assert.equal(ran, false);
  }
});

test('a need that is not run earlier is refused', async () => {
  const registry = [probe('a', () => 'PASS', ['b']), probe('b', () => 'PASS', ['a'])];
  for (const ids of [['a', 'b'], ['b'], ['a']]) {
    await assert.rejects(() => runChecks(ids, {}, registry), /not run before it/);
  }
});

/** The check ids `--list --shard=i/n` prints, through the same entry point CI uses. */
async function listedOnShard(index: number, count: number): Promise<string[]> {
  const run = await runMainInProcess(['--list', `--shard=${index}/${count}`]);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().split(/\s+/)[0]!);
}

for (const count of [1, 2, 4, 8, 9]) {
  test(`--list --shard over ${count} shard(s) places every check exactly once, or on all of them`, async () => {
    const shards = await Promise.all(Array.from({ length: count }, (_, position) => listedOnShard(position + 1, count)));
    // The build and the suite are the two every shard runs: one slice each of
    // the latter, over the output of its own copy of the former.
    const everywhere = ['scan-secrets', 'test'];
    for (const id of CHECK_IDS) {
      const times = shards.filter((ids) => ids.includes(id)).length;
      assert.equal(times, everywhere.includes(id) ? count : 1, `${id} is listed on ${times} of ${count} shard(s)`);
    }
    assert.deepEqual([...new Set(shards.flat())].sort(), [...CHECK_IDS].sort());
    for (const ids of shards) {
      assert.ok(ids.includes('scan-secrets') && ids.indexOf('scan-secrets') < ids.indexOf('test'), 'tests run unbuilt');
    }
  });
}

test('a check that declares no sharding still runs, on the first shard', () => {
  const registry: CheckDefinition[] = [probe('new-gate', () => 'PASS')];
  assert.deepEqual(checksForShard(['new-gate'], { index: 1, count: 3 }, registry), ['new-gate']);
  assert.deepEqual(checksForShard(['new-gate'], { index: 2, count: 3 }, registry), []);
  assert.deepEqual(checksForShard(['new-gate'], undefined, registry), ['new-gate']);
});

test('a sharded report names its shard, so it is not read as the whole gate', () => {
  const evaluation = evaluate([result('test', 'PASS')]);
  const human = formatHuman(evaluation, { index: 2, count: 4 });
  assert.match(human, /^== anc verification \[shard 2\/4\]$/m);
  assert.match(human, /^GATE: PASS \[shard 2\/4\]$/m);
  const timed = evaluate([{ ...result('test', 'PASS'), report: 'one\ntwo' }]);
  assert.match(formatHuman(timed), /^PASS .*\n  one\n  two$/m, 'a passing check lost its report lines');
  assert.equal((JSON.parse(formatJson(evaluation, { index: 2, count: 4 })) as { shard: string }).shard, '2/4');
});
