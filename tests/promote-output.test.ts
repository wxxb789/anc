/**
 * Atomic promotion of a qualified build into `--out`.
 *
 * The property is about interruption: a copy that fails or a swap that fails
 * must leave the last valid site byte-identical, and must not leave a partial
 * directory where `preview` would find a plausible output. The copy and swap are
 * operations with defaults, so each failure is injected at the point it happens
 * rather than inferred from a code path.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { promote } from '../scripts/promote-output.ts';

interface Workspace {
  root: string;
  staging: string;
  out: string;
}

function workspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'promote-output-'));
  const staging = join(root, 'staging');
  const out = join(root, 'dist');
  return { root, staging, out };
}

function seed(directory: string, body: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'index.html'), body, 'utf8');
  writeFileSync(join(directory, 'data.txt'), body, 'utf8');
}

test('a successful promotion replaces the previous output and leaves nothing beside it', async () => {
  const { root, staging, out } = workspace();
  try {
    seed(out, 'old');
    seed(staging, 'new');
    await promote(staging, out);
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), 'new');
    assert.deepEqual(readdirSync(root).sort(), ['dist', 'staging'], 'the temporary directories survived');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the promoted directory keeps the staging root mode', async () => {
  if (process.platform === 'win32') return; // Windows does not carry POSIX directory modes.
  const { root, staging, out } = workspace();
  try {
    seed(staging, 'new');
    chmodSync(staging, 0o755);
    seed(out, 'old');
    await promote(staging, out);
    assert.equal(statSync(out).mode & 0o777, 0o755, 'the promoted root kept mkdtemp mode');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a second promotion of a long output name still succeeds', async () => {
  const { root, staging } = workspace();
  const long = join(root, 'd'.repeat(130));
  try {
    seed(staging, 'new');
    seed(long, 'old');
    await promote(staging, long);
    seed(staging, 'newer');
    await promote(staging, long);
    assert.equal(readFileSync(join(long, 'index.html'), 'utf8'), 'newer');
    assert.deepEqual(readdirSync(root).sort(), ['d'.repeat(130), 'staging']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed copy leaves the previous output untouched and no partial candidate', async () => {
  const { root, out } = workspace();
  try {
    seed(out, 'old');
    await assert.rejects(promote(join(root, 'missing-staging'), out));
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), 'old');
    assert.deepEqual(readdirSync(root).sort(), ['dist'], 'a partial candidate directory survived the failure');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed swap restores the previous output and leaves no candidate', async () => {
  const { root, staging, out } = workspace();
  try {
    seed(out, 'old');
    seed(staging, 'new');
    const failure = Object.assign(new Error('swap refused'), { code: 'EIO' });
    let refused = false;
    await assert.rejects(
      promote(staging, out, {
        rename: async (from, to) => {
          if (to === out && !refused) {
            refused = true;
            throw failure;
          }
          renameSync(from, to);
        },
      }),
      /swap refused/,
    );
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), 'old', 'the previous site was not restored');
    assert.deepEqual(readdirSync(root).sort(), ['dist', 'staging'], 'a candidate directory survived the failure');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed rollback names where the previous site remains', async () => {
  const { root, staging, out } = workspace();
  try {
    seed(out, 'old');
    seed(staging, 'new');
    const failure = Object.assign(new Error('swap refused'), { code: 'EIO' });
    await assert.rejects(
      promote(staging, out, {
        rename: async (from, to) => {
          if (to === out) throw failure;
          renameSync(from, to);
        },
      }),
      /could not be restored to .*dist; it remains at .*\.anc-previous-/,
    );
    const leftovers = readdirSync(root).filter((name) => name.startsWith('.anc-previous-'));
    assert.equal(leftovers.length, 1, 'the previous site was not left where the error names it');
    assert.equal(existsSync(out), false, 'a failed rollback reported success at --out');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dangling link at the destination is moved aside, not mistaken for absence', async () => {
  const { root, staging, out } = workspace();
  try {
    seed(staging, 'new');
    // A path is `lstat`-present even when its target is gone; treating it as
    // absent leaves a rename that cannot succeed.
    symlinkSync(join(root, 'missing-target'), out, process.platform === 'win32' ? 'junction' : 'dir');
    await promote(staging, out);
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), 'new');
    assert.deepEqual(readdirSync(root).sort(), ['dist', 'staging'], 'the dangling link or a candidate survived');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a first promotion into a missing parent creates it', async () => {
  const { root, staging } = workspace();
  const out = join(root, 'nested', 'dist');
  try {
    seed(staging, 'new');
    await promote(staging, out);
    assert.equal(readFileSync(join(out, 'index.html'), 'utf8'), 'new');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
