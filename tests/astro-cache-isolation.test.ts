/**
 * No two builds that can run at once write the same Astro or Vite cache.
 *
 * The content sync replaces `<cacheDir>/vite-sync/deps` by renaming, so two
 * processes sharing a `cacheDir` fail each other with EPERM or ENOENT, mostly on
 * Windows. The gates compare the paths written, never the timing. The traced
 * writes are those made through `node:fs`, which includes every step of that
 * replacement; output that native bundlers write is not seen.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'vitest';

import { CHECK_ASTRO_CONFIG, CHECKS } from '../.harness/check.ts';
import { ROOT, runAncAsync } from './support/cli.ts';
import { useScratch, writeTree } from './support/scratch.ts';

const TRACE_PRELOAD = fileURLToPath(new URL('support/write-trace.mjs', import.meta.url));

const scratch = useScratch('cache-isolation-');

/** Every path one cold `anc build` wrote inside this package, `/`-separated. */
async function packageWrites(): Promise<string[]> {
  const directory = scratch();
  writeTree(directory, { 'notes/alpha.md': '# Alpha\n\nA note.\n' });
  const trace = join(directory, 'writes.txt');
  const result = await runAncAsync(directory, ['build', '--content', 'notes', '--out', 'dist'], {
    preload: TRACE_PRELOAD,
    env: { ANC_WRITE_TRACE: trace },
  });
  assert.equal(result.status, 0, result.output);
  return readFileSync(trace, 'utf8')
    .split('\n')
    .filter((path) => path !== '')
    .map((path) => relative(resolve(ROOT), path))
    .filter((path) => path !== '' && !path.startsWith('..') && !path.includes(':'))
    .map((path) => path.split(sep).join('/'));
}

test('concurrent CLI builds from one package share no cache directory', async () => {
  const builds = await Promise.all([packageWrites(), packageWrites()]);
  const workspaces = builds.map((writes) => {
    const caches = writes.filter((path) => path.includes('/vite-sync'));
    // The instrument check: a build that reused a warm shared cache writes none.
    assert.notDeepEqual(caches, [], 'no content-sync cache write was traced');
    const owners = new Set(caches.map((path) => path.split('/')[0]!));
    assert.equal(owners.size, 1, `the cache spans ${[...owners].join(', ')}`);
    const [owner] = owners;
    assert.match(owner!, /^\.anc-build-/, `the cache is outside the build workspace: ${caches[0]}`);
    // `.astro/` is fixed at the project root; it holds generated types only,
    // written in place and never renamed.
    const shared = writes.filter((path) => !path.startsWith(`${owner}/`) && path !== owner);
    assert.deepEqual(
      shared.filter((path) => !/^\.astro(\/(collections|content\.d\.ts|types\.d\.ts))?$/.test(path)),
      [],
      'the build wrote a package path another build also writes',
    );
    return owner;
  });
  assert.notEqual(workspaces[0], workspaces[1], 'two builds used one workspace');
});

test("verify's type check does not share the build's Astro cache", async () => {
  const cacheOf = async (config: string): Promise<string> => {
    const { default: loaded } = (await import(pathToFileURL(join(ROOT, config)).href)) as {
      default: { cacheDir?: string };
    };
    // Astro's default, resolved against the project root as Astro resolves it.
    return resolve(ROOT, loaded.cacheDir ?? 'node_modules/.astro') + sep;
  };
  const [build, check] = await Promise.all([cacheOf('astro.config.mjs'), cacheOf(CHECK_ASTRO_CONFIG)]);
  assert.ok(!build.startsWith(check) && !check.startsWith(build), `overlapping caches: ${build} and ${check}`);
  const command = CHECKS.find((entry) => entry.id === 'check')!.command!;
  assert.deepEqual(command.slice(-2), ['--config', CHECK_ASTRO_CONFIG]);
});
