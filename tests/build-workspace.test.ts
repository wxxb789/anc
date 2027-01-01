/** Packaged build workspaces converge after interruption without harming live runs. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  STALE_BUILD_WORKSPACE_AGE_MS,
  nodeModulesChain,
  prepareBuildWorkspace,
  pruneStaleBuildWorkspaces,
  removeBuildWorkspace,
  temporaryBuildRoot,
} from '../scripts/build-workspace.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BINARY_SOURCE = readFileSync(
  fileURLToPath(new URL('../bin/anc.mjs', import.meta.url)),
  'utf8',
);

function workspace(root: string, name: string, modified: number): string {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'content.json'), '{}\n', 'utf8');
  const date = new Date(modified);
  utimesSync(join(directory, 'content.json'), date, date);
  utimesSync(directory, date, date);
  return directory;
}

test('the binary prunes before creating and reports deferred final cleanup', () => {
  const prune = BINARY_SOURCE.indexOf('await pruneStaleBuildWorkspaces(PACKAGE_ROOT)');
  const create = BINARY_SOURCE.indexOf('await prepareBuildWorkspace(PACKAGE_ROOT)');
  assert.ok(prune >= 0 && prune < create, 'the binary does not prune stale siblings before creating one');
  assert.match(BINARY_SOURCE, /await removeBuildWorkspace\(workspace\)/);
  assert.match(BINARY_SOURCE, /staging cleanup deferred: 1 directory/);
});

test('a writable package root hosts the workspace, and it is removed after use', async () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'build-workspace-package-'));
  try {
    const prepared = await prepareBuildWorkspace(packageRoot);
    assert.equal(prepared.isolated, false);
    assert.equal(prepared.root, packageRoot);
    assert.ok(prepared.workspace.startsWith(packageRoot), 'the workspace is not inside the package root');
    assert.ok(existsSync(prepared.workspace));
    assert.equal(await removeBuildWorkspace(prepared.workspace), true);
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('a temporary build root links the package dependency tree', async () => {
  // The branch a read-only package root selects. Exercised here on every
  // platform because the directory mode that selects it is not enforced on
  // Windows; the end-to-end gate in `adoption-scale.test.ts` covers the selection
  // itself where the mode is enforced.
  const prepared = await temporaryBuildRoot(ROOT);
  try {
    assert.equal(prepared.isolated, true);
    assert.ok(!prepared.root.startsWith(ROOT), 'the temporary root is inside the package');
    assert.ok(existsSync(join(prepared.root, 'node_modules')), 'the dependency tree was not linked in');
    assert.ok(existsSync(join(prepared.root, 'src', 'pages')), 'the copied project surface has no pages');
    assert.ok(existsSync(join(prepared.root, 'astro.config.mjs')), 'the copied project has no Astro config');
    assert.ok(existsSync(prepared.workspace));
    assert.equal(await removeBuildWorkspace(prepared.workspace), true);
  } finally {
    // A recursive remove does not follow a junction; the assertion below holds
    // that this cleanup never reaches the repository's dependencies.
    rmSync(prepared.scratch ?? prepared.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    assert.ok(existsSync(join(ROOT, 'node_modules', 'astro')), 'cleanup removed the repository dependencies');
  }
});

/** A fake installed package with one resolvable module. */
function fakePackage(directory: string, name: string, marker: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }), 'utf8');
  writeFileSync(join(directory, 'index.js'), `module.exports = ${JSON.stringify(marker)};\n`, 'utf8');
}

