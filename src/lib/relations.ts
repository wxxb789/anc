/**
 * Derived relationships: what a note is *near*, when nothing links it there.
 *
 * The artifact carries two authored edge sets — `outgoing` and `backlinks` —
 * and `checkCorpus` proves they are exact inverses of each other. Everything in
 * this module is the other kind of relationship: not an edge somebody wrote,
 * but an adjacency computed from public metadata. The two must never be
 * confused on the page, which is why they render under separate headings and
 * why the derived list says on its face that it is derived.
 *
 * Pure, like `routes.ts`: nothing here imports the artifact. Callers pass the
 * corpus in, so every rule below is exercisable against synthetic fixtures
 * without building the site.
 */

import type { ContentEntry } from './schema.ts';
import {
  byTitleThenSlug,
  collectionFacetsFor,
  tagFacetsFor,
  type Facet,
} from './routes.ts';

/**
 * The shared title-then-slug comparator, owned by `routes.ts` and re-exported so
 * this module's callers keep one import. It used to be restated here and held
 * to agreement by a test; one definition makes the agreement structural.
 */
export { byTitleThenSlug };

/**
 * Resolve an edge list to the notes it names, in a stable reader order.
 *
 * Requirements section 13.1 asks for a stable sort order. The artifact stores
 * both edge lists sorted by slug — which is what makes the corpus invariant
 * cheap to check and is meaningless to a reader, since a slug is a URL segment
 * and the reader is looking at titles. Sorting by title here is the display
 * decision; the artifact's order is unchanged.
 *
 * An unresolvable slug is skipped rather than rendered as a dead link.
 * `checkCorpus` already proves every edge resolves to a published entry, so
 * this is unreachable through the validated loader — but this function is pure
 * and fixture-driven, and a list of links must not depend on its caller having
 * validated first.
 */
export function notesForSlugs(
  slugs: readonly string[],
  lookup: (slug: string) => ContentEntry | undefined,
): ContentEntry[] {
  return slugs
    .map(lookup)
    .filter((entry): entry is ContentEntry => entry !== undefined)
    .sort(byTitleThenSlug);
}

/**
 * How many related notes a page may list.
 *
 * Requirements section 9.2 item 10 requires the list to be bounded, and the
 * number is chosen for the reader rather than for the data: a suggestion list
 * longer than this stops being a suggestion and becomes a second index of the
 * site, which the tag pages already are. Five also keeps the section inside one
 * screen at 320 px.
 */
export const RELATED_LIMIT = 5;



/**
 * Which tag groups each note belongs to, computed once per facet index.
 *
 * Both functions below ask "what does this note share a tag with", and the
 * answer is derivable from the same index the tag routes render. Without this
 * index each call scanned every facet with `.some(...)` for the note's slug —
 * notes × tags per page, which Goal 0015 measured as the second half of the
 * 10,000-note build's quadratic work.
 *
 * Keyed on the facet array a caller passed, because the build path may pass the
 * snapshot's own rows (`content.ts`) while fixtures pass `tagFacetsFor`'s — two
 * indices, two answers, and a note must be judged against the index it was
 * given. Membership is the inverse of `Facet.entries`, so it cannot disagree
 * with the pages a reader sees. The array is the cache key; a caller must not
 * mutate a facet index after passing it here.
 */
const facetsByNote = new WeakMap<readonly Facet[], Map<string, Facet[]>>();

function membershipOf(facets: readonly Facet[]): Map<string, Facet[]> {
  const cached = facetsByNote.get(facets);
  if (cached !== undefined) return cached;
  const membership = new Map<string, Facet[]>();
  for (const facet of facets) {
    for (const entry of facet.entries) {
      const groups = membership.get(entry.slug);
      if (groups === undefined) membership.set(entry.slug, [facet]);
      else groups.push(facet);
    }
  }
  facetsByNote.set(facets, membership);
  return membership;
}

/**
 * The published tag groups this note belongs to.
 *
 * `facets` is the same index the tag routes render — the snapshot's own rows on
 * the build path (`content.ts`), the producer normalization otherwise — so
 * "shares a tag" here names exactly the pages the site publishes, and grouping
 * never independently renormalizes what those pages show.
 */
