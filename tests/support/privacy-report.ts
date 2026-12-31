/** The build report as a user finds it: asked of git exactly as the writer asks. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { git } from './git.ts';

export interface BuildReport {
  version: number;
  generator: string;
  status: string;
  counts: { discovered: number; published: number; dropped: number };
  dropped: { path: string; reason: string; collidedWith?: string }[];
  failure: { code: string; detail: string } | null;
}

export function reportPath(cwd: string): string {
  const answer = git(cwd, 'rev-parse', '--git-path', 'publish-report/content-report.json');
  return resolve(cwd, answer.trim().split('\n').at(-1)!);
}

export function readReport(cwd: string): BuildReport {
  return JSON.parse(readFileSync(reportPath(cwd), 'utf8')) as BuildReport;
}
