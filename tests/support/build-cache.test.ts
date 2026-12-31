import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'vitest';

import { buildKey, createBuildCache, type Builder } from './build-cache.ts';
import { useScratch } from './scratch.ts';

const scratch = useScratch('build-cache-test-');
const request = { files: { 'a.md': '# A\n' } };

/** Two caches over one root behave as two worker processes: no shared memory. */
function workers(build: Builder) {
  const root = scratch();
  return { root, first: createBuildCache(() => root, build), second: createBuildCache(() => root, build) };
}

function countingBuilder() {
  const calls: string[] = [];
  const build: Builder = async (workspace) => {
    calls.push(workspace);
    await sleep(150);
    mkdirSync(join(workspace, 'dist'));
    writeFileSync(join(workspace, 'dist', 'index.html'), 'built');
    return 'log';
  };
  return { calls, build };
}

test('concurrent workers asking for one key build once and both read it', async () => {
  const { calls, build } = countingBuilder();
  const { first, second } = workers(build);
  const [a, b] = await Promise.all([first(request), second(request)]);
  assert.equal(calls.length, 1);
  assert.equal(a, b);
  assert.equal(readFileSync(join(a, 'index.html'), 'utf8'), 'built');
});

test('a claim left by a dead process is reclaimed', async () => {
  const { calls, build } = countingBuilder();
  const { root, first } = workers(build);
  mkdirSync(join(root, 'builds'));
  writeFileSync(join(root, 'builds', `${buildKey(request)}.lock`), '2147483646');
  await first(request);
  assert.equal(calls.length, 1);
});

test('one failed build answers every waiter without rebuilding', async () => {
  let calls = 0;
  const { first, second } = workers(async () => {
    calls += 1;
    await sleep(150);
    throw new Error('corpus refused');
  });
  const results = await Promise.allSettled([first(request), second(request)]);
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected']);
  for (const result of results) assert.match(String((result as PromiseRejectedResult).reason), /corpus refused/);
  assert.equal(calls, 1);
});

test('the key separates content, config, and arguments but not member order', () => {
  const base = { files: { 'a.md': 'a', 'b.md': 'b' } };
  assert.equal(buildKey(base), buildKey({ files: { 'b.md': 'b', 'a.md': 'a' } }));
  for (const [what, other] of Object.entries({
    content: { files: { ...base.files, 'a.md': 'x' } },
    config: { ...base, config: 'title: T\n' },
    args: { ...base, args: ['--release'] },
  })) {
    assert.notEqual(buildKey(other), buildKey(base), what);
  }
});
