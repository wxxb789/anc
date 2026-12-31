/**
 * The warm path is only usable if it is indistinguishable from spawning the
 * binary, so this file runs the same invocations both ways and compares what a
 * user could observe: exit status, both streams, and every byte of the output.
 *
 * One host, one idle slot, strictly in order: every warm run after the first is
 * served by a process that has already built something else, and the pid
 * assertion keeps that from becoming untrue unnoticed.
 */

import assert from 'node:assert/strict';
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';

import { runAncAsync, type CliResult } from './support/cli.ts';
import { treeDigest } from './support/fs-tree.ts';
import { commitAll, commitReviewedPublishSet, gitEnv, initRepo } from './support/git.ts';
import { useScratch, writeText, writeTree } from './support/scratch.ts';
import { createWarmPool, type WarmResult } from './support/warm-cli.ts';

/**
 * Sets everything a build publishes through process state: title and language,
 * theme, map tiles, the agent-output switch, and (on release) the origin.
 * A code fence that mutates another Prism grammar covers the process-wide
 * registry, which outlives a request.
 */
const CONFIGURED: Record<string, string> = {
  'publish.config.yaml': [
    'title: "Warm Probe"',
    'origin: https://notes.example.org/',
    'language: zh-CN',
    'theme: songban',
    'llms: true',
    'map:',
    '  tiles: https://tiles.example.org/{z}/{x}/{y}.png',
    '  attribution: Example tiles',
    '',
  ].join('\n'),
  'alpha.md': '# Alpha\n\nLinks to [[beta]].\n\n```jsdoc\n/** @param {string} name */\n```\n',
  'beta.md': '# Beta\n\n```geojson\n{"type":"Point","coordinates":[13.4,52.5]}\n```\n',
};

/** Sets none of it, so anything left over from {@link CONFIGURED} shows. */
const PLAIN: Record<string, string> = {
  'gamma.md': '# Gamma\n\n```js\nconst x = 1;\n```\n\n```geojson\n{"type":"Point","coordinates":[2.3,48.8]}\n```\n',
};

interface Scenario {
  name: string;
  files: Record<string, string>;
  args: readonly string[];
  status: number;
  /** Commit a reviewed publish set, then this on top of it. */
  release?: Record<string, string>;
  /** Extra environment for this run only. */
  env?: NodeJS.ProcessEnv;
}

const BUILD = ['build', '--content', 'notes', '--out', 'out'];
const RELEASE = ['build', '--release', '--out', 'out'];

/** In this order on purpose: each row follows one whose state it must not see. */
const SCENARIOS: readonly Scenario[] = [
  { name: 'a configured build', files: CONFIGURED, args: BUILD, status: 0 },
  { name: 'an unconfigured build after it', files: PLAIN, args: BUILD, status: 0 },
  { name: 'a release build', files: CONFIGURED, args: RELEASE, status: 0, release: {} },
  {
    name: 'a release refused for its publish set',
    files: CONFIGURED,
    args: RELEASE,
    status: 1,
    release: { 'unreviewed.md': '# Unreviewed\n' },
  },
  {
    // Internal channels of the tool, set by hand: a cold run ignores or clears
    // them, so a warm one must not let its own earlier values answer either.
    name: 'a build with stale internal variables in the environment',
    files: PLAIN,
    args: BUILD,
    status: 0,
    env: {
      CONTENT_ARTIFACT: 'absent.json',
      SNAPSHOT_WORKSPACE: 'absent',
      PUBLISH_CONFIG_DIR: 'absent',
      PUBLISH_MEDIA_BASE_URL: 'https://stale.example.org',
      PUBLISH_SITE_TITLE: 'Stale',
      PUBLISH_LLMS: '1',
    },
  },
  { name: 'an unrecognised command', files: PLAIN, args: ['zzqnotacommand'], status: 1 },
];

interface Observed {
  status: number | null;
  stdout: string;
  stderr: string;
  files: ReturnType<typeof treeDigest>['files'];
}

describe('a warm-served run and a cold spawn of the binary', () => {
  const scratch = useScratch('warm-cli-', 'all');
  const pool = createWarmPool(1);
  const observed = new Map<string, { cold: Observed; warm: Observed; pid: number | undefined }>();
  afterAll(() => pool.close());

  function prepare(root: string, { files, release }: Scenario): void {
    if (release === undefined) return writeTree(join(root, 'notes'), files);
    initRepo(root);
    writeTree(root, files);
    commitReviewedPublishSet(root);
    for (const [path, body] of Object.entries(release)) writeText(root, path, body);
    if (Object.keys(release).length > 0) commitAll(root, 'unreviewed');
  }

  const observe = (root: string, { status, stdout, stderr }: CliResult | WarmResult): Observed => ({
    status,
    stdout,
    stderr,
    files: existsSync(join(root, 'out')) ? treeDigest(join(root, 'out')).files : [],
  });

  beforeAll(async () => {
    const top = scratch();
    const prepared = SCENARIOS.map((scenario, index) => {
      // Both runs start from one tree, so only the way of running differs.
      const roots = { cold: join(top, `${index}-cold`), warm: join(top, `${index}-warm`) };
      prepare(roots.cold, scenario);
      cpSync(roots.cold, roots.warm, { recursive: true });
      return { scenario, roots, env: { ...gitEnv(), ...scenario.env } };
    });
    // The cold runs are independent; the warm ones must queue behind each other.
    const colds = Promise.all(
      prepared.map(({ scenario, roots, env }) => runAncAsync(roots.cold, scenario.args, { env, cold: true })),
    );
    const warms: WarmResult[] = [];
    for (const { scenario, roots, env } of prepared) {
      const request = { cwd: roots.warm, argv: scenario.args, env: { ...process.env, ...env }, timeoutMs: 180_000 };
      warms.push(await pool.run(request));
    }
    for (const [index, cold] of (await colds).entries()) {
      const { scenario, roots } = prepared[index]!;
      const warm = warms[index]!;
      observed.set(scenario.name, { cold: observe(roots.cold, cold), warm: observe(roots.warm, warm), pid: warm.pid });
    }
  }, 600_000);

  test.each(SCENARIOS)('$name: same status, streams, and output bytes', ({ name, status, args }) => {
    const { cold, warm } = observed.get(name)!;
    assert.equal(cold.status, status, `${cold.stdout}${cold.stderr}`);
    // Non-vacuity: two empty trees compare equal.
    if (status === 0 && args[0] === 'build') assert.ok(cold.files.length > 10, 'the cold build wrote no site');
    assert.deepEqual(warm, cold);
  });

  test('one process served every warm run', () => {
    const pids = new Set([...observed.values()].map(({ pid }) => pid));
    assert.equal(observed.size, SCENARIOS.length);
    assert.equal(pids.size, 1, `the runs were spread over ${pids.size} processes, so no state was shared`);
  });

  test('the scenarios differ in what they publish, so a leak would have shown', () => {
    const paths = (name: string) => observed.get(name)!.cold.files.map((file) => file.path);
    assert.ok(paths('a configured build').includes('llms.txt'));
    assert.ok(!paths('an unconfigured build after it').includes('llms.txt'));
  });
});
