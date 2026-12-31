/**
 * Build-time hydration from the finalized snapshot.
 *
 * `snapshot-reader.ts` is the seam that decides whether the staged workspace is
 * this build's authority; `content.ts` is where that decision meets the entries.
 * These gates drive the real fixture through the real producer (`writeSnapshot`)
 * and then exercise the reader and the match predicate, with the negative
 * controls the failure mode needs: bytes that do not hash to their binding, a
 * binding beside no file, an added or removed node, and a changed edge set.
 *
 * The safe direction is the fallback, never a throw: a workspace that fails
 * either check describes some other corpus, and the artifact's producer-resolved
 * pairs are the only relationship data this process can prove belongs to the
 * content it is rendering.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

import { type ContentArtifact, type ContentEntry } from '../src/lib/schema.ts';
import { tagFacets } from '../src/lib/routes.ts';
import { snapshotRoute } from '../src/lib/snapshot.ts';
import { DatabaseSync } from '../src/lib/sqlite.ts';
import {
  hydrateEntriesWithSnapshot,
  loadSnapshotRelations,
  snapshotMatchesEntries,
} from '../src/lib/snapshot-reader.ts';
import { writeSnapshot } from '../scripts/write-snapshot.ts';
import { useScratch } from './support/scratch.ts';
import { fixtureArtifact } from './support/snapshot-fixtures.ts';

const artifact = fixtureArtifact;
const scratch = useScratch('anc-hydration-');

afterEach(() => void vi.unstubAllEnvs());

/** Write the binding file in the one shape `scripts/build-snapshot.ts` writes. */
function writeBinding(directory: string, url: string, digest: string): void {
  writeFileSync(
    join(directory, 'binding.json'),
    `${JSON.stringify({ url, digest }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Stage a workspace the way `scripts/build-snapshot.ts` does: the finalized
 * file and the binding that names the digest of its bytes.
 */
function stage(directory: string, content: ContentArtifact): void {
  const written = writeSnapshot(content, join(directory, 'snapshot.sqlite'));
  writeBinding(directory, written.url, written.digest);
}

/**
 * Re-hash a mutated snapshot and point its binding at the new bytes.
 *
 * The digest guard exists to refuse bytes the binding does not name — an
 * interrupted write or an earlier build's file. A mutation this gate performs
 * deliberately is a *new* finalized file, so it must be bound like one, or the
 * reader would (correctly) refuse to look at it and the gate would measure the
 * guard rather than the read.
 */
function rebind(directory: string): void {
  const bytes = readFileSync(join(directory, 'snapshot.sqlite'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeBinding(directory, snapshotRoute(digest), digest);
}

test('the reader returns the digest-bound edges and tag labels', () => {
  const content = artifact();
  // Authored tag order here is `Ops & SRE`, then `Node.js`; the reader's order
  // is canonical key order, so this also proves the tags came from SQLite and
  // not from the artifact's arrays.
  const note = content.entries.find((entry) => entry.slug === 'deterministic-builds')!;

  const directory = scratch();
  stage(directory, content);
  const relations = loadSnapshotRelations(directory);
  assert.ok(relations !== undefined, 'a staged, digest-bound snapshot did not load');

  assert.deepEqual(relations.outgoing.get(note.slug), ['content-contract']);
  assert.deepEqual(relations.backlinks.get(note.slug), [
    'backlink-invariant',
    'long-form-essay',
    'zh-gong-ju-lian',
  ]);

  // The projection is complete: one entry per node, each slug's labels in key
  // order, spelled exactly as `tagFacets` spells them.
  const expectedTags = new Map<string, string[]>(content.entries.map((entry) => [entry.slug, []]));
  for (const facet of tagFacets(content.entries)) {
    for (const member of facet.entries) expectedTags.get(member.slug)!.push(facet.label);
  }
  assert.equal(relations.tags.size, content.entries.length);
  for (const entry of content.entries) {
    assert.deepEqual(
      relations.tags.get(entry.slug),
      expectedTags.get(entry.slug),
      `tags for ${entry.slug} do not match the fixture projection`,
    );
  }

  // The facets are the DB's own rows — key, label, and members — which is
  // what the static tag routes render from.
  assert.deepEqual(
    relations.tagFacets.map((facet) => ({ key: facet.key, label: facet.label, slugs: facet.slugs })),
    tagFacets(content.entries).map((facet) => ({
      key: facet.key,
      label: facet.label,
      slugs: facet.entries.map((entry) => entry.slug).sort(),
    })),
    'the reader tag facets do not match the fixture projection',
  );
});

/** Point the binding at a digest no file in the workspace carries. */
function bindTo(directory: string, letter: string): void {
  const digest = letter.repeat(64);
  writeBinding(directory, snapshotRoute(digest), digest);
}

test.each<[string, (directory: string) => void]>([
  ['nothing staged', () => {}],
  // Nothing names these bytes as this build's, so their presence is not authority.
  ['a database without its binding', (directory) => void writeSnapshot(artifact(), join(directory, 'snapshot.sqlite'))],
  ['a binding without its database', (directory) => bindTo(directory, 'a')],
  [
    'bytes rewritten since the binding was written',
    (directory) => {
      stage(directory, artifact());
      appendFileSync(join(directory, 'snapshot.sqlite'), 'x');
    },
  ],
  [
    "the previous build's database beside a fresh binding",
    (directory) => {
      stage(directory, artifact());
      bindTo(directory, 'f');
    },
  ],
])('a workspace with %s falls back instead of throwing', (_name, prepare) => {
  const directory = scratch();
  prepare(directory);
  assert.equal(loadSnapshotRelations(directory), undefined);
});

test('the match check refuses a snapshot from a different corpus', () => {
  const content = artifact();
  const directory = scratch();
  stage(directory, content);
  const snapshot = loadSnapshotRelations(directory);
  assert.ok(snapshot !== undefined);

  assert.equal(
    snapshotMatchesEntries(content.entries, snapshot),
    true,
    'the snapshot does not match the artifact it was built from',
  );

  // A node missing on the entries' side: the artifact has dropped a note.
  const fewer = content.entries.filter((entry) => entry.slug !== 'garden-index');
  assert.equal(snapshotMatchesEntries(fewer, snapshot), false, 'a missing node did not refuse the snapshot');

  // A node missing on the snapshot's side: the artifact has gained one.
  const added: ContentEntry = {
    slug: 'later-note',
    title: 'Later note',
    excerpt: '',
    markdown: '',
    outgoing: [],
    backlinks: [],
  };
  assert.equal(
    snapshotMatchesEntries([...content.entries, added], snapshot),
    false,
    'an added node did not refuse the snapshot',
  );

  // Same nodes, one changed link: a defective or stale projection is refused.
  const edited = structuredClone(content.entries);
  edited.find((entry) => entry.slug === 'deterministic-builds')!.outgoing = ['alias-heavy'];
  assert.equal(snapshotMatchesEntries(edited, snapshot), false, 'a changed edge did not refuse the snapshot');

  // The packaged handoff: a stripped artifact's empty arrays are not a claim
  // that the corpus has no links, so the edge comparison is skipped and the
  // snapshot supplies the edges.
  const stripped = content.entries.map((entry) => ({ ...entry, outgoing: [], backlinks: [] }));
  assert.equal(
    snapshotMatchesEntries(stripped, snapshot),
    true,
    'the stripped packaged artifact was refused the snapshot it was built with',
  );
});

test('hydration replaces edges and tags, and clears a slug the snapshot lacks', () => {
  const content = artifact();
  const directory = scratch();
  stage(directory, content);
  const snapshot = loadSnapshotRelations(directory);
  assert.ok(snapshot !== undefined);

  const hydrated = structuredClone(content.entries);
  const absent: ContentEntry = {
    slug: 'not-in-the-snapshot',
    title: 'Absent',
    excerpt: '',
    markdown: '',
    outgoing: ['content-contract'],
    backlinks: ['alias-heavy'],
    tags: ['Field Notes'],
  };
  hydrated.push(absent);
  hydrateEntriesWithSnapshot(hydrated, snapshot);

  const note = hydrated.find((entry) => entry.slug === 'deterministic-builds')!;
  assert.deepEqual(note.outgoing, ['content-contract']);
  assert.deepEqual(note.backlinks, ['backlink-invariant', 'long-form-essay', 'zh-gong-ju-lian']);
  assert.deepEqual(note.tags, ['Node.js', 'Ops & SRE']);

  assert.deepEqual(absent.outgoing, [], 'a slug the snapshot does not carry kept its IR edges');
  assert.deepEqual(absent.backlinks, []);
  assert.deepEqual(absent.tags, [], 'a slug the snapshot does not carry kept its IR tags');
});

/**
 * Load `content.ts` as a build would see it. It hydrates at module scope, so each
 * decision needs a fresh module registry with the environment set first.
 */
async function loadContent(workspace: string) {
  vi.stubEnv('CONTENT_ARTIFACT', 'tests/fixtures/valid-corpus.json');
  vi.stubEnv('SNAPSHOT_WORKSPACE', workspace);
  vi.resetModules();
  return import('../src/lib/content.ts');
}

test('content.ts hydrates only when the staged snapshot matches the artifact', async () => {
  const matching = scratch();
  stage(matching, artifact());
  // The snapshot's key order is visible in the tags, so this can only be the hydrated value.
  assert.deepEqual((await loadContent(matching)).getEntry('deterministic-builds')?.tags, ['Node.js', 'Ops & SRE']);

  // Current in the bytes sense, stale in the corpus sense: the same nodes with one changed edge.
  const edited = artifact();
  edited.entries.find((entry) => entry.slug === 'deterministic-builds')!.outgoing = ['alias-heavy'];
  const stale = scratch();
  stage(stale, edited);
  const note = (await loadContent(stale)).getEntry('deterministic-builds');
  assert.deepEqual(note?.outgoing, ['content-contract'], 'a mismatched snapshot replaced the artifact edges');
  assert.deepEqual(note?.tags, ['Ops & SRE', 'Node.js'], 'tags came from a mismatched snapshot');
});

test("the static tag route key is the snapshot's tags.key, not a re-derivation", async () => {
  const content = artifact();
  const staged = scratch();
  stage(staged, content);

  // A key no normalization of `Field Notes` can produce. If any static tag
  // surface still derived the route from `tags.label`, this value could not
  // appear; the DB row is the authority once its bytes match the binding.
  const database = new DatabaseSync(join(staged, 'snapshot.sqlite'));
  try {
    const changed = database.prepare("UPDATE tags SET key = 'renamed-route' WHERE key = 'field-notes'").run();
    assert.equal(Number(changed.changes), 1, 'the fixture no longer carries field-notes, so the mutation was inert');
  } finally {
    database.close();
  }
  rebind(staged);

  const relations = loadSnapshotRelations(staged);
  assert.ok(relations !== undefined, 'the rebound snapshot was refused');
  const renamed = relations.tagFacets.find((facet) => facet.key === 'renamed-route');
  assert.ok(renamed !== undefined, 'the reader did not carry the mutated key');
  assert.equal(renamed.label, 'Field Notes', 'the mutated facet lost its display label');
  assert.ok(renamed.slugs.length > 0, 'the mutated facet lost its members');
  assert.equal(
    relations.tagFacets.some((facet) => facet.key === 'field-notes'),
    false,
    'the reader kept the re-derived key beside the stored one',
  );

  // The negative control: the producer normalizer over the same artifact
  // yields `field-notes`, so `renamed-route` can only have come from the row.
  assert.equal(
    tagFacets(content.entries).some((facet) => facet.key === 'renamed-route'),
    false,
    'normalization produced the mutated key, so the gate proves nothing',
  );

  // The page-facing accessor — what `tags/[tag].astro`, the tag index, the
  // sitemap, and note metadata links call — reads the row, and the note's
  // label link follows it.
  const built = await loadContent(staged);
  const { publicRoutes } = await import('../src/lib/site.ts');
  assert.equal(built.tagRouteForLabel('Field Notes'), '/tags/renamed-route/', 'the note tag link did not follow the stored key');
  // The same call the sitemap makes, so the route surface is covered and not only the accessors.
  const tagRoutes = publicRoutes(built.entries, built.tagFacets())
    .map((route) => route.path)
    .filter((path) => path.startsWith('/tags/'));
  assert.ok(tagRoutes.includes('/tags/renamed-route/'), 'the route model did not carry the stored key');
  assert.equal(tagRoutes.includes('/tags/field-notes/'), false, 'the route model kept the re-derived key');
  const rendered = built.tagFacets().find((facet) => facet.key === 'renamed-route');
  assert.ok(rendered !== undefined, 'the build-facing facet index lost the stored key');
  assert.equal(rendered.label, 'Field Notes', 'the build-facing facet index lost the display label');
  // Compared as a set: the page sorts by title, the reader stores slug order.
  assert.deepEqual(rendered.entries.map((entry) => entry.slug).sort(), [...renamed.slugs].sort());
});
