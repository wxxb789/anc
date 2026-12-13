/**
 * The collection navigation an explorer rail renders.
 *
 * Two levels, both of which the artifact actually carries: a flat collection,
 * and the notes inside it. Every published note belongs to exactly one group — a
 * note with no `collection` lands in a final group rather than being dropped,
 * because a navigation tree that silently omits part of the corpus is a map with
 * a hole in it rather than a smaller map.
 *
 * **Membership is complete; what a group *draws* is bounded.** A group larger
 * than {@link GROUP_WINDOW} renders a window of its members around the reader
 * rather than all of them, and states its full size beside its label. That is
 * the fix for a rail that was quadratic in the corpus — it renders on every page
 * and listed every note, so a site paid n × n bytes — and the bound's own
 * comment carries the measurements. Nothing becomes unreachable: a bounded group
 * links its collection index, whose own bounded pages list every member, and the
 * home page's paginated listing does the same for the corpus.
 *
 * Pure, like `routes.ts` and `relations.ts`: nothing here imports the artifact.
 * The caller passes the corpus and the path being viewed, so every rule below is
 * exercisable against synthetic fixtures without building the site.
 *
 * **The corpus index is computed once per build, not once per page.** This
 * renders on every route, so a per-call grouping and sort was corpus × pages
 * work — the quadratic half of a 10,000-note build. {@link navigationFor} keys
 * one pre-sorted index on the entries array: `slug → entry`, the pre-sorted
 * collection facets, the pre-sorted uncollected group, and `slug → position`
 * inside each group. A page then slices one window per group and allocates only
 * the members it draws. The entries array is the cache key, so a caller must not
 * mutate it after the first lookup (the build hydrates entries before grouping).
 *
 * **What a deeper hierarchy would change, and what it would not.** `collection`
 * is validated as a *flat* slug (`src/lib/schema.ts`) and `routes.ts` has no
 * notion of nesting, so a collection inside a collection has no data behind it
 * and is not invented here. If the contract grows a nested field, the change is
 * this one function splitting a key into segments and emitting a group per
 * ancestor — the group shape, the component, and the stylesheet are unchanged,
 * because a nested group is the same disclosure with a different label and a
 * `depth`. TK-19 owns the contract conversation; nothing here anticipates its
 * outcome.
 */

import type { ContentEntry } from './schema.ts';
import { PAGE_SEGMENT, collectionFacetsFor, collectionRoute } from './routes.ts';
import { byTitleThenSlug } from './relations.ts';
import { noteRoute, noteSlugFromPath } from './route-path.ts';

/** One note, as the rail lists it. */
export interface ExplorerNote {
  slug: string;
  title: string;
  route: string;
  /** The page being viewed. Rendered with `aria-current="page"`. */
  isCurrent: boolean;
  /**
   * The note's own language, so the rail can mark a title whose language
   * differs from the page's. The rail draws a window of every group on every
   * route, so on a bilingual site most pages list titles in both languages —
   * and a screen reader reads a Chinese title in an English voice unless the
   * title says what it is. `partLanguage` decides when the attribute is needed.
   */
  language?: string;
}

/** One collection, or the notes belonging to none. */
export interface ExplorerGroup {
  /**
   * The label a reader sees. For a collection this is the artifact's own
   * spelling, which is also its route key — TK-01 validates `collection` as a
   * slug, so there is no second form to reconcile.
   */
  label: string;
  /**
   * `/collections/<key>/`. Absent for the uncollected group, which has no index
   * route to link: nothing in the route model addresses "notes with no
   * collection", and inventing a route for it would publish a page the artifact
   * never asked for.
   */
  route?: string;
  /**
   * The notes the rail *draws*, which on a large group is a window around the
   * reader rather than the whole membership. See {@link GROUP_WINDOW}.
   */
  notes: ExplorerNote[];
  /**
   * How many notes this group holds in total, drawn or not.
   *
   * Always the full membership, so the count beside a group's label stays the
   * size of the collection rather than the size of the slice below it. A count
   * that shrank with the window would be the rail telling a reader their
   * collection had fewer notes in it than it does — and it is the number that
   * tells them whether opening the group costs three lines or thirty.
   */
  total: number;
  /**
   * Whether this group holds the page being viewed. The component opens exactly
   * this one, which is what makes the rail contextual at zero JavaScript: a
   * reader inside a collection sees its siblings, while the other groups stay
   * one-line disclosures rather than a wall of every title on the site.
   */
  isCurrent: boolean;
}

