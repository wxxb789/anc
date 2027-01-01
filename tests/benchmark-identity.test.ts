import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  assertRepositoryIdentityClean,
  assertRepositoryIdentityStable,
  benchmarkReportDirectory,
  repositoryIdentity,
} from '../scripts/benchmark-identity.ts';
import { git, templateRepo } from './support/git.ts';
import { useScratch, writeText } from './support/scratch.ts';

const HELPER = 'tests/support/browser-site.ts';
const scratch = useScratch('anc-benchmark-identity-');
const copyRepository = templateRepo({
  '.gitignore': 'ignored.txt\n',
  [HELPER]: 'export const asset = true;\n',
});
const repositoryFixture = (): string => copyRepository(scratch());
const editHelper = (directory: string): void => {
  writeText(directory, HELPER, 'export const asset = false;\n');
};

describe('benchmark repository identity', () => {
  it('resolves the private report directory through Git', () => {
    const directory = repositoryFixture();
    const gitPath = git(directory, 'rev-parse', '--git-path', 'publish-report').trim();

    expect(benchmarkReportDirectory(directory)).toBe(resolve(directory, gitPath));
  });

  it('covers tracked and nonignored untracked files, not ignored ones, and refuses a dirty tree', () => {
    const directory = repositoryFixture();
    writeFileSync(join(directory, 'untracked-support.ts'), 'export const support = true;\n', 'utf8');
    writeFileSync(join(directory, 'ignored.txt'), 'ignored before\n', 'utf8');

    const first = repositoryIdentity(directory);

    expect(first.files).toBe(3);
    expect(first.worktreeDirty).toBe(true);
    expect(first.scope).toMatch(/tracked files and nonignored untracked regular files/);
    expect(() => assertRepositoryIdentityClean(first)).toThrow(/clean repository identity before workloads/);

    writeFileSync(join(directory, 'ignored.txt'), 'ignored after\n', 'utf8');
    expect(repositoryIdentity(directory).sha256).toBe(first.sha256);

    editHelper(directory);
    expect(repositoryIdentity(directory).sha256).not.toBe(first.sha256);
  });

  it('accepts a clean identity and refuses a change at a named material boundary', () => {
    const directory = repositoryFixture();
    const baseline = repositoryIdentity(directory);

    expect(assertRepositoryIdentityClean(baseline)).toBe(baseline);
    expect(() => assertRepositoryIdentityStable(baseline, directory, 'before build')).not.toThrow();

    editHelper(directory);

    expect(() => assertRepositoryIdentityStable(baseline, directory, 'after build')).toThrow(
      /benchmark identity drift detected at after build/,
    );
  });
});
