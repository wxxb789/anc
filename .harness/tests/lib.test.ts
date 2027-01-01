/**
 * Self-tests for `.harness/lib/` (process resolution, cmd.exe shim quoting,
 * temp-file timeout/tree-kill, EOL scanning, lockfile hygiene, and gitleaks).
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findLineEndingViolations } from '../lib/eol.ts';
import { runRepoGitleaks, stageRepoFilesForGitleaks } from '../lib/gitleaks.ts';
import { countLines, findSourceLocViolations, isExcludedSourcePath, MAX_SOURCE_LOC } from '../lib/loc.ts';
import { scanLockfileHygiene } from '../lib/lockfile.ts';
import {
  assertCmdSafeArguments,
  boundedLines,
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

/** Run `body` in a fresh temporary directory and remove it, retrying while Windows holds a handle. */
async function withScratch(prefix: string, body: (directory: string) => unknown): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const outcome = await runCommand({ command: ['git', ...args], cwd, timeoutMs: 60_000 });
  assert.equal(outcome.status, 0, `git ${args.join(' ')} failed:\n${outcome.output}`);
}

function write(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text, 'utf8');
  }
}

test('a Windows check resolves PATHEXT shims instead of a bare name or a guessed .exe', () =>
  withScratch('anc-harness-path-', (directory) => {
    write(directory, { probe: '', 'probe.cmd': '', 'tool.exe': '', 'tool.cmd': '', 'MixedCase.CMD': '' });
    chmodSync(join(directory, 'probe'), 0o755);
    mkdirSync(join(directory, 'folder.cmd'));

    const win32 = (name: string, env: NodeJS.ProcessEnv = { Path: directory, PATHEXT: '.CMD' }) =>
      resolveExecutable(name, { platform: 'win32', env });
    const shim = (file: string) => ({ path: join(directory, file), kind: 'shim' });

    assert.deepEqual(win32('probe', { Path: directory, PATHEXT: '.EXE;.CMD' }), shim('probe.cmd'));
    assert.deepEqual(win32('tool', { Path: directory, PATHEXT: '.EXE;.CMD' }), {
      path: join(directory, 'tool.exe'),
      kind: 'native',
    });
    assert.deepEqual(win32('probe', { path: directory, pathext: '.CMD' }), shim('probe.cmd'));
    assert.deepEqual(win32('probe', { Path: `"${directory}"`, PATHEXT: '.CMD' }), shim('probe.cmd'));
    assert.deepEqual(win32('mixedcase'), shim('MixedCase.CMD'));
    for (const absent of ['missing', 'folder']) assert.equal(win32(absent), undefined, absent);
    const posix = resolveExecutable('probe', { platform: 'linux', env: { PATH: directory } });
    assert.equal(posix?.kind, 'native');
    assert.equal(posix?.path.split(/[\\/]/).at(-1), 'probe');
    assert.deepEqual(splitSearchPath('/usr/local/bin:/usr/bin', 'linux'), ['/usr/local/bin', '/usr/bin']);
    assert.deepEqual(splitSearchPath('"C:\\Program Files\\tool";C:\\bin', 'win32'), ['C:\\Program Files\\tool', 'C:\\bin']);
  }));

test('a .cmd shim refuses cmd.exe metacharacters and quotes spaces and ,;= delimiters', () => {
  assert.doesNotThrow(() => assertCmdSafeArguments(['run', 'lint', '--max-warnings', '0', 'a,b;c=d']));
  for (const argument of ['a&b', 'x|y', 'a<b', 'a>b', 'a^b', '%PATH%', 'a!b', 'a"b', 'a\nb', 'a\rb', 'a\0b']) {
    assert.throws(() => assertCmdSafeArguments([argument]), UnsafeShimArgumentsError);
    assert.throws(
      () => buildInvocation({ path: `C:\\dir\\${argument}\\tool.cmd`, kind: 'shim' }, ['ok'], {}, 'win32'),
      UnsafeShimArgumentsError,
    );
  }
  for (const [argument, quoted] of [
    ['plain', 'plain'],
    ['', '""'],
    ['with space', '"with space"'],
    ['a,b', '"a,b"'],
    ['a;b', '"a;b"'],
    ['a=b', '"a=b"'],
  ] as const) {
    assert.equal(quoteForCmd(argument), quoted, JSON.stringify(argument));
  }

  const emptyArgInvocation = buildInvocation(
    { path: 'C:\\tools\\tool.cmd', kind: 'shim' },
    ['', 'plain'],
    { ComSpec: 'cmd.exe' },
    'win32',
  );
  assert.equal(emptyArgInvocation.args[3], '"C:\\tools\\tool.cmd "" plain"');
});