/**
 * Maximum notes drawn per group. Listing the entire corpus on every page made
 * rail markup quadratic: a 300-note build spent 23,126 B of a 32,566 B page on
 * the rail. Collection indexes and the home page still expose full membership.
 *
 * Twelve bounds markup, but does not by itself guarantee marker visibility:
 * titles wrap and preceding collection summaries consume height. Keep the reader
 * near the window's centre, including at the collection's end, and verify the
 * actual layout with the 1280×720 browser gate in `tests/adoption-scale.test.ts`.
 */
export const GROUP_WINDOW = 12;

/** One pre-sorted group: its members and each member's position. */
interface GroupIndex {
  key?: string;
  label: string;
  route?: string;
  members: readonly ContentEntry[];
  positions: Map<string, number>;
}

/** Everything the rail needs from one corpus, computed once. */
interface NavigationIndex {
  bySlug: Map<string, ContentEntry>;
  groups: readonly GroupIndex[];
  uncollected?: GroupIndex;
}

const indexesByCorpus = new WeakMap<readonly ContentEntry[], NavigationIndex>();

function positionsOf(members: readonly ContentEntry[]): Map<string, number> {
  const positions = new Map<string, number>();
  members.forEach((entry, at) => positions.set(entry.slug, at));
  return positions;
}

function groupOf(label: string, key: string | undefined, route: string | undefined, members: readonly ContentEntry[]): GroupIndex {
  return { ...(key === undefined ? {} : { key }), label, ...(route === undefined ? {} : { route }), members, positions: positionsOf(members) };
}

function navigationFor(entries: readonly ContentEntry[]): NavigationIndex {
  const cached = indexesByCorpus.get(entries);
  if (cached !== undefined) return cached;

  const bySlug = new Map(entries.map((entry) => [entry.slug, entry]));
  // Grouping comes from `collectionFacetsFor` rather than a second pass over
  // `entry.collection`, so a group here is exactly a page under
  // `/collections/`: same members, same order, same key. A private second
  // grouping would let the rail show a collection the site does not publish.
  const groups = collectionFacetsFor(entries).map((facet) =>
    groupOf(facet.label, facet.key, collectionRoute(facet.key), facet.entries),
  );
  const uncollected = entries.filter((entry) => entry.collection === undefined);
  const index: NavigationIndex = {
    bySlug,
    groups,
    ...(uncollected.length === 0
      ? {}
      : {
          uncollected: groupOf(
            '',
            undefined,
            undefined,
            // The same comparator `collectionFacets` gives a facet's members,
            // imported rather than restated so the last group cannot come to
            // read differently from every group above it.
            [...uncollected].sort(byTitleThenSlug),
          ),
        }),
  };
  indexesByCorpus.set(entries, index);
  return index;
}

/**
 * The window of a group a page draws, by member positions.
 *
 * Returns the whole membership under the bound. Past it, the window is centred
 * on the reader when the group holds them, and a group not holding the reader
 * draws its first {@link GROUP_WINDOW}.
 *
 * Centred rather than truncated from the front, and that is the property the
 * bound exists for: a group's first {@link GROUP_WINDOW} notes are an
 * alphabetical slice that on most pages does not contain the reader, which would
 * strand `aria-current="page"` exactly the way an unbounded rail does. At the
 * collection's end the window may be shorter: backfilling earlier notes pushes
 * the current marker down, where wrapped titles can hide it below the rail.
 *
 * A group not holding the reader has no centre to take, so it draws its first
 * {@link GROUP_WINDOW}. Every group but one is in that case on any page, and
 * they are all closed — a closed `<details>` shows its label and its count, so
 * which of its members the markup happens to carry is not something the reader
 * sees until they open it, and what they get when they do is the collection's
 * beginning.
 */
