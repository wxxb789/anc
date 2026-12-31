/** Follow a paginated snapshot operation to exhaustion, checking the cursor contract on the way. */

import assert from 'node:assert/strict';

import type { NoteSummary } from '../../src/lib/snapshot-queries.ts';

export interface Page {
  notes: readonly NoteSummary[];
  nextCursor: string | null;
}

export function walkPages(fetchPage: (cursor: string | null) => Page): { sizes: number[]; notes: NoteSummary[] } {
  const sizes: number[] = [];
  const notes: NoteSummary[] = [];
  let cursor: string | null = null;
  do {
    const page = fetchPage(cursor);
    sizes.push(page.notes.length);
    notes.push(...page.notes);
    // The contract's cursor is the last *returned* slug. A cursor built from the
    // `pageSize + 1` lookahead row would skip that row on the next page.
    if (page.nextCursor !== null) {
      assert.equal(page.nextCursor, page.notes.at(-1)?.slug, 'nextCursor is not the last returned slug');
    }
    cursor = page.nextCursor;
    assert.ok(sizes.length <= 1000, 'the walk never reached a null continuation');
  } while (cursor !== null);
  return { sizes, notes };
}
