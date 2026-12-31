import { gzipSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';

import { GITLEAKS_VERSION, scanSecrets } from '../scripts/scan-secrets.ts';
import type { BuildFailure } from '../scripts/write-report.ts';
import { expectBuildFailure } from './support/cli.ts';
import { PAT_A, PAT_B } from './support/privacy-secrets.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST = join(ROOT, 'dist');
const INSTALLER = readFileSync(join(ROOT, '.github', 'scripts', 'install-gitleaks.ts'), 'utf8');
const ACTION = readFileSync(join(ROOT, 'action.yml'), 'utf8');
const WORKFLOW = readFileSync(join(ROOT, '.github', 'workflows', 'verify.yml'), 'utf8');
const BUILD_SITE = readFileSync(join(ROOT, 'scripts', 'build-site.ts'), 'utf8');
const SCRIPTS = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
}).scripts;

const scratch = useScratch('secret-scan-test-');
const failure = (action: () => void): BuildFailure => expectBuildFailure(action, 'expected secret scan to fail');

test('CI and the Action install the same checksum-pinned scanner before gated builds', () => {
  assert.ok(INSTALLER.includes(`VERSION = '${GITLEAKS_VERSION}'`));
  assert.equal((INSTALLER.match(/[a-f0-9]{64}/g) ?? []).length, 4, 'installer does not pin all 4 archive hashes');
  assert.ok(INSTALLER.indexOf('verifyChecksum(') < INSTALLER.indexOf('extractBinary('));
  const versionCheck = INSTALLER.lastIndexOf('probeVersion(binaryPath)');
  assert.ok(versionCheck >= 0 && versionCheck < INSTALLER.indexOf('appendFileSync(githubPath'));
  assert.ok(ACTION.indexOf('install-gitleaks.ts') < ACTION.indexOf('Build the site'));
  assert.ok(WORKFLOW.indexOf('install-gitleaks.ts') < WORKFLOW.indexOf('- run: pnpm run verify'));
  assert.ok(!ACTION.includes(GITLEAKS_VERSION), 'Action duplicates the scanner version');
  assert.ok(!WORKFLOW.includes(GITLEAKS_VERSION), 'workflow duplicates the scanner version');
});

// The release half (scan before promote) is behavioural, in
// `release-failure-preservation.test.ts`.
test('ordinary preview builds do not require Gitleaks, and `--scan-secrets` adds the scan before residue', () => {
  assert.ok(!(SCRIPTS['build'] ?? '').includes('scan-secrets'));
  assert.match(BUILD_SITE, /STEPS\.slice\(0, -1\), SECRET_STEP, STEPS\.at\(-1\)!/);
  // The lock spans every step, secret scan included.
  assert.match(BUILD_SITE, /const release = await lockDist\([^;]+\);\s*try \{\s*return runSteps\(includeSecrets\);\s*\} finally \{\s*release\(\)/);
});

test('the pinned scanner accepts a complete clean projection', () => {
  const root = scratch();
  writeFileSync(join(root, 'index.html'), '<h1>clean</h1>\n', 'utf8');
  assert.equal(scanSecrets(root), 1);
});

/**
 * One projection, every way a member could be set aside: raw with an allow
 * comment, gzip, an extensionless binary (file kind is not a skip decision), and
 * the opt-in agent files. A hostile configuration, ambient and in-tree, is
 * ignored.
 */
test('every planted secret fails by count, whatever the member is, without disclosure', () => {
  const root = scratch();
  const hostile = '[[rules]]\nid = "nothing"\ndescription = "matches nothing"\nregex = \'\'\'ZZQ_NEVER_MATCH\'\'\'\n';
  vi.stubEnv('GITLEAKS_CONFIG_TOML', hostile);
  try {
    writeTree(root, {
      'index.html': `token=${PAT_A} # gitleaks:allow\n`,
      '.gitleaks.toml': hostile,
      'pagefind/fragment.pf_fragment': gzipSync(`token=${PAT_B}`),
      'opaque-member': Buffer.concat([
        Buffer.from([0x00, 0xff, 0x10, 0x80]),
        Buffer.from(`token=${PAT_B}`),
        Buffer.from([0x00, 0x1a]),
      ]),
      'llms.txt': `- [Alpha](/notes/alpha.md): token=${PAT_A}\n`,
      'notes/alpha.md': `# Alpha\n\ntoken=${PAT_B}\n`,
    });

    const error = failure(() => scanSecrets(root));
    assert.equal(error.code, 'secret-scan-findings');
    assert.match(error.message, /secret scan found 5 findings/);
    assert.ok(!error.message.includes('index.html'));
    for (const secret of [PAT_A, PAT_B]) {
      assert.ok(!error.message.includes(secret), 'the public message carried a planted value');
      assert.ok(!error.detail.includes(secret), 'the private detail carried a planted value');
    }
    for (const member of [/index\.html/, /fragment\.pf_fragment\.inflated/, /opaque-member/, /llms\.txt/, /notes[\\/]+alpha\.md/]) {
      assert.match(error.detail, member, 'a planted member was not scanned');
    }
    assert.match(error.detail, /github-pat/);
  } finally {
    vi.unstubAllEnvs();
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

test('empty and unreadable compressed output cannot pass as clean', () => {
  const empty = scratch();
  const broken = scratch();
  assert.equal(failure(() => scanSecrets(empty)).code, 'secret-scan-input-empty');
  writeFileSync(join(broken, 'member.gz'), Buffer.from([0x1f, 0x8b, 0x00]));
  assert.equal(failure(() => scanSecrets(broken)).code, 'secret-scan-input-unreadable');
});
