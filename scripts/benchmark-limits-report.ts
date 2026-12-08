/**
 * Report schema, Vitest JSON evidence parsing, path scrubbing, exit-code
 * judgment, and stream summaries for `scripts/benchmark-limits.ts`.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../src/lib/snapshot-queries.ts';
import { GLOBAL_NODE_LIMIT, LOCAL_NODE_LIMIT } from '../src/lib/graph-selection.ts';
import { WORKER_LIMITS } from '../src/lib/worker-protocol.ts';
import type { BenchmarkBrowserReport } from './benchmark-browser.ts';
import type { CandidateIdentity } from './benchmark-candidate.ts';
import { hostIdentity, ROOT } from './benchmark-host.ts';
import type { RepositoryIdentity } from './benchmark-identity.ts';
import {
  DEADLINE_MARGIN_MS,
  HOVER_DELAY_MS,
  type BodyDeliveryObservation,
  type ProbeReply,
} from './benchmark-limits-harness.ts';
import { REQUIRED_CONTROL_IDS, type ControlRecord } from './benchmark-limits-controls.ts';

const CLIENT_BOUND_TEST_PATH = 'tests/snapshot-client.test.ts';
const CLIENT_BOUND_TEST_FILE = resolve(ROOT, CLIENT_BOUND_TEST_PATH);

export interface ClientBoundTest {
  status: 'pass' | 'fail';
  total: number | null;
  passed: number | null;
  failed: number | null;
  detail: string;
}

export interface VitestJsonRun {
  status: number | null;
  stdout: string;
}

export interface LimitAssetIdentity {
  name: string;
  sha256: string;
  bytes: number;
}

export interface LimitAssets {
  snapshot: LimitAssetIdentity;
  wasm: LimitAssetIdentity;
  worker: LimitAssetIdentity;
}

export interface LimitsCandidate {
  gitHead: string | null;
  worktreeDirty: boolean;
  changedFiles: number;
  packageVersion: string;
  repository: RepositoryIdentity | null;
  repositoryHead: CandidateIdentity['repositoryHead'] | null;
  repositoryTree: CandidateIdentity['repositoryTree'] | null;
  cli: CandidateIdentity['cli'] | null;
  installedPackage: CandidateIdentity['installedPackage'] | null;
  installedPackageTree: CandidateIdentity['installedPackageTree'] | null;
  runtimeDependencyTree: CandidateIdentity['runtimeDependencyTree'] | null;
  lockfile: CandidateIdentity['lockfile'] | null;
  tarball: CandidateIdentity['tarball'] | null;
  runtime: CandidateIdentity['runtime'] | null;
  assets: LimitAssets | null;
}

export interface LimitsFailure {
  phase: string;
  message: string;
}

export interface LimitsReport {
  kind: 'anc-limits-benchmark';
  generatedAt: string;
  instrument: {
    sources: Record<string, string>;
    repository: RepositoryIdentity | null;
  };
  candidate: LimitsCandidate;
  host: {
    platform: string;
    osType: string;
    osRelease: string;
    arch: string;
    cpus: number;
    totalMemoryBytes: number;
  };
  browser: {
    engine: string | null;
    version: string | null;
    requestedDevice: string | null;
    profile: BenchmarkBrowserReport | null;
    network: string;
  };
  corpus: Record<string, unknown> | null;
  workload: Record<string, unknown> | null;
  policies: Record<string, number>;
  readiness: Record<string, unknown> | null;
  controls: ControlRecord[];
  limitations: string[];
  clientBoundTest: ClientBoundTest | null;
  failures: LimitsFailure[];
  elapsedSeconds: number;
}

function testCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Parse Vitest JSON reporter output, failing closed on missing/malformed/partial runs. */
export function parseVitestJsonResult(run: VitestJsonRun): ClientBoundTest {
  const failed = (detail: string): ClientBoundTest => ({
    status: 'fail',
    total: null,
    passed: null,
    failed: null,
    detail,
  });
  const exitDetail = `exit=${run.status}`;
  const start = run.stdout.indexOf('{');
  if (start < 0) return failed(`${exitDetail}; missing Vitest JSON reporter output`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout.slice(start));
  } catch {
    return failed(`${exitDetail}; malformed Vitest JSON reporter output`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    return failed(`${exitDetail}; Vitest JSON reporter output was not an object`);
  }
  const report = parsed as {
    success?: unknown;
    numTotalTests?: unknown;
    numPassedTests?: unknown;
    numFailedTests?: unknown;
    numPendingTests?: unknown;
    numSkippedTests?: unknown;
    numTodoTests?: unknown;
    testResults?: unknown;
  };
  if (
    typeof report.success !== 'boolean' ||
    !testCount(report.numTotalTests) ||
    !testCount(report.numPassedTests) ||
    !testCount(report.numFailedTests) ||
    !testCount(report.numPendingTests) ||
    (report.numSkippedTests !== undefined && !testCount(report.numSkippedTests)) ||
    !testCount(report.numTodoTests)
  ) {
    return failed(`${exitDetail}; incomplete Vitest JSON reporter output`);
  }

  const targetPath = process.platform === 'win32' ? CLIENT_BOUND_TEST_FILE.toLowerCase() : CLIENT_BOUND_TEST_FILE;
  const testResults = Array.isArray(report.testResults) ? report.testResults : [];
  const targetResult = testResults.find((result) => {
    if (result === null || typeof result !== 'object') return false;
    const name = (result as { name?: unknown }).name;
    if (typeof name !== 'string') return false;
    const candidate = resolve(ROOT, name);
    return (process.platform === 'win32' ? candidate.toLowerCase() : candidate) === targetPath;
  }) as { assertionResults?: unknown; status?: unknown } | undefined;
  const assertions =
    targetResult !== undefined && Array.isArray(targetResult.assertionResults)
      ? targetResult.assertionResults
      : [];
  const fullyPassed =
    run.status === 0 &&
    report.success &&
    report.numTotalTests > 0 &&
    report.numPassedTests === report.numTotalTests &&
    report.numFailedTests === 0 &&
    report.numPendingTests === 0 &&
    (report.numSkippedTests ?? 0) === 0 &&
    report.numTodoTests === 0 &&
    testResults.length === 1 &&
    targetResult?.status === 'passed' &&
    assertions.length === report.numTotalTests &&
    assertions.every(
      (assertion) =>
        assertion !== null &&
        typeof assertion === 'object' &&
        (assertion as { status?: unknown }).status === 'passed',
    );
  return {
    status: fullyPassed ? 'pass' : 'fail',
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    detail: `${exitDetail}; success=${report.success}; pending=${report.numPendingTests}; skipped=${report.numSkippedTests ?? 0}; todo=${report.numTodoTests}`,
  };
}

