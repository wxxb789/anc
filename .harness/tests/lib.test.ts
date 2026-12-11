/**
 * Self-tests for `.harness/lib/` (process resolution, cmd.exe shim quoting,
 * temp-file timeout/tree-kill, EOL scanning, lockfile hygiene, and gitleaks).
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findLineEndingViolations } from '../lib/eol.ts';
import { runRepoGitleaks } from '../lib/gitleaks.ts';
import { scanLockfileHygiene } from '../lib/lockfile.ts';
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

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('a Windows check resolves PATHEXT shims instead of a bare name or a guessed .exe', () => {
  const directory = scratch('anc-harness-path-');
  try {
    const write = (name: string): void => writeFileSync(join(directory, name), '', 'utf8');
    write('probe');
    write('probe.cmd');
    write('tool.exe');
    write('tool.cmd');
    chmodSync(join(directory, 'probe'), 0o755);
    mkdirSync(join(directory, 'folder.cmd'));
    write('MixedCase.CMD');

    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { Path: directory, PATHEXT: '.EXE;.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
    );
    assert.deepEqual(
      resolveExecutable('tool', { platform: 'win32', env: { Path: directory, PATHEXT: '.EXE;.CMD' } }),
      { path: join(directory, 'tool.exe'), kind: 'native' },
    );
    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { path: directory, pathext: '.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
    );
    assert.deepEqual(
      resolveExecutable('probe', { platform: 'win32', env: { Path: `"${directory}"`, PATHEXT: '.CMD' } }),
      { path: join(directory, 'probe.cmd'), kind: 'shim' },
    );
    assert.equal(resolveExecutable('missing', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }), undefined);
    assert.equal(resolveExecutable('folder', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }), undefined);
    assert.deepEqual(
      resolveExecutable('mixedcase', { platform: 'win32', env: { Path: directory, PATHEXT: '.CMD' } }),
      { path: join(directory, 'MixedCase.CMD'), kind: 'shim' },
    );
    const posix = resolveExecutable('probe', { platform: 'linux', env: { PATH: directory } });
    assert.equal(posix?.kind, 'native');
    assert.equal(posix?.path.split(/[\\/]/).at(-1), 'probe');
    assert.deepEqual(splitSearchPath('/usr/local/bin:/usr/bin', 'linux'), ['/usr/local/bin', '/usr/bin']);
    assert.deepEqual(splitSearchPath('"C:\\Program Files\\tool";C:\\bin', 'win32'), ['C:\\Program Files\\tool', 'C:\\bin']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a .cmd shim refuses cmd.exe metacharacters and quotes spaces and ,;= delimiters', () => {
  assert.doesNotThrow(() => assertCmdSafeArguments(['run', 'lint', '--max-warnings', '0', 'a,b;c=d']));
  for (const argument of ['a&b', 'x|y', 'a<b', 'a>b', 'a^b', '%PATH%', 'a!b', 'a"b', 'a\nb']) {
    assert.throws(() => assertCmdSafeArguments([argument]), UnsafeShimArgumentsError);
  }
  assert.equal(quoteForCmd('plain'), 'plain');
  assert.equal(quoteForCmd('with space'), '"with space"');
  assert.equal(quoteForCmd('a,b'), '"a,b"');
  assert.equal(quoteForCmd('a;b'), '"a;b"');
  assert.equal(quoteForCmd('a=b'), '"a=b"');
});

test('a .cmd shim runs with spaces and ,;= delimiters in its path and argument', { timeout: 60_000 }, () => {
  const parent = scratch('anc-harness-cmd-');
  try {
    const directory = join(parent, 'probe with space');
    mkdirSync(directory, { recursive: true });
    const shim = join(directory, 'echo-probe.cmd');
    writeFileSync(shim, '@echo off\necho args=%*\n', 'utf8');

    const invocation = buildInvocation(
      { path: shim, kind: 'shim' },
      ['hello world', 'k=v,x;y'],
      { ComSpec: process.env['ComSpec'] ?? 'cmd.exe' },
      'win32',
    );
    assert.equal(invocation.verbatim, true);
    assert.deepEqual(invocation.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(invocation.args[3], `""${shim}" "hello world" "k=v,x;y""`);
    assert.deepEqual(
      buildInvocation({ path: 'node', kind: 'native' }, ['-e', '0'], {}, 'win32'),
      { file: 'node', args: ['-e', '0'], verbatim: false },
    );

    if (process.platform !== 'win32') return;
    const outcome = runCommandSync({ command: [shim, 'hello world', 'k=v,x;y'], cwd: parent, timeoutMs: 60_000 });
    assert.equal(outcome.status, 0, `the shim failed:\n${outcome.output}`);
    assert.match(outcome.output, /hello world/);
    assert.match(outcome.output, /k=v,x;y/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('the packaged smoke resolves Node rather than the harness interpreter', { timeout: 60_000 }, () => {
  const node = productNode();
  assert.match(basename(node).toLowerCase(), /^node(?:\.exe)?$/);
  const probe = runCommandSync({ command: [node, '--version'], cwd: ROOT, timeoutMs: 60_000 });
  assert.equal(probe.status, 0, `the resolved Node is not runnable:\n${probe.output}`);
  assert.match(probe.output.trim(), /^v\d+\.\d+\.\d+/);
  assert.throws(() => productNode({}), MissingExecutableError);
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
  const pending = runCommand({ command: [process.execPath, '-e', '0'], cwd: ROOT, timeoutMs: 60_000 });
  assert.equal(process.listenerCount('SIGINT'), sigint + 1);
  assert.equal(process.listenerCount('SIGTERM'), sigterm + 1);
  const outcome = await pending;
  assert.equal(outcome.status, 0, outcome.output);
  assert.equal(process.listenerCount('SIGINT'), sigint);
  assert.equal(process.listenerCount('SIGTERM'), sigterm);
});

test('runCommand enforces timeouts and preserves pre-timeout temp-file output', { timeout: 60_000 }, async () => {
  const outcome = await runCommand({
    command: [process.execPath, '-e', 'console.log("BEFORE_TIMEOUT"); await Bun.sleep(30000);'],
    cwd: ROOT,
    timeoutMs: 400,
  });
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.status, null);
  assert.match(outcome.output, /BEFORE_TIMEOUT/);
});

test('the eol check catches a CRLF index entry and tolerates an LF one', { timeout: 60_000 }, () => {
  const repository = scratch('anc-harness-eol-');
  try {
    const git = (args: string[]): void => {
      const outcome = runCommandSync({ command: ['git', ...args], cwd: repository, timeoutMs: 60_000 });
      assert.equal(outcome.status, 0, `git ${args.join(' ')} failed:\n${outcome.output}`);
    };
    git(['init', '-q']);
    writeFileSync(join(repository, '.gitattributes'), '* -text\n', 'utf8');
    writeFileSync(join(repository, 'crlf.txt'), 'first\r\nsecond\r\n', 'utf8');
    git(['add', '-A']);

    const failing = findLineEndingViolations(repository);
    assert.ok(failing.trackedFiles >= 2);
    assert.ok(failing.violations.some((violation) => violation.includes('crlf.txt')));

    writeFileSync(join(repository, 'crlf.txt'), 'first\nsecond\n', 'utf8');
    git(['add', '-A']);
    assert.deepEqual(findLineEndingViolations(repository).violations, []);
  } finally {
    rmSync(repository, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('lockfile-hygiene rejects corporate mirrors, sha1- hashes, and missing lockfiles', () => {
  const clean = scanLockfileHygiene(ROOT);
  assert.ok(clean.filesScanned >= 1);
  assert.deepEqual(clean.violations, []);

  const dir = scratch('anc-harness-lock-');
  try {
    assert.throws(() => scanLockfileHygiene(dir), /no committed lockfile/);
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      [
        'lockfileVersion: 9.0',
        '  tarball: https://contoso.visualstudio.com/npm/pkg.tgz',
        '  tarball: https://pkgs.dev.azure.com/org/pkg.tgz',
        '  tarball: https://dev.azure.com/org/pkg.tgz',
        '  tarball: https://packagefeedproxy.example/pkg.tgz',
        '  integrity: sha1-tbcaJaTRavokglkt36YvzMYLx9E=',
        '  integrity: sha512-valid==',
      ].join('\n'),
      'utf8',
    );
    const bad = scanLockfileHygiene(dir);
    assert.equal(bad.filesScanned, 1);
    assert.equal(bad.violations.length, 5, `expected 5 violations, got: ${bad.violations.join('; ')}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitleaks check fails closed on missing .gitleaks.toml and respects CI vs local when absent', async () => {
  const dir = scratch('anc-harness-gitleaks-');
  try {
    const missingCfg = await runRepoGitleaks(dir, { env: { PATH: '' } });
    assert.equal(missingCfg.status, 'FAIL');
    assert.match(missingCfg.detail, /\.gitleaks\.toml/);

    writeFileSync(join(dir, '.gitleaks.toml'), '[extend]\nuseDefault = true\n', 'utf8');
    const localMissingBin = await runRepoGitleaks(dir, { env: { PATH: '', Path: '' } });
    assert.equal(localMissingBin.status, 'SKIP');

    const ciMissingBin = await runRepoGitleaks(dir, { env: { CI: 'true', PATH: '', Path: '' } });
    assert.equal(ciMissingBin.status, 'FAIL');
    assert.match(ciMissingBin.detail, /CI=true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