test('a temporary root keeps the package nested and hoisted dependency precedence', async () => {
  // The layout npm produces when one dependency cannot be hoisted: a partial
  // `node_modules` inside the package beside the project's own. Linking only
  // one of the two would either hide `astro` or resolve the conflicting package
  // to the wrong version.
  const base = mkdtempSync(join(tmpdir(), 'build-workspace-layout-'));
  const project = join(base, 'project');
  const pkg = join(project, 'node_modules', '@scope', 'pkg');
  try {
    fakePackage(join(project, 'node_modules', 'hoisted'), 'hoisted', 'outer');
    fakePackage(join(project, 'node_modules', 'conflict'), 'conflict', 'outer-conflict');
    fakePackage(join(pkg, 'node_modules', 'conflict'), 'conflict', 'inner-conflict');
    fakePackage(join(pkg, 'node_modules', 'nested'), 'nested', 'inner');
    mkdirSync(join(pkg, 'src', 'pages'), { recursive: true });
    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    mkdirSync(join(pkg, 'public'), { recursive: true });
    writeFileSync(join(pkg, 'astro.config.mjs'), 'export default {};\n', 'utf8');
    writeFileSync(join(pkg, 'package.json'), '{}\n', 'utf8');
    writeFileSync(join(pkg, 'tsconfig.json'), '{}\n', 'utf8');

    assert.deepEqual(
      nodeModulesChain(pkg).filter((path) => path.startsWith(project)),
      [join(project, 'node_modules'), join(pkg, 'node_modules')],
      'the chain is not ordered outermost first',
    );

    const prepared = await temporaryBuildRoot(pkg);
    try {
      const resolve = createRequire(join(prepared.root, 'astro.config.mjs'));
      assert.equal(resolve.resolve('hoisted'), join(project, 'node_modules', 'hoisted', 'index.js'));
      assert.equal(resolve.resolve('nested'), join(pkg, 'node_modules', 'nested', 'index.js'));
      assert.equal(resolve('nested'), 'inner');
      assert.equal(
        resolve('conflict'),
        'inner-conflict',
        'the package nested version did not take precedence over the hoisted one',
      );
      assert.equal(await removeBuildWorkspace(prepared.workspace), true);
    } finally {
      rmSync(prepared.scratch ?? prepared.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    assert.ok(existsSync(join(project, 'node_modules', 'hoisted')), 'cleanup reached the hoisted modules');
    assert.ok(existsSync(join(pkg, 'node_modules', 'nested')), 'cleanup reached the package modules');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test('stale workspace pruning removes only old tool-owned directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'build-workspace-prune-'));
  try {
    const now = Date.UTC(2026, 7, 20);
    const stale = '.anc-build-aB3dE6';
    const fresh = '.anc-build-FR3sh1';
    const unfamiliar = '.anc-build-too-long';
    workspace(root, stale, now - STALE_BUILD_WORKSPACE_AGE_MS - 1);
    workspace(root, fresh, now - STALE_BUILD_WORKSPACE_AGE_MS + 1);
    workspace(root, unfamiliar, now - STALE_BUILD_WORKSPACE_AGE_MS - 1);
    writeFileSync(join(root, '.anc-build-zY9xW8'), 'not a directory\n', 'utf8');
    const target = workspace(root, 'link-target', now - STALE_BUILD_WORKSPACE_AGE_MS - 1);
    const link = join(root, '.anc-build-L1nK99');
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

    assert.ok(readdirSync(root).length >= 4, 'the pre-state has no workspaces to prune');
    assert.equal(await pruneStaleBuildWorkspaces(root, now), 1);

    const names = readdirSync(root);
    assert.ok(!names.includes(stale));
    assert.ok(names.includes(fresh));
    assert.ok(names.includes(unfamiliar));
    assert.ok(names.includes('.anc-build-zY9xW8'));
    assert.ok(existsSync(link), 'a matching workspace symlink was removed');
    assert.ok(existsSync(join(target, 'content.json')), 'workspace symlink pruning traversed its target');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace cleanup reports failure without throwing or deleting the diagnostic', async () => {
  const root = mkdtempSync(join(tmpdir(), 'build-workspace-remove-'));
  try {
    const directory = workspace(root, '.anc-build-a1B2c3', Date.now());
    const cleaned = await removeBuildWorkspace(directory, async () => {
      throw new Error('simulated lock');
    });
    assert.equal(cleaned, false);
    assert.ok(readdirSync(directory).includes('content.json'));

    assert.equal(await removeBuildWorkspace(directory), true);
    assert.ok(!readdirSync(root).includes('.anc-build-a1B2c3'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
