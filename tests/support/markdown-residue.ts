/** Run the shipped residue scan over one rendered fragment. */

import assert from 'node:assert/strict';

import { scanResidue } from '../../scripts/scan-residue.ts';
import { withScratchSync, writeText } from './scratch.ts';

export function residueFor(html: string): string[] {
  return withScratchSync('anc-residue-', (root) => {
    writeText(root, 'index.html', `<!doctype html><html lang="en"><body>${html}</body></html>`);
    const { findings, scannedCount } = scanResidue(root);
    assert.ok(scannedCount > 0, 'the residue scan inspected nothing');
    return findings;
  });
}
