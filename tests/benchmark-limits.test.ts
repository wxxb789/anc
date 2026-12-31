import { createHash } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { parseLimitsOptions } from '../scripts/benchmark-limits.ts';
import {
  REQUIRED_CONTROL_IDS,
  assertSaturatedPage,
  readTagMemberCounts,
} from '../scripts/benchmark-limits-controls.ts';
import {
  assertPacedBodyBound,
  elapsedFromIntent,
  loadSiteHeaders,
  startSite,
} from '../scripts/benchmark-limits-harness.ts';
import {
  benchmarkExitCode,
  createLimitsReportSkeleton,
  parseVitestJsonReportFile,
  parseVitestJsonResult,
  recordLimitsFailure,
  scrubBenchmarkFailure,
} from '../scripts/benchmark-limits-report.ts';
import { useScratch, writeText, writeTree } from './support/scratch.ts';

const scratch = useScratch('anc-limits-');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A built site with the given `_headers` text and one page. */
function makeDist(headers: string): { directory: string; dist: string } {
  const directory = scratch();
  const dist = join(directory, 'dist');
  writeTree(dist, { _headers: headers, 'index.html': '<!doctype html><title>candidate</title>' });
  return { directory, dist };
}

/** A passing Vitest JSON report over the snapshot client suite. */
function vitestReport(tests = 7) {
  return {
    success: true,
    numTotalTests: tests,
    numPassedTests: tests,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: 'tests/snapshot-client.test.ts',
        status: 'passed',
        assertionResults: Array.from({ length: tests }, () => ({ status: 'passed' })),
      },
    ],
  };
}

const UNREAD = { status: 'fail', total: null, passed: null, failed: null };

