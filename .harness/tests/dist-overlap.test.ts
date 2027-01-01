/**
 * The suite runs beside the build: what still orders the two, and what the
 * report says when the build fails.
 *
 * Probe registries stand in for `CHECKS`, whose `dist/` lock the runner that
 * started this file is already holding.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHECKS,
  DIST_DIRECTORY,
  evaluate,
  gateLine,
  runChecks,
  type CheckDefinition,
  type CheckStatus,
  type Resource,
} from '../check.ts';
import { openCache } from '../lib/cache.ts';
import { awaitDist, distGate, withDistSignal } from '../lib/dist-signal.ts';
import { LOCK_HELD_VARIABLE } from '../../scripts/dist-lock.ts';

const SIGNAL_MODULE = pathToFileURL(fileURLToPath(new URL('../lib/dist-signal.ts', import.meta.url))).href;

function check(id: string, run: CheckDefinition['run'], extra: Partial<CheckDefinition> = {}): CheckDefinition {
  return { id, title: id, timeoutMs: 60_000, run, ...extra };
}

const verdict = (status: CheckStatus) => ({ status, detail: status === 'PASS' ? 'exit 0' : 'exit 1' });

/** A resource that records its acquisitions and releases. */
function tracked(events: string[]): Resource {
  return {
    env: { HELD: '1' },
    acquire: async () => {
      events.push('acquire');
      return () => events.push('release');
    },
  };
}

const OUTCOMES = [
  { name: 'a passing build lets every file run', build: 'PASS', ran: ['dist', 'free'], test: 'PASS', detail: /^(exit 0|ran 0 of 0 test files, 0 cached)$/ },
  { name: 'a failing build blocks the dist files', build: 'FAIL', ran: ['free'], test: 'FAIL', detail: /^blocked by build; / },
  { name: 'a build that throws blocks them too', build: 'throws', ran: ['free'], test: 'FAIL', detail: /^blocked by build; / },
] as const;

/** CI runs the whole suite; locally the cache selects files. Both spawn it. */
const MODES = ['whole', 'selected'] as const;

/** A cache over a fresh repository at `root`, as a local run would open it. */
async function localCache(root: string) {
  assert.equal(Bun.spawnSync(['git', 'init', '-q'], { cwd: root }).exitCode, 0);
  const cache = await openCache(root, { ...process.env, CI: '' }, { read: true });
  assert.ok(cache, 'no cache opened, so the selected path would not be the one measured');
  return cache;
}

for (const row of OUTCOMES.flatMap((outcome) => MODES.map((mode) => ({ ...outcome, mode })))) {
  // The registry's own `test` check runs a stand-in suite with one file of each
  // kind, so what is proven is the wiring CI runs and not a copy of it.
  test(`the ${row.mode} suite starts beside the build, and ${row.name}`, { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'anc-overlap-'));
    try {
      const log = join(root, 'log');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'probe', scripts: { test: 'node suite.mjs' } }));
      writeFileSync(
        join(root, 'suite.mjs'),
        `import { appendFileSync } from 'node:fs';
         import { awaitDist, distGate } from ${JSON.stringify(SIGNAL_MODULE)};
         const gate = distGate(process.env);
         if (!gate.files.includes('tests/built-output.test.ts')) throw new Error('no dist list');
         appendFileSync(${JSON.stringify(log)}, 'free\\n');
         await awaitDist(gate.signal);
         appendFileSync(${JSON.stringify(log)}, 'dist\\n');`,
      );
      const ran = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
      const events: string[] = [];
      const resource = tracked(events);
      let startedBeforeBuildEnd: string[] = [];
      const build = check(
        'build',
        async () => {
          // Ends only once the suite's free file has run, which a serial schedule never lets happen.
          const deadline = Date.now() + 60_000;
          while (!ran().includes('free') && Date.now() < deadline) await sleep(50);
          startedBeforeBuildEnd = ran();
          events.push('build end');
          if (row.build === 'throws') throw new Error('boom');
          return verdict(row.build);
        },
        { holds: resource },
      );
      const real = CHECKS.find((candidate) => candidate.id === 'test')!;
      const suite = { ...real, gatedBy: ['build'], holds: resource };
      const cache = row.mode === 'selected' ? await localCache(root) : undefined;
      const results = await runChecks(['build', 'test'], process.env, [build, suite], { root, cache });
      const evaluation = evaluate(results);

      assert.deepEqual(startedBeforeBuildEnd, ['free'], 'the suite did not start beside the build');
      assert.deepEqual(ran().sort(), [...row.ran]);
      assert.equal(evaluation.checks[1]!.status, row.test, evaluation.checks[1]!.output);
      assert.match(evaluation.checks[1]!.detail, row.detail);
      assert.equal(gateLine(evaluation), `GATE: ${row.test}`);
      assert.deepEqual(events, ['acquire', 'build end', 'release'], 'the resource was not held once over both');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

