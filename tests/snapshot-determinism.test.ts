/**
 * Determinism of the public snapshot producer.
 *
 * `docs/goals/archive/0002-consistent-static-relationships.md` requires that two
 * fresh builds and shuffled discovery under one toolchain produce identical DB
 * bytes, while changed public metadata changes the projection and a body-only
 * edit leaves it unchanged. `writeSnapshot` is the producer under test.
 *
 * Every variant is compared against one base snapshot, validated the way a real
 * build validates its artifact, and asserted to differ from the fixture first: a
 * no-op mutation would leave a green byte comparison that measured nothing.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { beforeAll, test } from 'vitest';

import { validateArtifact, type ContentArtifact, type ContentEntry } from '../src/lib/schema.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { useScratch } from './support/scratch.ts';
import { fixtureArtifact } from './support/snapshot-fixtures.ts';

const scratch = useScratch('anc-determinism-', 'all');
const COUNTED = ['nodes', 'edges', 'tags', 'node_tags'] as const;

interface Variant {
  bytes: Buffer;
  digest: string;
  counts: Record<(typeof COUNTED)[number], number>;
}

let directory: string;
let base: Variant;
let written = 0;

function write(content: ContentArtifact): Variant {
  const path = join(directory, `${(written += 1)}.sqlite`);
  const result = writeSnapshot(validateArtifact(content, `variant ${written}`), path);
  const bytes = readFileSync(path);
  assert.equal(result.size, bytes.length, 'the returned size does not match the bytes');
  assert.equal(result.digest, createHash('sha256').update(bytes).digest('hex'), 'the digest does not hash the bytes');
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const counts = Object.fromEntries(
      COUNTED.map((table) => [table, Number(database.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()!['c'])]),
    ) as Variant['counts'];
    return { bytes, digest: result.digest, counts };
  } finally {
    database.close();
  }
}

beforeAll(() => {
  directory = scratch();
  base = write(fixtureArtifact());
});

test('two fresh snapshot builds of one corpus are byte-identical', () => {
  const again = write(fixtureArtifact());
  assert.deepEqual(again.bytes, base.bytes, 'two fresh builds of one corpus differ');
  assert.equal(again.digest, base.digest);
  // Non-vacuity: the compared file actually carries a projection.
  assert.equal(base.counts.nodes, fixtureArtifact().entries.length);
  assert.ok(base.counts.edges > 0, 'the fixture projects no edges, so byte identity proves nothing about relations');
});

function entryOf(content: ContentArtifact, slug: string): ContentEntry {
  const entry = content.entries.find((candidate) => candidate.slug === slug);
  assert.ok(entry !== undefined, `fixture no longer carries "${slug}"`);
  return entry;
}

const MUTATIONS: readonly {
  name: string;
  mutate: (content: ContentArtifact) => void;
  /** `false`: the edit is outside the projection and must not reach the bytes. */
  changes: boolean;
  /** Expected row-count differences against the base. */
  rows?: Partial<Variant['counts']>;
}[] = [
  {
    name: 'shuffled discovery order',
    changes: false,
    mutate: (content) => {
      content.entries.sort((a, b) => a.slug.length - b.slug.length || (a.slug < b.slug ? 1 : -1));
    },
  },
  {
    name: 'a changed title',
    changes: true,
    mutate: (content) => {
      entryOf(content, 'minimal-note').title += ' (revised)';
    },
  },
  {
    name: 'a changed excerpt',
    changes: true,
    mutate: (content) => {
      entryOf(content, 'minimal-note').excerpt = 'A different summary of the same note.';
    },
  },
  {
    // `minimal-note` declares none, so the producer stored the fallback.
    name: 'a declared language replacing the fallback',
    changes: true,
    mutate: (content) => {
      entryOf(content, 'minimal-note').language = 'fr';
    },
  },
  {
    // Storage is ordinal: the authored sequence is the metadata.
    name: 'a reordered alias set',
    changes: true,
    mutate: (content) => {
      const entry = entryOf(content, 'garden-index');
      entry.aliases = [...entry.aliases!].reverse();
    },
  },
  {
    // The label survives on other notes, so only the membership goes.
    name: 'a removed tag membership',
    changes: true,
    rows: { node_tags: -1, tags: 0 },
    mutate: (content) => {
      const entry = entryOf(content, 'table-heavy-comparison');
      entry.tags = entry.tags!.slice(0, -1);
    },
  },
  {
    name: 'a new tag label',
    changes: true,
    rows: { node_tags: 1, tags: 1 },
    mutate: (content) => {
      entryOf(content, 'minimal-note').tags = ['Determinism Probe'];
    },
  },
  {
    // The control for this one is every other changing row: the comparison can see a difference.
    name: 'a body-only edit',
    changes: false,
    mutate: (content) => {
      entryOf(content, 'deterministic-builds').markdown += '\nA sentence outside every projected field.\n';
    },
  },
];

test.each(MUTATIONS)('$name: bytes change = $changes', ({ mutate, changes, rows = {} }) => {
  const content = fixtureArtifact();
  mutate(content);
  assert.notDeepEqual(content, fixtureArtifact(), 'the mutation was a no-op');
  const variant = write(content);
  assert.equal(!variant.bytes.equals(base.bytes), changes);
  for (const [table, delta] of Object.entries(rows)) {
    const name = table as keyof Variant['counts'];
    assert.equal(variant.counts[name] - base.counts[name], delta, `${table} row count`);
  }
});
