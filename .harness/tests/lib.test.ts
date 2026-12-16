/**
 * Self-tests for `.harness/lib/` (process resolution, cmd.exe shim quoting,
 * temp-file timeout/tree-kill, EOL scanning, lockfile hygiene, and gitleaks).
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findLineEndingViolations } from '../lib/eol.ts';
import { runRepoGitleaks, stageRepoFilesForGitleaks } from '../lib/gitleaks.ts';
import { countLines, findSourceLocViolations, isExcludedSourcePath, MAX_SOURCE_LOC } from '../lib/loc.ts';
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
import {
  probeVersion,
  resolveTarget,
  tarExecutable,
  verifyChecksum,
} from '../../.github/scripts/install-gitleaks.ts';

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
  for (const argument of ['a&b', 'x|y', 'a<b', 'a>b', 'a^b', '%PATH%', 'a!b', 'a"b', 'a\nb', 'a\rb', 'a\0b']) {
    assert.throws(() => assertCmdSafeArguments([argument]), UnsafeShimArgumentsError);
    assert.throws(
      () => buildInvocation({ path: `C:\\dir\\${argument}\\tool.cmd`, kind: 'shim' }, ['ok'], {}, 'win32'),
      UnsafeShimArgumentsError,
    );
  }
  assert.equal(quoteForCmd('plain'), 'plain');
  assert.equal(quoteForCmd(''), '""');
  assert.equal(quoteForCmd('with space'), '"with space"');
  assert.equal(quoteForCmd('a,b'), '"a,b"');
  assert.equal(quoteForCmd('a;b'), '"a;b"');
  assert.equal(quoteForCmd('a=b'), '"a=b"');

  const emptyArgInvocation = buildInvocation(
    { path: 'C:\\tools\\tool.cmd', kind: 'shim' },
    ['', 'plain'],
    { ComSpec: 'cmd.exe' },
    'win32',
  );
  assert.equal(emptyArgInvocation.args[3], '"C:\\tools\\tool.cmd "" plain"');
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
  assert.equal(outcome.truncated, false);
});

test('runCommand reports truncation and preserves full output when maxOutputBytes is Infinity', { timeout: 60_000 }, async () => {
  const script = 'process.stdout.write("HEAD\\n" + "x".repeat(4096) + "\\nTAIL\\n");';
  const capped = await runCommand({
    command: [process.execPath, '-e', script],
    cwd: ROOT,
    timeoutMs: 30_000,
    maxOutputBytes: 256,
  });
  assert.equal(capped.status, 0);
  assert.equal(capped.truncated, true);
  assert.match(capped.output, /TAIL/);
  assert.ok(!capped.output.includes('HEAD'));

  const full = await runCommand({
    command: [process.execPath, '-e', script],
    cwd: ROOT,
    timeoutMs: 30_000,
    maxOutputBytes: Number.POSITIVE_INFINITY,
  });
  assert.equal(full.status, 0);
  assert.equal(full.truncated, false);
  assert.match(full.output, /^HEAD\n/);
  assert.match(full.output, /\nTAIL\n$/);
});

test('the eol check catches a CRLF index entry, tolerates LF, and fails closed on truncation', { timeout: 60_000 }, async () => {
  const repository = scratch('anc-harness-eol-');
  try {
    const git = async (args: string[]): Promise<void> => {
      const outcome = await runCommand({ command: ['git', ...args], cwd: repository, timeoutMs: 60_000 });
      assert.equal(outcome.status, 0, `git ${args.join(' ')} failed:\n${outcome.output}`);
    };
    await git(['init', '-q']);
    writeFileSync(join(repository, '.gitattributes'), '* -text\n', 'utf8');
    writeFileSync(join(repository, 'crlf.txt'), 'first\r\nsecond\r\n', 'utf8');
    await git(['add', '-A']);

    const failing = await findLineEndingViolations(repository);
    assert.ok(failing.trackedFiles >= 2);
    assert.ok(failing.violations.some((violation) => violation.includes('crlf.txt')));

    await assert.rejects(
      () => findLineEndingViolations(repository, { maxOutputBytes: 10 }),
      /truncated/i,
    );

    writeFileSync(join(repository, 'crlf.txt'), 'first\nsecond\n', 'utf8');
    await git(['add', '-A']);
    assert.deepEqual((await findLineEndingViolations(repository)).violations, []);
  } finally {
    rmSync(repository, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('lockfile-hygiene rejects corporate mirrors, sha1- hashes, non-npmjs tarballs, and missing lockfiles', () => {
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
        'packages:',
        '  ok-block@1.0.0:',
        '    resolution:',
        '      integrity: sha512-valid==',
        '      tarball: https://registry.npmjs.org/ok-block/-/ok-block-1.0.0.tgz',
        '  ok-flow@1.0.0:',
        '    resolution: {integrity: sha512-ok, tarball: https://registry.npmjs.org/ok-flow/-/ok-flow-1.0.0.tgz}',
        '  ok-multiline@1.0.0:',
        '    resolution:',
        '      tarball: >-',
        '        https://registry.npmjs.org/multiline-ok/-/ok-1.0.0.tgz',
        '  corp-vs@1.0.0:',
        '    resolution: {integrity: sha1-tbcaJaTRavokglkt36YvzMYLx9E=, tarball: https://contoso.visualstudio.com/npm/pkg.tgz}',
        '  corp-pkgs@1.0.0:',
        '    resolution: {tarball: https://pkgs.dev.azure.com/org/pkg.tgz}',
        '  corp-dev@1.0.0:',
        '    resolution: {tarball: https://dev.azure.com/org/pkg.tgz}',
        '  corp-proxy@1.0.0:',
        '    resolution: {tarball: https://packagefeedproxy.example/pkg.tgz}',
        '  corp-ms-feed@1.0.0:',
        '    resolution: {tarball: https://ms-feed.example.com/pkg.tgz}',
        '  evil-flow-1@1.0.0:',
        '    resolution: {integrity: sha512-abc, tarball: https://evil.example/foo.tgz}',
        '  evil-flow-2@1.0.0:',
        '    resolution: {tarball: https://evil.example/bar.tgz}',
        '  evil-block@1.0.0:',
        '    resolution:',
        '      tarball: https://evil.example.org/pkg.tgz',
        '  evil-multiline@1.0.0:',
        '    resolution:',
        '      tarball: >-',
        '        https://mirror.example.net/multiline.tgz',
      ].join('\n'),
      'utf8',
    );
    const bad = scanLockfileHygiene(dir);
    assert.equal(bad.filesScanned, 1);
    assert.ok(bad.violations.some((v) => v.includes('visualstudio.com')));
    assert.ok(bad.violations.some((v) => v.includes('pkgs.dev.azure.com')));
    assert.ok(bad.violations.some((v) => v.includes('(dev.azure.com)')));
    assert.ok(bad.violations.some((v) => v.includes('packagefeedproxy')));
    assert.ok(bad.violations.some((v) => v.includes('ms-feed')));
    assert.ok(bad.violations.some((v) => v.includes('sha1-')));
    assert.ok(bad.violations.some((v) => v.includes('evil.example/foo.tgz')));
    assert.ok(bad.violations.some((v) => v.includes('evil.example/bar.tgz')));
    assert.ok(bad.violations.some((v) => v.includes('evil.example.org/pkg.tgz')));
    assert.ok(bad.violations.some((v) => v.includes('mirror.example.net/multiline.tgz')));
    assert.ok(!bad.violations.some((v) => v.includes('ok-block-1.0.0.tgz')));
    assert.ok(!bad.violations.some((v) => v.includes('ok-flow-1.0.0.tgz')));
    assert.ok(!bad.violations.some((v) => v.includes('/multiline-ok/-/ok-1.0.0.tgz')));

    // Invalid YAML must fail closed rather than silently skipping tarball inspection.
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'packages:\n  bad: [unterminated\n', 'utf8');
    assert.throws(() => scanLockfileHygiene(dir), /failed to parse pnpm-lock\.yaml/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitleaks check stages git ls-files, skips gitignored secrets, fails on 0 files/escaping symlinks, and redacts findings', { timeout: 60_000 }, async () => {
  const dir = scratch('anc-harness-gitleaks-');
  const outside = scratch('anc-harness-outside-');
  const stage = scratch('anc-harness-stage-');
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

    const git = async (args: string[]): Promise<void> => {
      const res = await runCommand({ command: ['git', ...args], cwd: dir, timeoutMs: 30_000 });
      assert.equal(res.status, 0, res.output);
    };
    await git(['init', '-q']);
    writeFileSync(join(dir, '.gitignore'), 'ignored-secret.txt\n', 'utf8');
    const secret = 'ghp_4fJ9xQ2mN7vL5sT8yR1cW6kP3dH0bA9eZ7uC';
    writeFileSync(join(dir, 'ignored-secret.txt'), `token=${secret}\n`, 'utf8');
    writeFileSync(join(dir, 'clean.txt'), 'hello world\n', 'utf8');
    writeFileSync(join(dir, '..dotdot-in-root.txt'), 'not an escape\n', 'utf8');

    const staged = await stageRepoFilesForGitleaks(dir, stage);
    assert.ok(staged.stagedCount >= 3);
    assert.deepEqual(staged.escapedSymlinks, []);
    assert.ok(existsSync(join(stage, 'clean.txt')));
    assert.ok(existsSync(join(stage, '..dotdot-in-root.txt')));
    assert.ok(!existsSync(join(stage, 'ignored-secret.txt')));

    // Escaping symlink detection (skip assertion only if OS denies symlink creation without privilege).
    writeFileSync(join(outside, 'external.txt'), 'outside\n', 'utf8');
    let symlinkCreated = false;
    try {
      symlinkSync(join(outside, 'external.txt'), join(dir, 'escape-link.txt'));
      symlinkCreated = true;
    } catch { /* Windows without Developer Mode */ }
    if (symlinkCreated) {
      const escStage = scratch('anc-harness-stage-esc-');
      try {
        const escaped = await stageRepoFilesForGitleaks(dir, escStage);
        assert.ok(escaped.escapedSymlinks.includes('escape-link.txt'));
      } finally {
        rmSync(escStage, { recursive: true, force: true });
      }
      rmSync(join(dir, 'escape-link.txt'), { force: true });
    }

    if (resolveExecutable('gitleaks') !== undefined) {
      const cleanOutcome = await runRepoGitleaks(dir);
      assert.equal(cleanOutcome.status, 'PASS', cleanOutcome.output ?? cleanOutcome.detail);

      // Empty repo (0 tracked/unignored files) must fail closed.
      const emptyRepo = scratch('anc-harness-gitleaks-empty-');
      try {
        const initEmpty = await runCommand({ command: ['git', 'init', '-q'], cwd: emptyRepo, timeoutMs: 30_000 });
        assert.equal(initEmpty.status, 0);
        writeFileSync(join(emptyRepo, '.gitleaks.toml'), '[extend]\nuseDefault = true\n', 'utf8');
        writeFileSync(join(emptyRepo, '.gitignore'), '*\n', 'utf8');
        const emptyOutcome = await runRepoGitleaks(emptyRepo);
        assert.equal(emptyOutcome.status, 'FAIL');
        assert.match(emptyOutcome.detail, /0 files/);
      } finally {
        rmSync(emptyRepo, { recursive: true, force: true });
      }

      // Tracked leak must fail with redacted diagnostics naming rule & file, never the secret.
      writeFileSync(join(dir, 'leaked.txt'), `token=${secret}\n`, 'utf8');
      const leakOutcome = await runRepoGitleaks(dir);
      assert.equal(leakOutcome.status, 'FAIL');
      assert.ok((leakOutcome.output ?? '').includes('github-pat'), `expected redacted rule output, got: ${leakOutcome.output}`);
      assert.ok((leakOutcome.output ?? '').includes('leaked.txt'), `expected filename in output, got: ${leakOutcome.output}`);
      assert.ok(!(leakOutcome.output ?? '').includes(secret), 'secret leaked into diagnostics');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  }
});