test('a suite that passes without waiting still fails when its gate does, and loses its cached mark', async () => {
  const registry = [
    check('build', () => verdict('FAIL')),
    check('test', () => ({ status: 'PASS', detail: '0 of 3 test files run', cached: 'abcd1234' }), { gatedBy: ['build'] }),
  ];
  const [, suite] = await runChecks(['build', 'test'], {}, registry);
  assert.equal(suite!.status, 'FAIL');
  assert.equal(suite!.detail, 'blocked by build; 0 of 3 test files run');
  assert.equal(suite!.cached, undefined);
});

test('holders get the resource environment, and a check that holds nothing does not', async () => {
  const seen = new Map<string, string | undefined>();
  const record = (id: string): CheckDefinition['run'] => (context) => {
    seen.set(id, context.env['HELD']);
    return verdict('PASS');
  };
  const resource = tracked([]);
  const registry = [check('a', record('a'), { holds: resource }), check('b', record('b'))];
  await runChecks(['a', 'b'], {}, registry);
  assert.deepEqual([...seen].sort(), [['a', '1'], ['b', undefined]]);
});

test('the build and the suite hold dist/, and tell their children so', () => {
  const holders = CHECKS.filter((candidate) => candidate.holds === DIST_DIRECTORY).map((candidate) => candidate.id);
  assert.deepEqual(holders, ['scan-secrets', 'test']);
  assert.deepEqual(DIST_DIRECTORY.env, { [LOCK_HELD_VARIABLE]: '1' });
});

test('a gate that is not run earlier is refused', async () => {
  const registry = [check('test', () => verdict('PASS'), { gatedBy: ['build'] }), check('build', () => verdict('PASS'))];
  for (const ids of [['test', 'build'], ['test']]) {
    await assert.rejects(() => runChecks(ids, {}, registry), /not run before it/);
  }
});

const SIGNALS = [
  { name: 'no blockers', blockers: [], fails: undefined },
  { name: 'a blocker', blockers: ['scan-secrets'], fails: /not run: scan-secrets did not pass/ },
] as const;

for (const row of SIGNALS) {
  test(`a wait on ${row.name} ${row.fails ? 'throws' : 'returns'}, and only once it is published`, async () => {
    const gate = Promise.withResolvers<readonly string[]>();
    await withDistSignal(gate.promise, [], async (env) => {
      const { signal } = distGate(env)!;
      let settled = false;
      const waiting = awaitDist(signal).finally(() => (settled = true));
      await sleep(300);
      assert.equal(settled, false, 'the wait ended before anything was published');
      gate.resolve(row.blockers);
      if (row.fails) await assert.rejects(waiting, row.fails);
      else await waiting;
    });
  });
}

test('a wait nobody answers ends in an error rather than a read of dist/', async () => {
  await assert.rejects(awaitDist(join(tmpdir(), 'anc-no-such-signal'), 200), /was not run/);
});