function sharedFacets(entry: ContentEntry, facets: readonly Facet[]): Facet[] {
  return membershipOf(facets).get(entry.slug) ?? [];
}

/**
 * Notes related to this one, most related first.
 *
 * **The rule.** A candidate is related when it shares at least one tag. It is
 * ranked by its **rarest shared tag**: the tag that groups the fewest notes,
 * with the smaller group ranking higher. Two candidates whose rarest shared tag
 * is the same size are ordered by how many tags they share, then by a shared
 * collection, then title, then slug.
 *
 * **Why the rarest tag rather than a sum of weights.** Summing per-tag rarity
 * was the first version and it is not the rule anyone would state: two tags of
 * 3 notes each outrank one tag of 2, so a candidate sharing several
 * middle-frequency tags beats the one candidate sharing the tag that actually
 * distinguishes this note. Taking the minimum makes the ranking say exactly
 * what the page says it says — a claim in prose that the code does not
 * implement is worse than a cruder rule.
 *
 * **Why rarity at all.** On the fixture corpus the tag `Field Notes` is on 20
 * of 32 notes. Ranking by a plain count of shared tags makes "related" mean
 * "also a note": measured on that corpus, `alias-heavy` and `undated-note-b`
 * take 21 of the 89 top-three placements between them — a quarter of every
 * suggestion on the site is one of two notes — because those two carry the two
 * commonest tags and nothing else. A tag that groups three notes should count
 * for more than one that groups two thirds of the site.
 *
 * **Why tags and not shared neighbours.** Shared neighbours were the other
 * candidate in the ticket. They are already on the page: the two sections above
 * this one render exactly the notes this one links to and is linked from, so a
 * derivation over the same edges would mostly restate them. Tags are the only
 * public grouping the artifact carries that the authored edges do not already
 * express. Shared collection is kept, but as a tiebreak rather than as a source
 * of candidates — a collection is coarse (three of them cover 28 of the 32
 * fixture notes), so as a source it would list arbitrary collection members as
 * "related".
 *
 * **What is excluded.** The note itself, and every note already named by
 * `outgoing` or `backlinks`. Those render immediately above, and suggesting a
 * page the reader can see two lines up is noise. That exclusion is what makes
 * this a *fallback* list rather than a third edge list — and it is why the
 * empty state must not claim nothing shares a tag: everything that does may
 * simply be linked already. {@link hasTagPeer} answers that question so the
 * page can say which of the two it is.
 *
 * Grouping comes from the facet index the caller passes — the snapshot's own
 * tag rows on the build path, `content.ts`'s `tagFacets()`, and the producer
 * normalization otherwise — rather than from a second pass over `entry.tags`,
 * so "shares a tag" means exactly what "appears on the same tag page" means:
 * `Gardening` and `gardening` are one tag here because they are one tag there.
 * A private second normalization would let a note be listed as related on a tag
 * the site never publishes.
 *
 * **The rule below is also stated to the reader, and that prose is not here.**
 * It lives in `Translation.relatedDerivation`, in both languages, because it is
 * chrome and chrome is per document since TK-16. It used to sit beside this
 * comparator because the first version of this module shipped a page stating a
 * rule the ranking did not implement — the prose said "rarest tag first" while
 * the code summed weights, so two middling tags beat one rare one.
 *
 * So: **if you change the ranking below, change `relatedDerivation` in both
 * locales of `src/lib/translations.ts`.** Proximity was never proof the two
 * agreed — `tests/relations.test.ts` proves the rule and the gate over `dist/`
 * asserts the page renders exactly the resolved sentence — but it was the
 * reminder, and this paragraph is what replaces it.
 *
 * The membership index above turns "which tag groups is this note in" into one
 * lookup; what remains per call is the candidate set itself, which is the tags
 * the note actually carries rather than the whole corpus. The scorer's arrays
 * are keyed on the entries array, which a caller must not mutate afterwards.
 */