describe('benchmark-limits exit status', () => {
  it('requires the exact unique browser control set and the client-bound test to pass', () => {
    const clientBoundTest = { status: 'pass' as const };
    const passing = REQUIRED_CONTROL_IDS.map((id) => ({ id, status: 'pass' as const }));

    expect(benchmarkExitCode([], clientBoundTest)).toBe(1);
    expect(benchmarkExitCode(passing.slice(1), clientBoundTest)).toBe(1);
    expect(
      benchmarkExitCode(
        [...passing.slice(0, -1), { id: REQUIRED_CONTROL_IDS[0], status: 'pass' as const }],
        clientBoundTest,
      ),
    ).toBe(1);
    expect(benchmarkExitCode([...passing, { id: 'unexpected-control', status: 'pass' as const }], clientBoundTest)).toBe(1);
    expect(benchmarkExitCode(passing, clientBoundTest)).toBe(0);
    expect(benchmarkExitCode(passing.map((control, index) => (index === 0 ? { ...control, status: 'fail' as const } : control)), clientBoundTest)).toBe(1);
    expect(benchmarkExitCode(passing, { status: 'fail' })).toBe(1);
  });

  it('starts deadline timing at the intercepted intent rather than hover setup', () => {
    expect(elapsedFromIntent(125.5, 725.75)).toBeCloseTo(600.25);
    expect(() => elapsedFromIntent(undefined, 725.75)).toThrow(/request intent/);
    expect(() => elapsedFromIntent(725.75, 125.5)).toThrow(/preceded/);
  });

  it('serves the candidate emitted headers and binds their digest to the dist output', async () => {
    const candidateText = '/*\n  X-Candidate-Policy: emitted\n';
    const { directory, dist } = makeDist(candidateText);
    // A decoy outside `dist/`: the digest must describe the served file only.
    writeText(directory, '_headers', '/* checkout */\n');
    expect(() => loadSiteHeaders(join(directory, 'missing-dist'))).toThrow(/ENOENT|no such file/i);
    const site = await startSite(dist);
    try {
      const response = await fetch(`${site.origin}/index.html`);
      expect(response.headers.get('x-candidate-policy')).toBe('emitted');
      expect(site.headers).toEqual({ source: 'dist/_headers', sha256: sha256(candidateText) });
    } finally {
      await site.close();
    }
  });

  it('streams a paced repeated body without storing the full payload', async () => {
    const { dist } = makeDist('/*\n  Cache-Control: no-store\n');
    const site = await startSite(dist);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const delivery = {
      bodyBytes: 10,
      bytesWritten: 0,
      chunksWritten: 0,
      peerAborted: false,
      completed: false,
      settled,
      settle,
    };
    site.routes.set('/paced.bin', {
      kind: 'paced-body',
      bodyBytes: 10,
      fill: 0x41,
      contentType: 'application/octet-stream',
      pace: { chunkBytes: 4, delayMs: 0 },
      delivery,
    });
    try {
      const response = await fetch(`${site.origin}/paced.bin`);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.alloc(10, 0x41));
      await settled;
      expect(delivery).toMatchObject({
        bodyBytes: 10,
        bytesWritten: 10,
        chunksWritten: 3,
        peerAborted: false,
        completed: true,
      });
    } finally {
      await site.close();
    }
  });

  it('rejects digest-only over-limit evidence that did not abort near the cap', () => {
    expect(() =>
      assertPacedBodyBound(
        { bodyBytes: 1_000, bytesWritten: 1_000, chunksWritten: 1, peerAborted: false, completed: true },
        500,
      ),
    ).toThrow(/full oversized body|peer did not observe/);
    expect(() =>
      assertPacedBodyBound(
        { bodyBytes: 1_000, bytesWritten: 600, chunksWritten: 2, peerAborted: true, completed: false },
        500,
      ),
    ).not.toThrow();
  });

  it('starts with structured identity, host, profile, and failure slots', () => {
    const report = createLimitsReportSkeleton();

    expect(report.instrument.repository).toBeNull();
    expect(report.candidate.cli).toBeNull();
    expect(report.candidate.assets).toBeNull();
    expect(report.host.platform).toBe(process.platform);
    expect(report.host.osType).toBeTypeOf('string');
    expect(report.host.osRelease).toBeTypeOf('string');
    expect(report.host.arch).toBeTypeOf('string');
    expect(report.host.cpus).toBeGreaterThan(0);
    expect(report.host.totalMemoryBytes).toBeGreaterThan(0);
    expect(report.browser.profile).toBeNull();
    expect(report.failures).toEqual([]);
  });

  it('preserves a scrubbed setup failure in the private report shape', () => {
    const report = createLimitsReportSkeleton();
    const message = 'failed to launch C:\\Users\\person\\AppData\\Local\\msedge.exe from Q:/workspace/site';

    recordLimitsFailure(report, 'browser-launch', new Error(message), [
      'C:\\Users\\person\\AppData\\Local\\msedge.exe',
      'Q:/workspace/site',
    ]);

    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.phase).toBe('browser-launch');
    expect(report.failures[0]?.message).not.toContain('C:\\Users');
    expect(report.failures[0]?.message).not.toContain('Q:/workspace/site');
    expect(report.failures[0]?.message).toContain('<host-path>');
    expect(scrubBenchmarkFailure('plain launch failure')).toBe('plain launch failure');
  });

  it('parses a strict --cli alongside browser and device options', () => {
    const options = parseLimitsOptions(
      ['--cli', 'candidate/bin/anc.mjs', '--browser', 'edge', '--device', 'Pixel 7'],
      process.cwd(),
    );

    expect(options).toEqual({
      cli: expect.stringMatching(/[\\/]candidate[\\/]bin[\\/]anc\.mjs$/),
      browser: 'edge',
      device: 'Pixel 7',
    });
    expect(() => parseLimitsOptions(['--cli', 'one', '--cli', 'two'])).toThrow(/duplicate option: --cli/);
    expect(() => parseLimitsOptions(['--sizes', '100'])).toThrow(/unknown option: --sizes/);
  });

  it('passes a successful report from stdout or from the Vitest 5 report file', () => {
    const passing = { status: 'pass', total: 7, passed: 7, failed: 0 };
    const stdout = JSON.stringify(vitestReport());
    expect(parseVitestJsonResult({ status: 0, stdout })).toMatchObject(passing);
    const file = writeText(scratch(), 'vitest.json', stdout);
    expect(parseVitestJsonReportFile(file, 0)).toMatchObject(passing);
  });

  it.each(['', 'not json', '{"success":true}', '{"success":false,"numTotalTests":7}'])(
    'fails closed on the Vitest stdout %j',
    (stdout) => {
      expect(parseVitestJsonResult({ status: 0, stdout })).toMatchObject(UNREAD);
    },
  );

  it('fails a successful report from a run that exited nonzero', () => {
    expect(parseVitestJsonResult({ status: 1, stdout: JSON.stringify(vitestReport()) })).toMatchObject({
      status: 'fail',
      total: 7,
      passed: 7,
      failed: 0,
    });
  });

  it.each([
    ['missing', undefined, /missing Vitest JSON reporter output file/],
    ['empty', '', /empty Vitest JSON reporter output file/],
  ])('fails closed when the report file is %s', (_, content, detail) => {
    const file = join(scratch(), 'vitest.json');
    if (content !== undefined) writeFileSync(file, content);
    const result = parseVitestJsonReportFile(file, 0);
    expect(result).toMatchObject(UNREAD);
    expect(result.detail).toMatch(detail);
  });

  it.runIf(process.platform !== 'win32' && (process.getuid?.() ?? -1) !== 0)(
    'fails closed when the Vitest report file is unreadable',
    () => {
      const file = writeText(scratch(), 'vitest.json', '{"success":true}');
      chmodSync(file, 0o000);
      try {
        const result = parseVitestJsonReportFile(file, 0);
        expect(result).toMatchObject(UNREAD);
        expect(result.detail).toMatch(/unreadable/);
      } finally {
        chmodSync(file, 0o600);
      }
    },
  );

  const single = vitestReport(1);
  const [suite] = single.testResults;

  it.each([
    [
      'no tests',
      { numTotalTests: 0, numPassedTests: 0, testResults: [{ ...suite, assertionResults: [] }] },
      { total: 0, passed: 0, failed: 0 },
    ],
    ['a pending test', { numPassedTests: 0, numPendingTests: 1 }, {}],
    ['a skipped count', { numSkippedTests: 1 }, {}],
    ['a skipped assertion', { testResults: [{ ...suite, assertionResults: [{ status: 'skipped' }] }] }, {}],
    ['a todo test', { numPassedTests: 0, numTodoTests: 1 }, {}],
    ['another test file', { testResults: [{ ...suite, name: 'tests/other.test.ts' }] }, {}],
  ])('rejects Vitest evidence with %s', (_, overrides, counts) => {
    const stdout = JSON.stringify({ ...single, ...overrides });
    expect(parseVitestJsonResult({ status: 0, stdout })).toMatchObject({ status: 'fail', ...counts });
  });

  it('rejects unsaturated pagination evidence before an over-limit request can pass', () => {
    expect(() => assertSaturatedPage({ notes: Array.from({ length: 3 }), nextCursor: null }, 3)).toThrow(/did not saturate/);
    expect(() => assertSaturatedPage({ notes: Array.from({ length: 3 }), nextCursor: 'next' }, 3)).not.toThrow();
  });

  it('reads the saturated tag total from the finalized database instead of the site total', () => {
    const file = join(scratch(), 'site.sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE tags (id INTEGER PRIMARY KEY, key TEXT NOT NULL);
        CREATE TABLE node_tags (node_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
        INSERT INTO tags (id, key) VALUES (1, 'shared'), (2, 'small');
        INSERT INTO node_tags (node_id, tag_id) VALUES (1, 1), (2, 1), (3, 2);
      `);
    } finally {
      db.close();
    }
    expect(readTagMemberCounts(file)).toEqual(
      new Map([
        ['shared', 2],
        ['small', 1],
      ]),
    );
  });
});
