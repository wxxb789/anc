import { gzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { GITLEAKS_VERSION, scanSecrets } from '../scripts/scan-secrets.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { CHECKS } from '../.harness/check.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST = join(ROOT, 'dist');
const INSTALLER = readFileSync(join(ROOT, '.github', 'scripts', 'install-gitleaks.ts'), 'utf8');
const ACTION = readFileSync(join(ROOT, 'action.yml'), 'utf8');
const WORKFLOW = readFileSync(join(ROOT, '.github', 'workflows', 'verify.yml'), 'utf8');
const BINARY = readFileSync(join(ROOT, 'bin', 'anc.mjs'), 'utf8');
const BUILD_SITE = readFileSync(join(ROOT, 'scripts', 'build-site.ts'), 'utf8');
const SCRIPTS = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
}).scripts;

function failure(action: () => void): BuildFailure {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof BuildFailure, 'secret scanner failure lost disclosure checking');
    return error;
  }
  assert.fail('expected secret scan to fail');
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'secret-scan-test-'));
}

test('CI and the Action install the same checksum-pinned scanner before gated builds', () => {
  assert.ok(INSTALLER.includes(`VERSION = '${GITLEAKS_VERSION}'`));
  assert.match(INSTALLER, /linux_x64\.tar\.gz/);
  assert.match(INSTALLER, /linux_arm64\.tar\.gz/);
  assert.match(INSTALLER, /windows_x64\.zip/);
  assert.match(INSTALLER, /windows_arm64\.zip/);
  assert.equal((INSTALLER.match(/[a-f0-9]{64}/g) ?? []).length, 4, 'installer does not pin all 4 archive hashes');
  assert.ok(INSTALLER.indexOf('verifyChecksum(') < INSTALLER.indexOf('extractBinary('));
  const versionCheck = INSTALLER.lastIndexOf('probeVersion(binaryPath)');
  assert.ok(versionCheck >= 0 && versionCheck < INSTALLER.indexOf('appendFileSync(githubPath'));
  assert.ok(ACTION.indexOf('install-gitleaks.ts') < ACTION.indexOf('Build the site'));
  assert.ok(WORKFLOW.indexOf('install-gitleaks.ts') < WORKFLOW.indexOf('- run: pnpm run verify'));
  assert.ok(!ACTION.includes(GITLEAKS_VERSION), 'Action duplicates the scanner version');
  assert.ok(!WORKFLOW.includes(GITLEAKS_VERSION), 'workflow duplicates the scanner version');
});

