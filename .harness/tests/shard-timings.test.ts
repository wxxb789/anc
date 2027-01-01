/** Self-tests for the shard weight generator: what it reads out of a log, and when it refuses. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'bun:test';

import { readTimings, weigh, WEIGHTS_PATH } from '../lib/shard-timings.ts';
import { main } from '../shard-weights.ts';

/** A file line as a CI log holds it: job and step columns, a timestamp, and colour codes. */
const CI_LINE =
  'verify-shard (1)\tRun\t2027-01-01T11:03:48.5142732Z  \x1b[32m✓\x1b[39m tests/a.test.ts \x1b[2m(\x1b[22m\x1b[2m22 tests\x1b[22m\x1b[2m)\x1b[22m\x1b[33m 5210\x1b[2mms\x1b[22m\x1b[39m';

const READ: readonly (readonly [string, string, readonly (readonly [string, number])[]])[] = [
  ['a coloured, prefixed CI line', CI_LINE, [['tests/a.test.ts', 5210]]],
  ['milliseconds', ' ✓ tests/a.test.ts (3 tests) 25ms', [['tests/a.test.ts', 25]]],
  ['seconds', ' ✓ tests/a.test.ts (1 test) 1.5s', [['tests/a.test.ts', 1500]]],
  ['a nested path with skips', ' ✓ tests/support/a.test.ts (24 tests | 1 skipped) 385ms', [['tests/support/a.test.ts', 385]]],
  ['a file skipped whole costs nothing', ' ↓ tests/a.test.ts (3 tests | 3 skipped)', [['tests/a.test.ts', 0]]],
  ['a failed file', ' ❯ tests/a.test.ts (3 tests | 1 failed) 900ms', []],
  ["a test's own line", '     ✓ builds tests/a.test.ts (twice) 5060ms', []],
  ['a test named after a file', '     ✓ tests/a.test.ts (listed once) 5060ms', []],
  ['a failure location and a stderr header', ' ❯ tests/a.test.ts:84:30\nstderr | tests/a.test.ts > loads', []],
];

for (const [name, output, expected] of READ) {
  test(`reads ${name}`, () => {
    assert.deepEqual(readTimings(output).map(({ file, ms }) => [file, ms]), expected);
  });
}

const line = (file: string, ms: number) => ` ✓ tests/${file}.test.ts (1 test) ${ms}ms`;

test('weights are whole seconds of the median, heaviest first, without rows the default covers', () => {
  const files = ['b', 'a', 'quick', 'slow', 'unseen'].map((name) => `tests/${name}.test.ts`);
  const logs = [
    [line('a', 3000), line('b', 2600), line('quick', 1400), line('slow', 9000), line('gone', 60_000)].join('\n'),
    line('slow', 11_000),
    line('slow', 40_000),
  ];
  assert.deepEqual(weigh(logs, files), {
    rows: [['tests/slow.test.ts', 11], ['tests/a.test.ts', 3], ['tests/b.test.ts', 3]],
    missing: ['tests/unseen.test.ts'],
  });
});

const RUNS: readonly (readonly [string, readonly string[], number])[] = [
  ['every test file timed across the logs', [line('a', 3000), line('support/b', 20)], 0],
  ["a shard's log left out", [line('a', 3000)], 1],
  ['no log at all', [], 2],
];

for (const [name, logs, status] of RUNS) {
  test(`${name}: exit ${status}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'anc-shard-weights-'));
    try {
      mkdirSync(join(root, 'tests', 'support'), { recursive: true });
      for (const file of ['a', 'support/b']) writeFileSync(join(root, 'tests', `${file}.test.ts`), '');
      const paths = logs.map((text, index) => {
        const path = join(root, `${index}.log`);
        writeFileSync(path, text);
        return path;
      });
      const said: string[] = [];
      assert.equal(main(paths, root, (text) => said.push(text)), status, said.join('\n'));
      const table = join(root, WEIGHTS_PATH);
      assert.equal(existsSync(table), status === 0, 'a refused run wrote a table');
      if (status === 0) assert.match(readFileSync(table, 'utf8'), /'tests\/a\.test\.ts': 3,\n\};\n$/);
      if (status === 1) assert.ok(said.includes('  tests/support/b.test.ts'), said.join('\n'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