export function relatedNotes(
  entry: ContentEntry,
  entries: readonly ContentEntry[],
  facets: readonly Facet[] = tagFacetsFor(entries),
): ContentEntry[] {
  const excluded = new Set([entry.slug, ...entry.outgoing, ...entry.backlinks]);
  const scorer = scorerFor(entries);
  const generation = (scorer.generation += 1);
  scorer.seenCount = 0;

  for (const facet of sharedFacets(entry, facets)) {
    const size = facet.entries.length;
    for (const candidate of facet.entries) {
      if (excluded.has(candidate.slug)) continue;
      // Facets are derived from this same corpus — one entry object per slug —
      // so the object lookup hits. The slug fallback covers a facet whose
      // entries were rebuilt from equal data; the corpus position, and the
      // entry returned for it, still name that corpus's note.
      const at = scorer.index.get(candidate) ?? scorer.bySlug.get(candidate.slug);
      if (at === undefined) continue;
      if (scorer.token[at] !== generation) {
        scorer.token[at] = generation;
        scorer.rarest[at] = size;
        scorer.shared[at] = 1;
        scorer.seen[scorer.seenCount] = at;
        scorer.seenCount += 1;
        continue;
      }
      if (size < scorer.rarest[at]!) scorer.rarest[at] = size;
      scorer.shared[at]! += 1;
    }
  }

  /** Whether `other` shares the reading note's collection, as a sort key. */
  const collectionRank = (other: ContentEntry): number =>
    entry.collection !== undefined && other.collection === entry.collection ? 0 : 1;

  const ranksBefore = (a: number, b: number): boolean => {
    if (scorer.rarest[a] !== scorer.rarest[b]) return scorer.rarest[a]! < scorer.rarest[b]!;
    if (scorer.shared[a] !== scorer.shared[b]) return scorer.shared[a]! > scorer.shared[b]!;
    const left = entries[a]!;
    const right = entries[b]!;
    const collection = collectionRank(left) - collectionRank(right);
    if (collection !== 0) return collection < 0;
    return byTitleThenSlug(left, right) < 0;
  };

  // A bounded selection rather than a sort of every candidate: on a corpus
  // whose commonest tag covers thousands of notes, sorting each page's
  // candidate set is the remaining corpus-work a page should not do. Five
  // slots hold the same list the sort's first five would, in the same order.
  const chosen: number[] = [];
  for (let index = 0; index < scorer.seenCount; index += 1) {
    const at = scorer.seen[index]!;
    let slot = chosen.length;
    while (slot > 0 && ranksBefore(at, chosen[slot - 1]!)) slot -= 1;
    if (slot >= RELATED_LIMIT) continue;
    chosen.splice(slot, 0, at);
    if (chosen.length > RELATED_LIMIT) chosen.pop();
  }
  return chosen.map((at) => entries[at]!);
}

/**
 * Reusable scoring arrays for one corpus.
 *
 * A per-call `Map<string, {…}>` allocated one object per candidate, which on a
 * 10,000-note corpus with a shared tag is ~10,000 objects on each of ~10,000
 * pages. The arrays hold the same intermediate values by corpus position, and a
 * generation counter marks the entries visited in the current call, so one
 * allocation per corpus replaces the per-page one. Keyed on the entries array,
 * like the facet memo above, so two corpora never share scores.
 */
interface RelatedScorer {
  /** Candidate object to corpus position, for facets built from this corpus. */
  index: WeakMap<ContentEntry, number>;
  /** Slug to corpus position, for a facet rebuilt from equal entries. */
  bySlug: Map<string, number>;
  /** Which generation last visited this position. */
  token: Int32Array;
  /** The smallest shared facet seen for this candidate. */
  rarest: Int32Array;
  /** How many of the note's facets named this candidate. */
  shared: Int32Array;
  /** Corpus positions visited in this generation, in visit order. */
  seen: Int32Array;
  seenCount: number;
  generation: number;
}

const scorersByCorpus = new WeakMap<readonly ContentEntry[], RelatedScorer>();

