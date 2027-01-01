/** The repository fixture corpus, and the Worker entry loaded under Node. */

import { readFileSync } from 'node:fs';

import { validateArtifact, type ContentArtifact } from '../../src/lib/schema.ts';

const FIXTURE = new URL('../fixtures/valid-corpus.json', import.meta.url);

/** The repository fixture, validated the way a build validates its artifact; a fresh copy per call. */
export function fixtureArtifact(): ContentArtifact {
  return validateArtifact(JSON.parse(readFileSync(FIXTURE, 'utf8')), 'tests/fixtures/valid-corpus.json');
}

/** The Worker entry reads `self` at module scope; the stub is what lets it load in Node. */
export async function loadSnapshotWorker(): Promise<typeof import('../../src/scripts/snapshot-worker.ts')> {
  Object.defineProperty(globalThis, 'self', {
    configurable: true,
    value: { addEventListener() {}, postMessage() {} },
  });
  return import('../../src/scripts/snapshot-worker.ts');
}
