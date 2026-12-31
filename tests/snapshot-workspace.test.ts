/**
 * One workspace resolution for the build config and the reader.
 *
 * `astro.config.mjs` reads the staged binding from `SNAPSHOT_WORKSPACE` while
 * `snapshot-reader.ts` loads the relationship edges from the same directory, and
 * the two used to disagree on an empty value: `??` in the config (empty resolved
 * to the working directory) versus `||` in the reader (empty fell back to
 * `.astro/snapshot`). Reproduced before the fix with `SNAPSHOT_WORKSPACE=''`:
 * the reader resolved the planted `.astro/snapshot` while `vite.define`
 * substituted the literal string `null` for the binding, so the Worker failed
 * closed and the lazy runtime never started — with no build error.
 *
 * `snapshot.ts` now owns the empty-as-unset choice in one function, and both
 * sites call it. The config reads the environment and the working directory once
 * at module scope, so each case re-evaluates it from a fresh module registry.
 *
 * **Mutation:** restoring `??` in `astro.config.mjs` (or whatever single site
 * stops calling `configuredSnapshotWorkspace`) turns the empty case red at the
 * binding assertion, because the config then reads a `binding.json` that is not
 * there while the probe's reader still names `.astro/snapshot`.
 */

import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { DEFAULT_SNAPSHOT_WORKSPACE, configuredSnapshotWorkspace } from '../src/lib/snapshot.ts';
import { useScratch, writeText } from './support/scratch.ts';

const scratch = useScratch('anc-workspace-');

/**
 * `defineConfig` returns its argument, and importing the real `astro/config`
 * loads the whole of Astro into this worker: seconds of the run for an identity
 * function that the property under test never calls through.
 */
vi.mock('astro/config', () => ({ defineConfig: (config: unknown) => config }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('the shared resolver treats empty as unset and passes a set value through', () => {
  assert.equal(configuredSnapshotWorkspace(''), DEFAULT_SNAPSHOT_WORKSPACE);
  assert.equal(configuredSnapshotWorkspace(undefined), DEFAULT_SNAPSHOT_WORKSPACE);
  assert.equal(configuredSnapshotWorkspace('/custom/workspace'), '/custom/workspace');
  assert.equal(configuredSnapshotWorkspace('relative/workspace'), 'relative/workspace');
});

test.each([
  ['an empty', '', DEFAULT_SNAPSHOT_WORKSPACE, 'a'],
  ['a set', 'staged-elsewhere', 'staged-elsewhere', 'b'],
])('%s SNAPSHOT_WORKSPACE selects one directory in both the config and the reader', async (_name, value, selected, letter) => {
  const directory = scratch();
  const hex = letter.repeat(64);
  const binding = { url: `/data/site.${hex}.sqlite`, digest: hex };
  writeText(directory, join(selected, 'binding.json'), JSON.stringify(binding));

  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  vi.stubEnv('SNAPSHOT_WORKSPACE', value);
  // No repository config can reach the config under test.
  vi.stubEnv('PUBLISH_CONFIG_DIR', directory);
  vi.resetModules();
  const { default: config } = await import('../astro.config.mjs');
  const { snapshotWorkspace } = await import('../src/lib/snapshot-reader.ts');

  assert.equal(snapshotWorkspace(), resolve(directory, selected));
  assert.deepEqual(
    JSON.parse(config.vite!.define!['__ANC_SNAPSHOT_BINDING__'] as string),
    binding,
    'the config did not read the workspace the reader resolves; the Worker would silently never start',
  );
});
