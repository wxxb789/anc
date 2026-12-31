/**
 * A real snapshot marker without a site build: the producer's own
 * `buildSnapshotFromEntries` and `copySnapshotToOutput` over one note.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildSnapshotFromEntries } from '../../scripts/build-snapshot.ts';
import { copySnapshotToOutput } from '../../scripts/copy-snapshot.ts';
import { contentEntry } from './entry.ts';
import { withScratchSync } from './scratch.ts';
import type { ContentEntry } from '../../src/lib/schema.ts';

/** Make `directory` what `anc preview` recognises as a built site: an index page and one snapshot. */
export function markBuiltSite(
  directory: string,
  entries: readonly ContentEntry[] = [contentEntry('note')],
): { directory: string; nodes: number } {
  writeFileSync(join(directory, 'index.html'), '<h1>built</h1>\n', 'utf8');
  return withScratchSync('anc-marker-', (workspace) => {
    const { nodes } = buildSnapshotFromEntries([...entries], workspace);
    copySnapshotToOutput(directory, workspace);
    return { directory, nodes };
  });
}