test('a .cmd shim runs with spaces and ,;= delimiters in its path and argument', { timeout: 60_000 }, () =>
  withScratch('anc-harness-cmd-', (parent) => {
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
  }));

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

test('the eol check catches a CRLF index entry, tolerates LF, and fails closed on truncation', { timeout: 60_000 }, () =>
  withScratch('anc-harness-eol-', async (repository) => {
    await git(repository, 'init', '-q');
    write(repository, { '.gitattributes': '* -text\n', 'crlf.txt': 'first\r\nsecond\r\n' });
    await git(repository, 'add', '-A');

    const failing = await findLineEndingViolations(repository);
    assert.ok(failing.trackedFiles >= 2);
    assert.ok(failing.violations.some((violation) => violation.includes('crlf.txt')));

    await assert.rejects(() => findLineEndingViolations(repository, { maxOutputBytes: 10 }), /truncated/i);

    write(repository, { 'crlf.txt': 'first\nsecond\n' });
    await git(repository, 'add', '-A');
    assert.deepEqual((await findLineEndingViolations(repository)).violations, []);
  }));

test('lockfile-hygiene rejects corporate mirrors, sha1- hashes, non-npmjs tarballs, and missing lockfiles', () =>
  withScratch('anc-harness-lock-', (dir) => {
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
    for (const refused of [
      'visualstudio.com',
      'pkgs.dev.azure.com',
      '(dev.azure.com)',
      'packagefeedproxy',
      'ms-feed',
      'sha1-',
      'evil.example/foo.tgz',
      'evil.example/bar.tgz',
      'evil.example.org/pkg.tgz',
      'mirror.example.net/multiline.tgz',
    ]) {
      assert.ok(bad.violations.some((v) => v.includes(refused)), `${refused} was not reported`);
    }
    for (const allowed of ['ok-block-1.0.0.tgz', 'ok-flow-1.0.0.tgz', '/multiline-ok/-/ok-1.0.0.tgz']) {
      assert.ok(!bad.violations.some((v) => v.includes(allowed)), `${allowed} was reported`);
    }

    // Invalid YAML must fail closed rather than silently skipping tarball inspection.
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'packages:\n  bad: [unterminated\n', 'utf8');
    assert.throws(() => scanLockfileHygiene(dir), /failed to parse pnpm-lock\.yaml/);
  }));

test('gitleaks check stages git ls-files, skips gitignored secrets, fails on 0 files/escaping symlinks, and redacts findings', { timeout: 60_000 }, () =>
  withScratch('anc-harness-gitleaks-', (dir) => withScratch('anc-harness-outside-', (outside) => withScratch('anc-harness-stage-', async (stage) => {
    const missingCfg = await runRepoGitleaks(dir, { env: { PATH: '' } });
    assert.equal(missingCfg.status, 'FAIL');
    assert.match(missingCfg.detail, /\.gitleaks\.toml/);

    writeFileSync(join(dir, '.gitleaks.toml'), '[extend]\nuseDefault = true\n', 'utf8');
    const localMissingBin = await runRepoGitleaks(dir, { env: { PATH: '', Path: '' } });
    assert.equal(localMissingBin.status, 'SKIP');

    const ciMissingBin = await runRepoGitleaks(dir, { env: { CI: 'true', PATH: '', Path: '' } });
    assert.equal(ciMissingBin.status, 'FAIL');
    assert.match(ciMissingBin.detail, /CI=true/);

    await git(dir, 'init', '-q');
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
      await withScratch('anc-harness-stage-esc-', async (escStage) => {
        const escaped = await stageRepoFilesForGitleaks(dir, escStage);
        assert.ok(escaped.escapedSymlinks.includes('escape-link.txt'));
      });
      rmSync(join(dir, 'escape-link.txt'), { force: true });
    }

    if (resolveExecutable('gitleaks') !== undefined) {
      const cleanOutcome = await runRepoGitleaks(dir);
      assert.equal(cleanOutcome.status, 'PASS', cleanOutcome.output ?? cleanOutcome.detail);

      // Empty repo (0 tracked/unignored files) must fail closed.
      await withScratch('anc-harness-gitleaks-empty-', async (emptyRepo) => {
        await git(emptyRepo, 'init', '-q');
        write(emptyRepo, { '.gitleaks.toml': '[extend]\nuseDefault = true\n', '.gitignore': '*\n' });
        const emptyOutcome = await runRepoGitleaks(emptyRepo);
        assert.equal(emptyOutcome.status, 'FAIL');
        assert.match(emptyOutcome.detail, /0 files/);
      });

      // Tracked leak must fail with redacted diagnostics naming rule & file, never the secret.
      writeFileSync(join(dir, 'leaked.txt'), `token=${secret}\n`, 'utf8');
      const leakOutcome = await runRepoGitleaks(dir);
      assert.equal(leakOutcome.status, 'FAIL');
      assert.ok((leakOutcome.output ?? '').includes('github-pat'), `expected redacted rule output, got: ${leakOutcome.output}`);
      assert.ok((leakOutcome.output ?? '').includes('leaked.txt'), `expected filename in output, got: ${leakOutcome.output}`);
      assert.ok(!(leakOutcome.output ?? '').includes(secret), 'secret leaked into diagnostics');
    }
  }))));