test('install-gitleaks.ts resolves targets, checks SHA-256, probes safely, and uses System32 tar.exe on Windows', () => {
  assert.equal(resolveTarget('linux', 'x64').archive, 'gitleaks_8.30.1_linux_x64.tar.gz');
  assert.equal(resolveTarget('linux', 'arm64').archive, 'gitleaks_8.30.1_linux_arm64.tar.gz');
  assert.equal(resolveTarget('win32', 'x64').archive, 'gitleaks_8.30.1_windows_x64.zip');
  assert.throws(() => resolveTarget('freebsd', 'x64'), /does not support/);

  assert.equal(tarExecutable('linux', {}), 'tar');
  assert.equal(tarExecutable('win32', { SystemRoot: 'C:\\Windows' }), join('C:\\Windows', 'System32', 'tar.exe'));
  assert.equal(probeVersion(join(ROOT, 'definitely-missing-gitleaks-bin')), undefined);

  const dir = scratch('anc-harness-gl-inst-');
  try {
    const file = join(dir, 'payload.bin');
    writeFileSync(file, 'abc', 'utf8');
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    assert.doesNotThrow(() => verifyChecksum(file, expected));
    assert.throws(() => verifyChecksum(file, '0'.repeat(64)), /checksum mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source-loc fails on >1,000 LOC hand-written files and skips generated/excluded files', { timeout: 60_000 }, async () => {
  const cleanRepo = await findSourceLocViolations(ROOT);
  assert.ok(cleanRepo.filesScanned > 0);
  assert.deepEqual(cleanRepo.violations, []);

  assert.equal(countLines(''), 0);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(isExcludedSourcePath('src/app.ts'), false);
  assert.equal(isExcludedSourcePath('dist/bundle.js'), true);
  assert.equal(isExcludedSourcePath('example/demo.ts'), true);
  assert.equal(isExcludedSourcePath('src/types.generated.ts'), true);
  assert.equal(isExcludedSourcePath('pnpm-lock.yaml'), true);

  const repository = scratch('anc-harness-loc-');
  try {
    const git = async (args: string[]): Promise<void> => {
      const outcome = await runCommand({ command: ['git', ...args], cwd: repository, timeoutMs: 60_000 });
      assert.equal(outcome.status, 0, `git ${args.join(' ')} failed:\n${outcome.output}`);
    };
    await git(['init', '-q']);
    mkdirSync(join(repository, 'src'), { recursive: true });
    mkdirSync(join(repository, 'dist'), { recursive: true });
    mkdirSync(join(repository, 'example'), { recursive: true });

    const overLimit = `${'const x = 1;\n'.repeat(MAX_SOURCE_LOC + 1)}`;
    const atLimit = `${'const x = 1;\n'.repeat(MAX_SOURCE_LOC)}`;
    const generatedWithHeader = `// @generated by tool\n${overLimit}`;

    writeFileSync(join(repository, 'src', 'ok.ts'), atLimit, 'utf8');
    writeFileSync(join(repository, 'src', 'gen.generated.ts'), overLimit, 'utf8');
    writeFileSync(join(repository, 'src', 'header-gen.ts'), generatedWithHeader, 'utf8');
    writeFileSync(join(repository, 'dist', 'bundle.js'), overLimit, 'utf8');
    writeFileSync(join(repository, 'example', 'demo.ts'), overLimit, 'utf8');
    writeFileSync(join(repository, 'pnpm-lock.yaml'), overLimit, 'utf8');
    await git(['add', '-A']);

    const passing = await findSourceLocViolations(repository);
    assert.equal(passing.filesScanned, 1);
    assert.deepEqual(passing.violations, []);

    writeFileSync(join(repository, 'src', 'oversized.ts'), overLimit, 'utf8');
    await git(['add', '-A']);

    const failing = await findSourceLocViolations(repository);
    assert.equal(failing.filesScanned, 2);
    assert.equal(failing.violations.length, 1);
    assert.ok(failing.violations[0]!.includes('src/oversized.ts'));
    assert.ok(failing.violations[0]!.includes(`${MAX_SOURCE_LOC + 1} lines`));

    await assert.rejects(
      () => findSourceLocViolations(repository, { maxOutputBytes: 10 }),
      /truncated/i,
    );
  } finally {
    rmSync(repository, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
