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
 * A tag whose membership exceeds this is scored through its per-collection
 * index or an equivalence-class memo rather than a full posting scan.
 */
const RELATED_MEGA_TAG = 64;

/**
 * Dense integer index over one corpus, and one facet grouping for it.
 *
 * The rule needs each candidate's rarest shared tag, its shared-tag count, a
 * shared-collection flag, and title-then-slug order. Comparing those as text
 * per candidate made a page's cost follow the corpus; the arrays below make it
 * integers: entries sorted once into canonical display order, collections
 * mapped to dense ids, facets in non-decreasing membership order. Keyed on the
 * entries array and, inside it, on the facet array a caller passed — the build
 * path may pass the snapshot's own rows (`content.ts`) while fixtures pass
 * `tagFacetsFor`'s, and a note must be judged against the index it was given. A
 * caller must not mutate either array after passing it here.
 */
const relatedCorpora = new WeakMap<readonly ContentEntry[], RelatedCorpus>();

interface RelatedCorpus {
  /** Canonical display order; a position is a candidate's rank. */
  ordered: readonly ContentEntry[];
  /** Rank for an entry object of this corpus, when a facet reuses the object. */
  rankByEntry: WeakMap<ContentEntry, number>;
  /** Rank for a slug, covering facets rebuilt from equal entries. */
  rankBySlug: Map<string, number>;
  collectionIds: Map<string, number>;
  /** Dense collection id per rank; `-1` for a note without one. */
  colId: Int32Array;
  /** Exclusion marks stamped per call, replacing a per-call slug set. */
  excluded: Int32Array;
  excludedEpoch: number;
  facets: WeakMap<readonly Facet[], RelatedFacets>;
}

interface RelatedFacets {
  /** Raw facet size — the rarity score a candidate is ranked by. */
  tagFreq: Int32Array;
  /** Ranks carrying a tag, ascending. */
  postings: Int32Array[];
  /** Tag ids per rank, ascending, for membership lookups. */
  noteTags: Int32Array[];
  tagsBySlug: Map<string, Int32Array>;
  /** Mega tags split by collection, for the last-tag fast path. */
  megaByCollection: Map<number, Map<number, Int32Array>>;
  /** Candidate ranks discovered by the current call. */
  candidates: Int32Array;
  candidateRarest: Int32Array;
  candidateShared: Int32Array;
  seen: Int32Array;
  seenEpoch: number;
  /** Postings bucketed per remaining suffix, for multi-mega tiers. */
  megaTiers: Map<string, MegaTier>;
  megaTierMembers: number;
}

interface MegaTier {
  /** Ranks sharing `s` of the remaining suffix, ascending, indexed by `s`. */
  all: Int32Array[];
  byCollection: Map<number, Int32Array>[];
  maxShared: number;
}

const EMPTY_RANKS = new Int32Array(0);

/** Advance a mark generation, clearing the marks before an `Int32Array` wraps. */
function nextEpoch(marks: Int32Array, epoch: number): number {
  if (epoch >= 0x7fffffff) {
    marks.fill(0);
    return 1;
  }
  return epoch + 1;
}