function windowOf(group: GroupIndex, currentSlug: string | undefined): readonly ContentEntry[] {
  const { members } = group;
  if (members.length <= GROUP_WINDOW) return members;
  const at = currentSlug === undefined ? undefined : group.positions.get(currentSlug);
  if (at === undefined) return members.slice(0, GROUP_WINDOW);
  const start = Math.max(0, at - Math.floor(GROUP_WINDOW / 2));
  return members.slice(start, start + GROUP_WINDOW);
}

/** The pathname with percent-escapes decoded, or the raw path if it is not valid encoding. */
function decodeRoutePath(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

/**
 * The collection groups, in the order `/collections/` lists them, with the
 * uncollected notes last.
 *
 * `currentPath` is the pathname being rendered. It marks a note
 * (`/notes/<slug>/`) and, through it, that note's group; a collection index
 * (`/collections/<key>/`) marks the group alone. Any other route — the home
 * page, `/tags/`, the 404 — marks nothing, and every group renders closed. That
 * is deliberate: on a page with no collection context there is no group the
 * reader is "in", and opening an arbitrary one would be a guess presented as a
 * location.
 *
 * Grouping comes from {@link collectionFacets} rather than a second pass over
 * `entry.collection`, so a group here is exactly a page under `/collections/`:
 * same members, same order, same key. A private second grouping would let the
 * rail show a collection the site does not publish.
 *
 * `uncollectedLabel` is required rather than defaulted, and it is the one string
 * a reader meets that this module does not get from the artifact. Taking it as a
 * parameter is what keeps the module pure — it imports no locale table, so every
 * rule here stays exercisable against synthetic fixtures — while letting the rail
 * on a Chinese note read "未归入合集" and the same group on an English note read
 * "Uncollected", in one build. A default would have been a second copy of a
 * translated string living outside the contract, which is exactly the drift
 * `tests/translations.test.ts` exists to prevent.
 *
 * Four of the thirty-two fixture notes land in that group; on the published
 * one-note corpus it is the only group.
 */
export function collectionNavigation(
  entries: readonly ContentEntry[],
  currentPath: string,
  uncollectedLabel: string,
): ExplorerGroup[] {
  const currentSlug = noteSlugFromPath(currentPath);
  // `Astro.url.pathname` is percent-encoded; `collectionRoute` is not. Decoding
  // once here is what lets a Unicode collection key match its own continuation.
  // `decodeURI` leaves an encoded separator encoded, so no segment boundary can
  // be forged by the comparison.
  const currentRoutePath = decodeRoutePath(currentPath);
  const index = navigationFor(entries);
  // The collection holding the note being read, when a note is being read.
  // Resolved from the entry rather than from the path, because a note route
  // never carries its collection in the URL.
  const openCollection =
    currentSlug === undefined ? undefined : index.bySlug.get(currentSlug)?.collection;

  const note = (entry: ContentEntry): ExplorerNote => ({
    slug: entry.slug,
    title: entry.title,
    route: noteRoute(entry.slug),
    isCurrent: entry.slug === currentSlug,
    language: entry.language,
  });

  /** Whether this path addresses the group's own index or one of its pages. */
  const onGroup = (route: string | undefined): boolean =>
    route !== undefined &&
    (route === currentRoutePath || currentRoutePath.startsWith(`${route}${PAGE_SEGMENT}/`));

  const groups: ExplorerGroup[] = index.groups.map((group) => ({
    label: group.label,
    route: group.route,
    // Compared against the built route rather than a second regex over the
    // path: `collectionRoute` is where that shape is defined, so the two cannot
    // drift into disagreeing about a trailing slash.
    isCurrent: onGroup(group.route) || group.key === openCollection,
    notes: windowOf(group, currentSlug).map(note),
    total: group.members.length,
  }));

  const uncollected = index.uncollected;
  if (uncollected !== undefined) {
    groups.push({
      label: uncollectedLabel,
      notes: windowOf(uncollected, currentSlug).map(note),
      total: uncollected.members.length,
      // Marked only by the note being read, and from the *whole* group rather
      // than from the window: a reader whose note the window happened to drop
      // would otherwise land in a group that closed itself around them.
      isCurrent: currentSlug !== undefined && uncollected.positions.has(currentSlug),
    });
  }

  return groups;
}