test('install-gitleaks.ts resolves targets, checks SHA-256, probes safely, and uses System32 tar.exe on Windows', () => {
  for (const [platform, arch, suffix] of [
    ['linux', 'x64', 'linux_x64.tar.gz'],
    ['linux', 'arm64', 'linux_arm64.tar.gz'],
    ['win32', 'x64', 'windows_x64.zip'],
    ['win32', 'arm64', 'windows_arm64.zip'],
  ] as const) {
    assert.equal(resolveTarget(platform, arch).archive, `gitleaks_8.30.1_${suffix}`);
  }
  assert.throws(() => resolveTarget('freebsd', 'x64'), /does not support/);

  assert.equal(tarExecutable('linux', {}), 'tar');
  assert.equal(tarExecutable('win32', { SystemRoot: 'C:\\Windows' }), join('C:\\Windows', 'System32', 'tar.exe'));
  assert.equal(probeVersion(join(ROOT, 'definitely-missing-gitleaks-bin')), undefined);

  return withScratch('anc-harness-gl-inst-', (dir) => {
    const file = join(dir, 'payload.bin');
    writeFileSync(file, 'abc', 'utf8');
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    assert.doesNotThrow(() => verifyChecksum(file, expected));
    assert.throws(() => verifyChecksum(file, '0'.repeat(64)), /checksum mismatch/);
  });
});

test('source-loc fails on >1,000 LOC hand-written files and skips generated/excluded files', { timeout: 60_000 }, async () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(isExcludedSourcePath('src/app.ts'), false);
  assert.equal(isExcludedSourcePath('dist/bundle.js'), true);
  assert.equal(isExcludedSourcePath('example/demo.ts'), true);
  assert.equal(isExcludedSourcePath('src/types.generated.ts'), true);
  assert.equal(isExcludedSourcePath('pnpm-lock.yaml'), true);

  await withScratch('anc-harness-loc-', async (repository) => {
    await git(repository, 'init', '-q');

    const overLimit = `${'const x = 1;\n'.repeat(MAX_SOURCE_LOC + 1)}`;
    const atLimit = `${'const x = 1;\n'.repeat(MAX_SOURCE_LOC)}`;
    const generatedWithHeader = `// @generated by tool\n${overLimit}`;

    write(repository, {
      'src/ok.ts': atLimit,
      'src/gen.generated.ts': overLimit,
      'src/header-gen.ts': generatedWithHeader,
      'dist/bundle.js': overLimit,
      'example/demo.ts': overLimit,
      'pnpm-lock.yaml': overLimit,
    });
    await git(repository, 'add', '-A');

    const passing = await findSourceLocViolations(repository);
    assert.equal(passing.filesScanned, 1);
    assert.deepEqual(passing.violations, []);

    write(repository, { 'src/oversized.ts': overLimit });
    await git(repository, 'add', '-A');

    const failing = await findSourceLocViolations(repository);
    assert.equal(failing.filesScanned, 2);
    assert.equal(failing.violations.length, 1);
    assert.ok(failing.violations[0]!.includes('src/oversized.ts'));
    assert.ok(failing.violations[0]!.includes(`${MAX_SOURCE_LOC + 1} lines`));

    await assert.rejects(
      () => findSourceLocViolations(repository, { maxOutputBytes: 10 }),
      /truncated/i,
    );
  });
});

/** Each row: the output's line count, and the numbered lines the report keeps (`null` for the elision marker). */
const BOUNDED: readonly (readonly [number, readonly (number | null)[]])[] = [
  [3, [1, 2, 3]],
  [46, Array.from({ length: 46 }, (_, index) => index + 1)],
  [47, [1, 2, 3, 4, 5, 6, null, ...Array.from({ length: 40 }, (_, index) => index + 8)]],
];

for (const [count, kept] of BOUNDED) {
  test(`a failing check of ${count} lines keeps its first and last lines`, () => {
    const output = Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\r\n');
    const elided = count - kept.filter((line) => line !== null).length;
    assert.deepEqual(
      boundedLines(`${output}\n\n`),
      kept.map((line) => (line === null ? `... ${elided} more lines` : `line ${line}`)),
    );
  });
}