function includesTag(tags: Int32Array, tag: number): boolean {
  let low = 0;
  let high = tags.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const value = tags[middle]!;
    if (value === tag) return true;
    if (value < tag) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

function relatedCorpusFor(entries: readonly ContentEntry[]): RelatedCorpus {
  const cached = relatedCorpora.get(entries);
  if (cached !== undefined) return cached;
  const ordered = [...entries].sort(byTitleThenSlug);
  const rankByEntry = new WeakMap<ContentEntry, number>();
  const rankBySlug = new Map<string, number>();
  const collectionIds = new Map<string, number>();
  const colId = new Int32Array(ordered.length);
  ordered.forEach((entry, rank) => {
    rankByEntry.set(entry, rank);
    rankBySlug.set(entry.slug, rank);
    if (entry.collection === undefined) {
      colId[rank] = -1;
      return;
    }
    let id = collectionIds.get(entry.collection);
    if (id === undefined) {
      id = collectionIds.size;
      collectionIds.set(entry.collection, id);
    }
    colId[rank] = id;
  });
  const corpus: RelatedCorpus = {
    ordered,
    rankByEntry,
    rankBySlug,
    collectionIds,
    colId,
    excluded: new Int32Array(ordered.length),
    excludedEpoch: 0,
    facets: new WeakMap(),
  };
  relatedCorpora.set(entries, corpus);
  return corpus;
}

function relatedFacetsFor(corpus: RelatedCorpus, facets: readonly Facet[]): RelatedFacets {
  const cached = corpus.facets.get(facets);
  if (cached !== undefined) return cached;
  const count = corpus.ordered.length;
  const tagFreq = new Int32Array(facets.length);
  const postings: Int32Array[] = [];
  const tagsByRank: number[][] = Array.from({ length: count }, () => []);
  const tagsBySlug = new Map<string, number[]>();
  // Size order is the traversal order: every tag discovered later groups at
  // least as many notes, which is what makes the rarest-tag cutoff monotone.
  const order = facets.map((_, at) => at).sort((left, right) => {
    const difference = facets[left]!.entries.length - facets[right]!.entries.length;
    return difference !== 0 ? difference : left - right;
  });
  for (const [tag, at] of order.entries()) {
    const facet = facets[at]!;
    tagFreq[tag] = facet.entries.length;
    const ranks: number[] = [];
    const ranksSeen = new Set<number>();
    const slugsSeen = new Set<string>();
    for (const candidate of facet.entries) {
      const rank = corpus.rankByEntry.get(candidate) ?? corpus.rankBySlug.get(candidate.slug);
      if (!slugsSeen.has(candidate.slug)) {
        slugsSeen.add(candidate.slug);
        const tags = tagsBySlug.get(candidate.slug);
        if (tags === undefined) tagsBySlug.set(candidate.slug, [tag]);
        else tags.push(tag);
      }
      if (rank === undefined || ranksSeen.has(rank)) continue;
      ranksSeen.add(rank);
      ranks.push(rank);
      tagsByRank[rank]!.push(tag);
    }
    ranks.sort((left, right) => left - right);
    postings[tag] = Int32Array.from(ranks);
  }
  const noteTags = tagsByRank.map((tags) => {
    tags.sort((left, right) => left - right);
    return Int32Array.from(tags);
  });
  for (const tags of tagsBySlug.values()) tags.sort((left, right) => left - right);
  const megaByCollection = new Map<number, Map<number, Int32Array>>();
  for (let tag = 0; tag < facets.length; tag += 1) {
    if (tagFreq[tag]! <= RELATED_MEGA_TAG) continue;
    const buckets = new Map<number, number[]>();
    for (const rank of postings[tag]!) {
      const collection = corpus.colId[rank]!;
      const bucket = buckets.get(collection);
      if (bucket === undefined) buckets.set(collection, [rank]);
      else bucket.push(rank);
    }
    megaByCollection.set(
      tag,
      new Map([...buckets].map(([collection, ranks]) => [collection, Int32Array.from(ranks)])),
    );
  }
  const index: RelatedFacets = {
    tagFreq,
    postings,
    noteTags,
    tagsBySlug: new Map([...tagsBySlug].map(([slug, tags]) => [slug, Int32Array.from(tags)])),
    megaByCollection,
    candidates: new Int32Array(count),
    candidateRarest: new Int32Array(count),
    candidateShared: new Int32Array(count),
    seen: new Int32Array(count),
    seenEpoch: 0,
    megaTiers: new Map(),
    megaTierMembers: 0,
  };
  corpus.facets.set(facets, index);
  return index;
}

/**
 * The deduplicated union of a same-frequency mega tier, bucketed by how many
 * of the remaining tags each member carries and by collection.
 *
 * Every note in one equivalence class reuses this instead of rescanning the
 * tier and asking every member about every remaining tag. The memo is bounded:
 * clearing it loses sharing, never correctness.
 */
function megaTierFor(
  corpus: RelatedCorpus,
  index: RelatedFacets,
  subjectTags: Int32Array,
  tierStart: number,
  tierEnd: number,
): MegaTier {
  const key = subjectTags.subarray(tierStart).join(',');
  const cached = index.megaTiers.get(key);
  if (cached !== undefined) return cached;
  const suffix = subjectTags.subarray(tierStart);
  const members: number[] = [];
  for (let at = tierStart; at < tierEnd; at += 1) {
    for (const rank of index.postings[subjectTags[at]!]!) members.push(rank);
  }
  members.sort((left, right) => left - right);
  let unique = 0;
  for (let at = 0; at < members.length; at += 1) {
    if (at > 0 && members[at] === members[at - 1]) continue;
    members[unique] = members[at]!;
    unique += 1;
  }
  const maxShared = suffix.length;
  const all: number[][] = Array.from({ length: maxShared + 1 }, () => []);
  const byCollection: Map<number, number[]>[] = Array.from({ length: maxShared + 1 }, () => new Map());
  for (let at = 0; at < unique; at += 1) {
    const rank = members[at]!;
    const tags = index.noteTags[rank]!;
    let shared = 0;
    for (let position = 0; position < suffix.length; position += 1) {
      if (includesTag(tags, suffix[position]!)) shared += 1;
    }
    all[shared]!.push(rank);
    const collection = corpus.colId[rank]!;
    const bucket = byCollection[shared]!;
    const ranks = bucket.get(collection);
    if (ranks === undefined) bucket.set(collection, [rank]);
    else ranks.push(rank);
  }
  const tier: MegaTier = {
    all: all.map((ranks) => Int32Array.from(ranks)),
    byCollection: byCollection.map(
      (bucket) => new Map([...bucket].map(([collection, ranks]) => [collection, Int32Array.from(ranks)])),
    ),
    maxShared,
  };
  if (index.megaTiers.size >= 64 || index.megaTierMembers + unique > 1 << 20) {
    index.megaTiers.clear();
    index.megaTierMembers = 0;
  }
  index.megaTiers.set(key, tier);
  index.megaTierMembers += unique;
  return tier;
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
 * The integer index above turns the corpus and its facets into ranks, sizes,
 * and collection ids once; a call then walks tag postings in non-decreasing
 * rarity and stops as soon as no unseen note can enter the five slots. A tag
 * larger than {@link RELATED_MEGA_TAG} is read through its collection index or
 * through the memoised union of its frequency tier, because its posting list is
 * the corpus.
 */
export function relatedNotes(
  entry: ContentEntry,
  entries: readonly ContentEntry[],
  facets: readonly Facet[] = tagFacetsFor(entries),
): ContentEntry[] {
  const corpus = relatedCorpusFor(entries);
  const index = relatedFacetsFor(corpus, facets);
  const seenEpoch = nextEpoch(index.seen, index.seenEpoch);
  index.seenEpoch = seenEpoch;
  const excludedEpoch = nextEpoch(corpus.excluded, corpus.excludedEpoch);
  corpus.excludedEpoch = excludedEpoch;

  const exclude = (slug: string): void => {
    const rank = corpus.rankBySlug.get(slug);
    if (rank !== undefined) corpus.excluded[rank] = excludedEpoch;
  };
  exclude(entry.slug);
  for (const slug of entry.outgoing) exclude(slug);
  for (const slug of entry.backlinks) exclude(slug);

  const subjectTags = index.tagsBySlug.get(entry.slug) ?? EMPTY_RANKS;
  const subjectCollection =
    entry.collection === undefined ? -1 : (corpus.collectionIds.get(entry.collection) ?? -1);
  const candidates = index.candidates;
  const rarest = index.candidateRarest;
  const shared = index.candidateShared;
  /** The five smallest discovered rarities, ascending; the last is the cutoff. */
  const topRarest = new Int32Array(RELATED_LIMIT);
  let candidateCount = 0;
  let topCount = 0;

  const discover = (rank: number, rarity: number): void => {
    if (corpus.excluded[rank] === excludedEpoch || index.seen[rank] === seenEpoch) return;
    index.seen[rank] = seenEpoch;
    candidates[candidateCount] = rank;
    rarest[rank] = rarity;
    candidateCount += 1;
    let slot = Math.min(topCount, RELATED_LIMIT - 1);
    if (topCount < RELATED_LIMIT) topCount += 1;
    else if (topRarest[RELATED_LIMIT - 1]! <= rarity) return;
    while (slot > 0 && topRarest[slot - 1]! > rarity) {
      topRarest[slot] = topRarest[slot - 1]!;
      slot -= 1;
    }
    topRarest[slot] = rarity;
  };

  let tierStart = 0;
  traversal: while (tierStart < subjectTags.length) {
    const tag = subjectTags[tierStart]!;
    const freq = index.tagFreq[tag]!;
    let tierEnd = tierStart + 1;
    while (tierEnd < subjectTags.length && index.tagFreq[subjectTags[tierEnd]!] === freq) tierEnd += 1;
    // Every unseen note carries a tag at least this large, so once five
    // discovered notes are strictly rarer, nothing unseen can enter the top five.
    if (candidateCount >= RELATED_LIMIT && freq > topRarest[RELATED_LIMIT - 1]!) break;

    if (freq > RELATED_MEGA_TAG && tierStart === subjectTags.length - 1) {
      // The last tag: unseen notes share exactly it, so rarity and shared count
      // are fixed and only collection then rank order them. Strict O(K + |E(u)|).
      if (subjectCollection >= 0) {
        for (const rank of index.megaByCollection.get(tag)?.get(subjectCollection) ?? EMPTY_RANKS) {
          discover(rank, freq);
          if (candidateCount >= RELATED_LIMIT) break traversal;
        }
      }
      for (const rank of index.postings[tag]!) {
        if (subjectCollection >= 0 && corpus.colId[rank] === subjectCollection) continue;
        discover(rank, freq);
        if (candidateCount >= RELATED_LIMIT) break traversal;
      }
      tierStart = tierEnd;
      continue;
    }

    if (freq > RELATED_MEGA_TAG) {
      // A mega tier with later tags: candidates are the deduplicated union of
      // every tag in this frequency, scored by how many of the remaining tags
      // each carries. Pull in (shared desc, collection desc, rank asc) order.
      const tier = megaTierFor(corpus, index, subjectTags, tierStart, tierEnd);
      for (let level = tier.maxShared; level > 0 && candidateCount < RELATED_LIMIT; level -= 1) {
        if (subjectCollection >= 0) {
          for (const rank of tier.byCollection[level]!.get(subjectCollection) ?? EMPTY_RANKS) {
            discover(rank, freq);
            if (candidateCount >= RELATED_LIMIT) break;
          }
        }
        if (candidateCount >= RELATED_LIMIT) break;
        for (const rank of tier.all[level]!) {
          discover(rank, freq);
          if (candidateCount >= RELATED_LIMIT) break;
        }
      }
      // Advance past this frequency, not past the note's tags: with almost
      // every tier member excluded, a later, larger tier still has candidates.
      tierStart = tierEnd;
      continue;
    }

    for (let at = tierStart; at < tierEnd; at += 1) {
      for (const rank of index.postings[subjectTags[at]!]!) discover(rank, freq);
    }
    tierStart = tierEnd;
  }

  if (candidateCount === 0) return [];
  const cutoff = topCount < RELATED_LIMIT ? Number.POSITIVE_INFINITY : topRarest[RELATED_LIMIT - 1]!;
  const collectionRank = (rank: number): number =>
    subjectCollection >= 0 && corpus.colId[rank] === subjectCollection ? 1 : 0;
  const ranksBefore = (left: number, right: number): boolean => {
    if (rarest[left] !== rarest[right]) return rarest[left]! < rarest[right]!;
    if (shared[left] !== shared[right]) return shared[left]! > shared[right]!;
    const collection = collectionRank(left) - collectionRank(right);
    if (collection !== 0) return collection > 0;
    return left < right;
  };

  // Shared counts are completed here, for the active candidates only: a fast
  // path may pull a note without scanning every remaining tag it carries.
  const chosen: number[] = [];
  for (let at = 0; at < candidateCount; at += 1) {
    const rank = candidates[at]!;
    if (rarest[rank]! > cutoff) continue;
    let count = 0;
    for (let position = 0; position < subjectTags.length; position += 1) {
      if (includesTag(index.noteTags[rank]!, subjectTags[position]!)) count += 1;
    }
    shared[rank] = count;
    let slot = chosen.length;
    while (slot > 0 && ranksBefore(rank, chosen[slot - 1]!)) slot -= 1;
    if (slot >= RELATED_LIMIT) continue;
    chosen.splice(slot, 0, rank);
    if (chosen.length > RELATED_LIMIT) chosen.pop();
  }
  return chosen.map((rank) => corpus.ordered[rank]!);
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
  const index = relatedFacetsFor(relatedCorpusFor(entries), facets);
  const tags = index.tagsBySlug.get(entry.slug);
  if (tags === undefined) return false;
  for (const tag of tags) {
    if (index.tagFreq[tag]! > 1) return true;
  }
  return false;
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