test('verify and release scan while ordinary preview builds do not require Gitleaks', () => {
  // The gate chain now lives in the harness registry, reached through the one
  // pointer `package.json` carries; the scan is still a registered check that
  // runs before the suite, and `build` still does not require the scanner.
  assert.equal(SCRIPTS['verify'], 'bun run .harness/check.ts');
  const scan = CHECKS.find((check) => check.id === 'scan-secrets');
  assert.deepEqual(scan?.command, ['node', 'scripts/build-site.ts', '--scan-secrets']);
  const ids = CHECKS.map((check) => check.id);
  assert.ok(ids.indexOf('scan-secrets') < ids.indexOf('test'), 'the suite runs before the secret scan');
  assert.ok(!(SCRIPTS['build'] ?? '').includes('scan-secrets'));
  assert.match(BUILD_SITE, /STEPS\.slice\(0, -1\), SECRET_STEP, STEPS\.at\(-1\)!/);
  assert.match(BUILD_SITE, /const release = await lockDist\([^;]+\);\s*try \{\s*return runSteps\(includeSecrets\);\s*\} finally \{\s*release\(\)/);
  assert.match(BINARY, /if \(release\) \{[\s\S]*?scanSecrets\(staging\)/);
  assert.ok(
    BINARY.indexOf('scanSecrets(staging)') < BINARY.indexOf('promote(staging, outDirectory)'),
    'the secret scan does not run before the output is promoted',
  );
});

test('the pinned scanner accepts a complete clean projection', () => {
  const root = scratch();
  try {
    writeFileSync(join(root, 'index.html'), '<h1>clean</h1>\n', 'utf8');
    assert.equal(scanSecrets(root), 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('raw, gzip-inflated, and allow-commented secrets fail by count without secret disclosure', () => {
  const root = scratch();
  const first = 'ghp_4fJ9xQ2mN7vL5sT8yR1cW6kP3dH0bA9eZ7uC';
  const second = 'ghp_8nR2vD6yK1mQ5sT9xF4cH7bL0pW3aE6jU2zG';
  const previousConfig = process.env['GITLEAKS_CONFIG_TOML'];
  process.env['GITLEAKS_CONFIG_TOML'] =
    '[[rules]]\nid = "nothing"\ndescription = "matches nothing"\nregex = \'\'\'ZZQ_NEVER_MATCH\'\'\'\n';
  try {
    writeFileSync(join(root, 'index.html'), 'token=' + first + ' # gitleaks:allow\n', 'utf8');
    writeFileSync(
      join(root, '.gitleaks.toml'),
      '[[rules]]\nid = "nothing"\ndescription = "matches nothing"\nregex = \'\'\'ZZQ_NEVER_MATCH\'\'\'\n',
      'utf8',
    );
    mkdirSync(join(root, 'pagefind'));
    writeFileSync(join(root, 'pagefind', 'fragment.pf_fragment'), gzipSync('token=' + second));

    const error = failure(() => scanSecrets(root));
    assert.equal(error.code, 'secret-scan-findings');
    assert.match(error.message, /secret scan found 2 findings/);
    assert.ok(!error.message.includes('index.html'));
    assert.ok(!error.message.includes(first));
    assert.ok(!error.detail.includes(first));
    assert.ok(!error.detail.includes(second));
    assert.match(error.detail, /index\.html/);
    assert.match(error.detail, /fragment\.pf_fragment\.inflated/);
    assert.match(error.detail, /github-pat/);
  } finally {
    if (previousConfig === undefined) delete process.env['GITLEAKS_CONFIG_TOML'];
    else process.env['GITLEAKS_CONFIG_TOML'] = previousConfig;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('missing and mismatched scanner versions fail before scanning', () => {
  const missing = failure(() => scanSecrets(DIST, { executable: 'gitleaks-does-not-exist' }));
  assert.equal(missing.code, 'secret-scanner-unavailable');
  assert.ok(!missing.message.includes('gitleaks-does-not-exist'));

  const mismatch = failure(() => scanSecrets(DIST, { expectedVersion: '0.0.0-test' }));
  assert.equal(mismatch.code, 'secret-scanner-unavailable');
  assert.match(mismatch.message, /Gitleaks 0\.0\.0-test/);
  assert.ok(!mismatch.detail.includes(GITLEAKS_VERSION));
  assert.match(mismatch.detail, /stdoutBytes/);
});

/**
 * Extension or file kind is not a skip decision.
 *
 * The residue scanner has an explicit unclassified-file branch and reports such
 * a file unscanned; the secret projection instead copies every regular file as
 * bytes, so there is no classification step that could set an unknown binary
 * aside. This fixture makes that a measured property: an extensionless member
 * with a non-text prefix carries a credential, and the scan must find it. If
 * the projection ever grows an extension or magic-number allowlist, this gate
 * is the one that fails.
 */
test('a secret inside an extensionless binary member is scanned, not skipped', () => {
  const root = scratch();
  const planted = 'ghp_8nR2vD6yK1mQ5sT9xF4cH7bL0pW3aE6jU2zG';
  try {
    writeFileSync(join(root, 'index.html'), '<h1>clean</h1>\n', 'utf8');
    writeFileSync(
      join(root, 'opaque-member'),
      Buffer.concat([
        Buffer.from([0x00, 0xff, 0x10, 0x80]),
        Buffer.from('token=' + planted),
        Buffer.from([0x00, 0x1a]),
      ]),
    );
    const error = failure(() => scanSecrets(root));
    assert.equal(error.code, 'secret-scan-findings');
    assert.match(error.message, /secret scan found 1 finding/);
    assert.ok(!error.message.includes(planted), 'the public message carried the planted value');
    assert.ok(!(error.detail ?? '').includes(planted), 'the private detail carried the planted value');
    assert.match(error.detail ?? '', /opaque-member/, 'the finding did not name the binary member');
    assert.match(error.detail ?? '', /github-pat/, 'the finding did not reach the PAT rule');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('empty and unreadable compressed output cannot pass as clean', () => {
  const empty = scratch();
  const broken = scratch();
  try {
    assert.equal(failure(() => scanSecrets(empty)).code, 'secret-scan-input-empty');
    writeFileSync(join(broken, 'member.gz'), Buffer.from([0x1f, 0x8b, 0x00]));
    assert.equal(failure(() => scanSecrets(broken)).code, 'secret-scan-input-unreadable');
  } finally {
    rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(broken, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