/** Read Vitest 5 `--outputFile` JSON report, failing closed on missing, unreadable, or empty files. */
export function parseVitestJsonReportFile(outputFile: string, status: number | null): ClientBoundTest {
  let report: string;
  try {
    report = readFileSync(outputFile, 'utf8');
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const reason = code === 'ENOENT' ? 'missing' : `unreadable${typeof code === 'string' ? ` (${code})` : ''}`;
    return {
      status: 'fail',
      total: null,
      passed: null,
      failed: null,
      detail: `exit=${status}; ${reason} Vitest JSON reporter output file`,
    };
  }
  if (report.trim() === '') {
    return {
      status: 'fail',
      total: null,
      passed: null,
      failed: null,
      detail: `exit=${status}; empty Vitest JSON reporter output file`,
    };
  }
  return parseVitestJsonResult({ status, stdout: report });
}

/** Run the Node-level pending-bound gate (`tests/snapshot-client.test.ts`) and parse its JSON report. */
export function runClientBoundTest(): ClientBoundTest {
  const directory = mkdtempSync(join(tmpdir(), 'anc-client-bound-'));
  try {
    const outputFile = join(directory, 'vitest.json');
    const run = spawnSync(
      'pnpm',
      ['exec', 'vitest', 'run', CLIENT_BOUND_TEST_PATH, '--reporter=json', `--outputFile=${outputFile}`],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 300_000,
      },
    );
    return parseVitestJsonReportFile(outputFile, run.status);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function benchmarkExitCode(
  controls: readonly Pick<ControlRecord, 'id' | 'status'>[],
  clientBoundTest: Pick<ClientBoundTest, 'status'>,
): 0 | 1 {
  if (controls.length !== REQUIRED_CONTROL_IDS.length || clientBoundTest.status !== 'pass') return 1;
  const observed = new Set(controls.map((control) => control.id));
  const complete =
    observed.size === REQUIRED_CONTROL_IDS.length && REQUIRED_CONTROL_IDS.every((id) => observed.has(id));
  return complete && controls.every((control) => control.status === 'pass') ? 0 : 1;
}

function emptyCandidate(): LimitsCandidate {
  return {
    gitHead: null,
    worktreeDirty: false,
    changedFiles: 0,
    packageVersion: 'unknown',
    repository: null,
    repositoryHead: null,
    repositoryTree: null,
    cli: null,
    installedPackage: null,
    installedPackageTree: null,
    runtimeDependencyTree: null,
    lockfile: null,
    tarball: null,
    runtime: null,
    assets: null,
  };
}

export function createLimitsReportSkeleton(): LimitsReport {
  return {
    kind: 'anc-limits-benchmark',
    generatedAt: new Date().toISOString(),
    instrument: { sources: {}, repository: null },
    candidate: emptyCandidate(),
    host: hostIdentity(),
    browser: {
      engine: null,
      version: null,
      requestedDevice: null,
      profile: null,
      network: 'loopback static server; no network throttling',
    },
    corpus: null,
    workload: null,
    policies: {
      ...WORKER_LIMITS,
      defaultPageSize: DEFAULT_PAGE_SIZE,
      maxPageSize: MAX_PAGE_SIZE,
      localNodeLimit: LOCAL_NODE_LIMIT,
      globalNodeLimit: GLOBAL_NODE_LIMIT,
      hoverDelayMs: HOVER_DELAY_MS,
      deadlineMarginMs: DEADLINE_MARGIN_MS,
    },
    readiness: null,
    controls: [],
    limitations: [],
    clientBoundTest: null,
    failures: [],
    elapsedSeconds: 0,
  };
}

/** Scrub host filesystem paths from failure strings before writing private reports or stream output. */
export function scrubBenchmarkFailure(error: unknown, roots: readonly string[] = []): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const root of [ROOT, ...roots]) {
    if (root === '') continue;
    text = text.split(root).join('<host-path>');
    text = text.split(root.replaceAll('\\', '/')).join('<host-path>');
  }
  return text
    .replace(/[A-Za-z]:[\\/][^\r\n"'`]+/g, '<host-path>')
    .replace(/(^|[\s("'`])\/(?:[^\s"'`]+\/)+[^\s"'`]+/g, '$1<host-path>');
}

export function recordLimitsFailure(
  report: LimitsReport,
  phase: string,
  error: unknown,
  roots: readonly string[] = [],
): void {
  report.failures.push({ phase, message: scrubBenchmarkFailure(error, roots) });
}

/** Compact path-free numeric summary line for one control record. */
export function summarizeControl(control: ControlRecord): string {
  const observations = control.observations;
  switch (control.id) {
    case REQUIRED_CONTROL_IDS[0]:
    case REQUIRED_CONTROL_IDS[1]: {
      const delivery = observations['delivery'] as BodyDeliveryObservation | undefined;
      return `body=${observations['bodyBytes']} written=${delivery?.bytesWritten ?? '?'} aborted=${delivery?.peerAborted ?? '?'} cap=${observations['capBytes']} code=${(observations['firstReply'] as ProbeReply | undefined)?.code ?? '?'} wasmCalls=${(observations['workerWasm'] as { calls?: number } | undefined)?.calls ?? '?'}`;
    }
    case REQUIRED_CONTROL_IDS[2]:
      return `deadline=${observations['deadlineMs']}ms elapsed=${observations['elapsedMs']}ms terminations=${(observations['whileStalled'] as { terminations?: number } | undefined)?.terminations ?? '?'}`;
    case REQUIRED_CONTROL_IDS[3]:
      return `deadline=${observations['deadlineMs']}ms elapsed=${observations['elapsedMs']}ms dropped=${(observations['blocked'] as { dropped?: number } | undefined)?.dropped ?? '?'}`;
    case REQUIRED_CONTROL_IDS[4]:
      return `mode=${observations['mode']} pageSize=${observations['requestedPageSize']} returned=${observations['returnedNotes']} max=${observations['maxPageSize']}`;
    case REQUIRED_CONTROL_IDS[5]: {
      const local = observations['local'] as { shown?: number; omitted?: number } | undefined;
      const global = observations['global'] as { shown?: number; omitted?: number } | undefined;
      return `local=${local?.shown ?? '?'}/${(local?.shown ?? 0) + (local?.omitted ?? 0)} global=${global?.shown ?? '?'}/${(global?.shown ?? 0) + (global?.omitted ?? 0)}`;
    }
    case REQUIRED_CONTROL_IDS[6]:
      return `bound=${observations['maxPendingRequests']} rejected=${String(observations['rejectedCode'])} admitted=${(observations['atBound'] as { admitted?: number } | undefined)?.admitted ?? '?'}`;
    default:
      return '';
  }
}

export function writeAndSummarizeLimitsReport(
  report: LimitsReport,
  reportPath: string,
  workspace: string | undefined,
): void {
  const failureRoots = workspace === undefined ? [] : [workspace];
  report.controls = report.controls.map((control) => ({
    ...control,
    ...(control.failure === undefined ? {} : { failure: scrubBenchmarkFailure(control.failure, failureRoots) }),
  }));
  const reportBody = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(reportPath, reportBody, 'utf8');
  const digest = createHash('sha256').update(reportBody).digest('hex');

  const passed = report.controls.filter((control) => control.status === 'pass').length;
  const failed = report.controls.filter((control) => control.status === 'fail').length;
  const notImplemented = report.controls.filter((control) => control.status === 'not-implemented').length;
  console.log(
    `benchmark-limits: ${report.controls.length} controls, ${passed} pass, ${failed} fail, ${notImplemented} not-implemented, ${report.failures.length} setup failures`,
  );
  for (const control of report.controls) {
    const summary = summarizeControl(control);
    const failure =
      control.status === 'fail' && control.failure !== undefined
        ? ` (${scrubBenchmarkFailure(control.failure, failureRoots)})`
        : '';
    console.log(`  ${control.id}: ${control.status}${summary === '' ? '' : ` [${summary}]`}${failure}`);
  }
  if (report.clientBoundTest !== null) {
    console.log(`client-bound-test: ${report.clientBoundTest.status} (${report.clientBoundTest.detail})`);
  }
  console.log(`report sha256: ${digest}`);
}