function scorerFor(entries: readonly ContentEntry[]): RelatedScorer {
  const cached = scorersByCorpus.get(entries);
  if (cached !== undefined) return cached;
  const count = entries.length;
  const scorer: RelatedScorer = {
    index: new WeakMap(entries.map((entry, at) => [entry, at] as const)),
    bySlug: new Map(entries.map((entry, at) => [entry.slug, at] as const)),
    token: new Int32Array(count),
    rarest: new Int32Array(count),
    shared: new Int32Array(count),
    seen: new Int32Array(count),
    seenCount: 0,
    generation: 0,
  };
  scorersByCorpus.set(entries, scorer);
  return scorer;
}

/**
 * Whether any other published note shares a tag with this one, linked or not.
 *
 * This is what separates the two reasons {@link relatedNotes} returns nothing.
 * A note with no tag-sharer at all genuinely has no neighbourhood; a note whose
 * every tag-sharer is already in `outgoing` or `backlinks` has one, and it is
 * rendered in the two sections above. Saying "nothing shares a tag" in the
 * second case would be a statement the artifact contradicts, which is exactly
 * what the empty states exist to avoid.
 */
export function hasTagPeer(
  entry: ContentEntry,
  entries: readonly ContentEntry[],
  facets: readonly Facet[] = tagFacetsFor(entries),
): boolean {
  return sharedFacets(entry, facets).some((facet) =>
    // The note is in every facet `sharedFacets` returns, so a facet with more
    // than one member has a peer by construction.
    facet.entries.length > 1,
  );
}

/** The notes either side of this one within its collection. */
export interface CollectionNeighbours {
  previous?: ContentEntry;
  next?: ContentEntry;
}

/**
 * The previous and next note in this note's collection.
 *
 * The sequence is {@link collectionFacets}' own order, which is the order
 * `/collections/<key>/` lists them in — title, then slug. Any other order would
 * put the pager and the collection index in disagreement, so a reader following
 * "Next" repeatedly would walk the collection in an order its own index does
 * not show. The artifact carries no authored sequence, so ordering by date
 * would be inventing a reading order the owner never expressed, and `collection`
 * is a flat slug with no nesting behind it — TK-05c owns hierarchy.
 *
 * A note with no collection, or the only note in one, has no sequence: both
 * fields are absent and the page renders no pager. That is the "where
 * meaningful" clause of requirements section 9.2 item 12 — a pager with two
 * dead ends is chrome describing nothing.
 */
export function collectionNeighbours(
  entry: ContentEntry,
  entries: readonly ContentEntry[],
): CollectionNeighbours {
  if (entry.collection === undefined) return {};
  const indexed = collectionFacet(entries, entry.collection);
  if (indexed === undefined) return {};

  const at = indexed.positions.get(entry.slug);
  if (at === undefined) return {};
  const members = indexed.facet.entries;
  return {
    previous: at > 0 ? members[at - 1] : undefined,
    next: at + 1 < members.length ? members[at + 1] : undefined,
  };
}

/**
 * One collection facet by key, its members, and each member's position.
 *
 * A note's neighbours are asked for once per note page; a linear `.find` over
 * every collection, or a `findIndex` inside a large one, makes that quadratic.
 * The grouping itself is memoised in `routes.ts`; this adds the key lookup and
 * the positions, both keyed on the same corpus array.
 */
interface IndexedCollection {
  facet: Facet;
  positions: Map<string, number>;
}

const collectionIndexes = new WeakMap<readonly ContentEntry[], Map<string, IndexedCollection>>();

function collectionFacet(
  entries: readonly ContentEntry[],
  key: string,
): IndexedCollection | undefined {
  let index = collectionIndexes.get(entries);
  if (index === undefined) {
    index = new Map(
      collectionFacetsFor(entries).map((facet) => {
        const positions = new Map<string, number>();
        facet.entries.forEach((member, at) => positions.set(member.slug, at));
        return [facet.key, { facet, positions }] as const;
      }),
    );
    collectionIndexes.set(entries, index);
  }
  return index.get(key);
}
