/**
 * Self-tests for `.harness/check.ts`.
 *
 * `bun run .harness/check.ts` gates them as its `harness-test` check, so the
 * runner's own contract is gated by the runner: root resolution from a foreign
 * cwd, the `--json` schema, usage errors that must exit `2` without running
 * anything, the required-set rewrite, and the Windows `PATHEXT`/shim rules as
 * portable fixtures. Fixture names are lowercase except the one that proves a
 * resolved path keeps its on-disk case.
 *
 * `node:test` rather than `bun:test`, deliberately: the assertions typecheck
 * against the pinned `@types/node`, so `astro check` covers them without a
 * second ambient type surface, and `bun test` is the runner that executes them.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHECKS,
  evaluate,
  formatHuman,
  gateLine,
  parseArguments,
  UsageError,
  type CheckResult,
  type CheckStatus,
} from '../check.ts';
import { findLineEndingViolations } from '../lib/eol.ts';
import {
  assertCmdSafeArguments,
  buildInvocation,
  environmentValue,
  MissingExecutableError,
  productNode,
  quoteForCmd,
  resolveExecutable,
  runCommand,
  runCommandSync,
  splitSearchPath,
  UnsafeShimArgumentsError,
} from '../lib/process.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNNER = join(ROOT, '.harness', 'check.ts');
const CHECK_IDS = CHECKS.map((check) => check.id);

function harness(args: readonly string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `the runner could not be spawned: ${result.error?.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('the runner resolves the repository root from its own file, not the caller cwd', { timeout: 240_000 }, () => {
  const repository = scratch('anc-harness-foreign-');
  try {
    for (const cwd of [ROOT, join(ROOT, 'tests'), tmpdir(), repository]) {
      const listing = harness(['--list'], cwd);
      assert.equal(listing.status, 0, `--list failed from ${cwd}: ${listing.stderr}`);
      for (const id of CHECK_IDS) assert.ok(listing.stdout.includes(id), `${cwd}: --list omits ${id}`);
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('--json emits one object with the documented schema', { timeout: 240_000 }, () => {
  const run = harness(['--json', '--group', 'fast'], tmpdir());
  assert.equal(run.status, 0, `--json --group fast failed: ${run.stderr}`);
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
  assert.deepEqual(payload.checks.map((check) => check['id']), ['lint', 'eol']);
  for (const check of payload.checks) {
    assert.deepEqual(Object.keys(check).sort(), ['detail', 'id', 'ms', 'status']);
    assert.equal(check['status'], 'PASS');
    assert.equal(typeof check['ms'], 'number');
  }
});

test('a malformed invocation prints usage and exits 2 without running a check', { timeout: 240_000 }, () => {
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
    const run = harness(args, ROOT);
    assert.equal(run.status, 2, `${args.join(' ')} exited ${run.status}, not 2`);
    assert.equal(run.stdout, '', `${args.join(' ')} printed a report before refusing the invocation`);
    assert.match(run.stderr, /usage:/, `${args.join(' ')} did not print usage`);
  }
  assert.equal(harness(['--help'], ROOT).status, 0, '--help alone must succeed');
  assert.equal(harness(['--list'], ROOT).status, 0, '--list alone must succeed');
});

test('the parser rejects a repeated group and an unknown group', () => {
  assert.throws(() => parseArguments(['--group', 'ci', '--group', 'fast']), UsageError);
  assert.throws(() => parseArguments(['--group', 'nope']), UsageError);
  assert.deepEqual(parseArguments([]), { kind: 'run', options: { group: 'ci', json: false } });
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
  const evaluation = evaluate([result('lint', 'PASS'), result('eol', 'SKIP')], { optional: ['eol'] });
  assert.equal(evaluation.ok, true);
  assert.deepEqual(evaluation.partial, ['eol']);
  assert.equal(gateLine(evaluation), 'GATE: PASS (partial: eol)');
  assert.match(formatHuman(evaluation), /1 passed, 0 failed, 1 skipped/);
});

test('timing is reported slowest first', () => {
  const report = formatHuman(evaluate([result('lint', 'PASS', 5), result('test', 'PASS', 900)]));
  const slowest = report.indexOf('  0.9s  test');
  const fastest = report.indexOf('  0.0s  lint');
  assert.ok(slowest !== -1 && fastest !== -1, `the timing section is unreadable:\n${report}`);
  assert.ok(slowest < fastest, 'the timing section no longer lists the slowest check first');
});

test('a Windows check resolves PATHEXT shims instead of a bare name or a guessed .exe', () => {
  const directory = scratch('anc-harness-path-');
  try {
    const write = (name: string): void => writeFileSync(join(directory, name), '', 'utf8');
    write('probe');
    write('probe.cmd');
    write('tool.exe');
    write('tool.cmd');
    // POSIX needs the execute bit before `accessSync(X_OK)`; Windows ignores it.
    chmodSync(join(directory, 'probe'), 0o755);
    mkdirSync(join(directory, 'folder.cmd'));
    write('MixedCase.CMD');

    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { Path: directory, PATHEXT: '.EXE;.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
      'an extensionless POSIX shim was chosen ahead of its PATHEXT entry',
    );
    assert.deepEqual(
      resolveExecutable('tool', { platform: 'win32', env: { Path: directory, PATHEXT: '.EXE;.CMD' } }),
      { path: join(directory, 'tool.exe'), kind: 'native' },
      'PATHEXT order is not honoured',
    );
    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { path: directory, pathext: '.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
      'a lowercase path/pathext spelling is not found',
    );
    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { Path: `"${directory}"`, PATHEXT: '.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
      'a quoted PATH entry is not stripped',
    );
    assert.equal(
      resolveExecutable('missing', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }),
      undefined,
      'a missing executable resolved to something',
    );
    assert.equal(
      resolveExecutable('folder', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }),
      undefined,
      'a directory named like a shim was executed as one',
    );
    assert.deepEqual(
      resolveExecutable('mixedcase', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }),
      { path: join(directory, 'MixedCase.CMD'), kind: 'shim' },
      'the resolved path does not carry the file name as it exists on disk',
    );
    // A Windows absolute path cannot stand in for a POSIX search path here —
    // `C:` contains the POSIX separator — so this asserts the rule that
    // matters: the extensionless executable is accepted and never treated as a
    // shim. `splitSearchPath` is exercised on a POSIX-shaped string below.
    const posix = resolveExecutable('probe', { platform: 'linux', env: { PATH: directory } });
    assert.equal(posix?.kind, 'native', 'a POSIX lookup no longer accepts the extensionless executable');
    assert.equal(posix?.path.split(/[\\/]/).at(-1), 'probe', 'a POSIX lookup resolved a different file');
    assert.deepEqual(splitSearchPath('/usr/local/bin:/usr/bin', 'linux'), ['/usr/local/bin', '/usr/bin']);
    assert.deepEqual(splitSearchPath('"C:\\Program Files\\tool";C:\\bin', 'win32'), ['C:\\Program Files\\tool', 'C:\\bin']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a .cmd shim refuses an argument cmd.exe would reinterpret', () => {
  assert.doesNotThrow(() => assertCmdSafeArguments(['run', 'lint', '--max-warnings', '0']));
  for (const argument of ['a&b', 'x|y', 'a<b', 'a>b', 'a^b', '%PATH%', 'a!b', 'a"b', 'a\nb']) {
    assert.throws(
      () => assertCmdSafeArguments([argument]),
      UnsafeShimArgumentsError,
      `${JSON.stringify(argument)} was accepted for a cmd.exe shim`,
    );
  }
  assert.equal(quoteForCmd('plain'), 'plain');
  assert.equal(quoteForCmd('with space'), '"with space"');
});

test('a .cmd shim runs with spaces in its path and in its argument', { timeout: 60_000 }, () => {
  const parent = scratch('anc-harness-cmd-');
  try {
    const directory = join(parent, 'probe with space');
    mkdirSync(directory, { recursive: true });
    const shim = join(directory, 'echo-probe.cmd');
    writeFileSync(shim, '@echo off\necho args=%*\n', 'utf8');

    const invocation = buildInvocation(
      { path: shim, kind: 'shim' },
      ['hello world'],
      { ComSpec: process.env['ComSpec'] ?? 'cmd.exe' },
      'win32',
    );
    assert.equal(invocation.verbatim, true, 'Node would quote the cmd.exe command line a second time');
    assert.deepEqual(invocation.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(
      invocation.args[3],
      `""${shim}" "hello world""`,
      'cmd.exe needs one outer pair of quotes around the quoted shim and argument',
    );
    assert.deepEqual(
      buildInvocation({ path: 'node', kind: 'native' }, ['-e', '0'], {}, 'win32'),
      { file: 'node', args: ['-e', '0'], verbatim: false },
      'a native executable was routed through cmd.exe',
    );

    // Composing the command line is portable; executing a `.cmd` is not.
    if (process.platform !== 'win32') return;
    const outcome = runCommandSync({ command: [shim, 'hello world'], cwd: parent, timeoutMs: 60_000 });
    assert.equal(outcome.status, 0, `the shim with a spaced path and argument failed:\n${outcome.output}`);
    assert.match(outcome.output, /hello world/, 'the spaced argument did not reach the shim');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('the packaged smoke resolves Node rather than the harness interpreter', { timeout: 60_000 }, () => {
  const node = productNode();
  assert.match(
    basename(node).toLowerCase(),
    /^node(?:\.exe)?$/,
    `productNode returned ${node}, which is not a Node executable`,
  );
  const probe = runCommandSync({ command: [node, '--version'], cwd: ROOT, timeoutMs: 60_000 });
  assert.equal(probe.status, 0, `the resolved Node is not runnable:\n${probe.output}`);
  // Bun prints `1.4.5`; Node prints `v26.15.0`.
  assert.match(probe.output.trim(), /^v\d+\.\d+\.\d+/, `the resolved executable is not Node: ${probe.output.trim()}`);
  assert.throws(() => productNode({}), MissingExecutableError, 'a PATH without node resolved one anyway');
});

test('an exact-case environment entry wins over a case-shifted duplicate', () => {
  assert.equal(environmentValue({ Path: 'A', PATH: 'B' }, 'PATH'), 'B');
  assert.equal(environmentValue({ path: 'A', Path: 'B' }, 'PATH'), 'B');
  assert.equal(environmentValue({ PATH: '' }, 'PATH'), '');
  assert.equal(environmentValue({}, 'PATH'), undefined);
});

test('a running check installs, then removes, its termination listeners', { timeout: 60_000 }, async () => {
  const sigint = process.listenerCount('SIGINT');
  const sigterm = process.listenerCount('SIGTERM');
  const pending = runCommand({
    command: [process.execPath, '-e', '0'],
    cwd: ROOT,
    timeoutMs: 60_000,
  });
  // `runCommand` spawns and installs the handlers before its first await, and
  // the child's exit event cannot run until this synchronous block yields.
  assert.equal(process.listenerCount('SIGINT'), sigint + 1, 'no SIGINT listener was installed for the child');
  assert.equal(process.listenerCount('SIGTERM'), sigterm + 1, 'no SIGTERM listener was installed for the child');

  const outcome = await pending;
  assert.equal(outcome.status, 0, outcome.output);
  assert.equal(process.listenerCount('SIGINT'), sigint, 'the SIGINT listener leaked after the child exited');
  assert.equal(process.listenerCount('SIGTERM'), sigterm, 'the SIGTERM listener leaked after the child exited');
});

test('a missing required executable is a harness error, not a failed check', { timeout: 120_000 }, () => {
  const result = spawnSync(process.execPath, [RUNNER, '--group', 'fast'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, PATH: '' },
  });
  assert.equal(result.status, 2, `a missing executable exited ${result.status}, not 2: ${result.stderr}`);
  assert.match(result.stderr, /harness cannot run/, 'the setup error was not named');
  assert.equal(result.stdout, '', 'a report was printed for a harness that could not run');
});

test('the eol check catches a CRLF index entry and tolerates an LF one', { timeout: 60_000 }, () => {
  const repository = scratch('anc-harness-eol-');
  try {
    const git = (args: string[]): void => {
      const outcome = runCommandSync({ command: ['git', ...args], cwd: repository, timeoutMs: 60_000 });
      assert.equal(outcome.status, 0, `git ${args.join(' ')} failed:\n${outcome.output}`);
    };
    git(['init', '-q']);
    // `-text` disables normalization, so the index stores the bytes written and
    // the fixture measures CRLF even on a host whose global `core.autocrlf` is
    // true.
    writeFileSync(join(repository, '.gitattributes'), '* -text\n', 'utf8');
    writeFileSync(join(repository, 'crlf.txt'), 'first\r\nsecond\r\n', 'utf8');
    git(['add', '-A']);

    const failing = findLineEndingViolations(repository);
    assert.ok(failing.trackedFiles >= 2, 'the fixture tracked too few files to prove anything');
    assert.ok(
      failing.violations.some((violation) => violation.includes('crlf.txt')),
      `a CRLF tracked file was not reported: ${failing.violations.join('; ')}`,
    );

    writeFileSync(join(repository, 'crlf.txt'), 'first\nsecond\n', 'utf8');
    git(['add', '-A']);
    assert.deepEqual(findLineEndingViolations(repository).violations, [], 'an LF-only tree was reported as violating');
  } finally {
    rmSync(repository, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the registry is non-empty and every check has a title and a bound', () => {
  assert.ok(CHECKS.length >= 3, `only ${CHECKS.length} checks are registered, so the gate reads almost nothing`);
  for (const check of CHECKS) {
    assert.match(check.id, /^[a-z][a-z-]*$/, `${check.id} is not a kebab-case id`);
    assert.ok(check.title.length > 0 && check.timeoutMs > 0, `${check.id} has no title or no timeout`);
  }
  assert.equal(CHECKS.some((check) => check.id === 'scan-secrets'), true, 'the secret scan is no longer a registered gate');
  // The Bun-only edge of this directory: without a check that spawns it, these
  // self-tests would be runnable by hand and by nothing else.
  assert.deepEqual(
    CHECKS.find((check) => check.id === 'harness-test')?.command,
    ['bun', 'test', './.harness/tests'],
    'nothing in the gate runs `bun test` over .harness/tests',
  );
});
