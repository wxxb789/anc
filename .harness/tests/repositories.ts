/**
 * Scratch directories and template repositories for the cache and selection
 * tests. Nearly all their time is spent waiting on `git` and runner processes,
 * so they run concurrently (`bun:test`; `node:test` under Bun cannot), and
 * state they share is built once and copied, never mutated in place.
 */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'bun:test';

import { runCommand } from '../lib/process.ts';

/** Bun's default of 5s is too tight for a test that queues behind its neighbours' processes. */
const TIMEOUT_MS = 120_000;
export const concurrently = (name: string, body: () => Promise<void>) => test.concurrent(name, body, TIMEOUT_MS);

/** Cleared `CI`, so these gates measure the local cache on a CI runner too. */
export const LOCAL: NodeJS.ProcessEnv = { ...process.env, CI: '' };

const scratch: string[] = [];
/** For each file's `afterAll`: a hook registered here would cover only the first file to import this module. */
export function removeScratch(): void {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  templates.clear();
}

export function scratchDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'anc-harness-cache-'));
  scratch.push(directory);
  return directory;
}

export function write(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text, 'utf8');
  }
}

/** A directory built once per distinct `name`, then copied: process spawns dominate these tests. */
const templates = new Map<string, Promise<string>>();
export async function copyOf(name: string, build: (root: string) => Promise<void>): Promise<string> {
  let template = templates.get(name);
  if (template === undefined) {
    const root = scratchDirectory();
    template = build(root).then(() => root);
    templates.set(name, template);
  }
  const copy = scratchDirectory();
  cpSync(await template, copy, { recursive: true });
  return copy;
}

export async function initialize(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  write(root, {
    '.gitignore': 'node_modules/\nignored.txt\nruns.log\ndist/\nsrc/data/content.json\n',
    'node_modules/.pnpm/lock.yaml': 'installed: 1\n',
    ...files,
  });
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const outcome = await runCommand({ command: ['git', ...args], cwd: root, timeoutMs: 60_000 });
    assert.equal(outcome.status, 0, outcome.output);
  }
}

export function repository(files: Readonly<Record<string, string>>): Promise<string> {
  return copyOf(JSON.stringify(files), (root) => initialize(root, files));
}
