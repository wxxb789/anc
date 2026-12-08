/**
 * Named query surface over the public snapshot.
 *
 * One module owns the fixed, parameterized SQL and the typed shape of every
 * result, so the native build driver (`node:sqlite`) and the browser WASM driver
 * run the same statements rather than two reconstructions that can disagree.
 * Execution is the adapter's job; this file is SQL, row types, and the pure
 * pagination/selection rules.
 *
 * `docs/core-design/sqlite-contract.md` owns the semantics, especially:
 * pagination continues **after the last returned slug** and never from the
 * lookahead row, and graph selection happens **before** induced-edge extraction.
 */

import { isNoteSlug } from './route-path.ts';

/** A note as it appears in a relationship list: the fields a label needs. */
export interface NoteSummary {
  slug: string;
  title: string;
  /** Effective language, already `entry.language ?? NAV_LANGUAGE` in the DB. */
  language: string;
}

/** A note preview: a summary plus its bounded excerpt and authored aliases. */
export interface NotePreview extends NoteSummary {
  excerpt: string;
  /** Author order, as stored by ordinal. */
  aliases: string[];
}

/** One page of a cursor-paginated note list. */
export interface NotePage {
  notes: NoteSummary[];
  /** Last returned slug when more rows exist; `null` at exhaustion. */
  nextCursor: string | null;
}

/** A canonical tag and its display label. */
export interface TagIdentity {
  key: string;
  label: string;
}

/**
 * Results of a `byTag` request: an unknown tag is distinct from an empty page.
 *
 * `total` is the tag's complete published membership, not the size of this page
 * or of the pages a browser has loaded so far. The enhanced list renders a
 * window of that collection and announces it as `aria-setsize`, so a screen
 * reader hears the tag's real size rather than the number of rows loaded; see
 * the a11y addendum in `docs/goals/archive/0008-acceptable-browser-cost.md`.
 */
export type TagPage =
  | { known: false }
  | ({ known: true; tag: TagIdentity; total: number } & NotePage);

/** One directed edge between two nodes in a selection, by slug. */
export interface DirectedEdge {
  from: string;
  to: string;
}

/** A graph selection: drawn nodes, every induced edge, and the omitted count. */
export interface GraphSelection {
  nodes: NoteSummary[];
  edges: DirectedEdge[];
  omitted: number;
}

/** A local graph adds the center, which is never counted as its own neighbour. */
export interface LocalGraphSelection extends GraphSelection {
  center: NoteSummary;
}

/**
 * Distinct adjacent notes per node, as one aggregate over the edge set.
 *
 * `UNION ALL` + `COUNT(DISTINCT neighbour)` is the same set as
 * `UNION` + `COUNT(DISTINCT neighbour)`: the distinct aggregate removes a
 * reciprocal pair's duplicate, and dropping the intermediate `UNION`'s dedupe
 * pass measured 25.9 → 14.6 ms over 13,524 edges at 10,000 notes with identical
 * degree maps.
 */
const NODE_DEGREES = `
  SELECT id, COUNT(DISTINCT neighbour) AS degree FROM (
    SELECT source_id AS id, target_id AS neighbour FROM edges
    UNION ALL
    SELECT target_id AS id, source_id AS neighbour FROM edges
  )
  GROUP BY id`.trim();

/**
 * The tag-scoped form of {@link NODE_DEGREES}; both endpoints must be members.
 * The `?` is the resolved tag id, so the membership CTE is one primary-key
 * range scan rather than a `tags` lookup repeated by each union branch.
 */
const TAG_NODE_DEGREES = `
  WITH members(id) AS (
    SELECT node_id
    FROM node_tags
    WHERE tag_id = ?
  )
  SELECT node_id AS id, COUNT(DISTINCT neighbour) AS degree FROM (
    SELECT e.source_id AS node_id, e.target_id AS neighbour
    FROM edges AS e
    JOIN members AS s ON s.id = e.source_id
    JOIN members AS g ON g.id = e.target_id
    UNION ALL
    SELECT e.target_id AS node_id, e.source_id AS neighbour
    FROM edges AS e
    JOIN members AS g ON g.id = e.target_id
    JOIN members AS s ON s.id = e.source_id
  )
  GROUP BY node_id`.trim();

/**
 * Every statement the snapshot contract exposes. Named parameters are positional
 * (`?`) rather than named because both drivers bind arrays identically and no
 * statement needs the same value twice.
 */
export const SNAPSHOT_QUERIES = {
  previewNode: `
    SELECT id, slug, title, excerpt, language
    FROM nodes
    WHERE slug = ?`.trim(),

  previewAliases: `
    SELECT alias
    FROM aliases
    WHERE node_id = ?
    ORDER BY ordinal`.trim(),

  outgoingFirst: `
    SELECT n.slug, n.title, n.language
    FROM edges AS e
    JOIN nodes AS n ON n.id = e.target_id
    WHERE e.source_id = ?
    ORDER BY e.target_id
    LIMIT ?`.trim(),

  outgoingAfter: `
    SELECT n.slug, n.title, n.language
    FROM edges AS e
    JOIN nodes AS n ON n.id = e.target_id
    WHERE e.source_id = ? AND e.target_id >= ?
    ORDER BY e.target_id
    LIMIT ?`.trim(),

  backlinksFirst: `
    SELECT n.slug, n.title, n.language
    FROM edges AS e
    JOIN nodes AS n ON n.id = e.source_id
    WHERE e.target_id = ?
    ORDER BY e.source_id
    LIMIT ?`.trim(),

  backlinksAfter: `
    SELECT n.slug, n.title, n.language
    FROM edges AS e
    JOIN nodes AS n ON n.id = e.source_id
    WHERE e.target_id = ? AND e.source_id >= ?
    ORDER BY e.source_id
    LIMIT ?`.trim(),

  // The membership count rides the identity lookup as one aggregate over the
  // `node_tags` primary key rather than a second statement.
  tagByKey: `
    SELECT t.id, t.key, t.label,
           (SELECT COUNT(*) FROM node_tags AS nt WHERE nt.tag_id = t.id) AS total
    FROM tags AS t
    WHERE t.key = ?`.trim(),

  byTagFirst: `
    SELECT n.slug, n.title, n.language
    FROM node_tags AS nt
    JOIN nodes AS n ON n.id = nt.node_id
    WHERE nt.tag_id = ?
    ORDER BY nt.node_id
    LIMIT ?`.trim(),

  byTagAfter: `
    SELECT n.slug, n.title, n.language
    FROM node_tags AS nt
    JOIN nodes AS n ON n.id = nt.node_id
    WHERE nt.tag_id = ? AND nt.node_id >= ?
    ORDER BY nt.node_id
    LIMIT ?`.trim(),

  /**
   * The numeric boundary of an exclusive string cursor.
   *
   * `nodes.id` is assigned in the exact `slug` order SQLite's BINARY collation
   * gives, so `slug > ?` and `id >= <this row>` select the same nodes. A cursor
   * need not name a row: this is the first *existing* slug above it, or no row
   * when the cursor is already past the end.
   */
  nodeIdAfterSlug: `
    SELECT id
    FROM nodes
    WHERE slug > ?
    ORDER BY slug
    LIMIT 1`.trim(),

  /**
   * One-hop neighbours, incoming and outgoing unioned once. The union is over
   * ids, so a reciprocal pair appears once and the center is never a neighbour.
   */
  neighbors: `
    WITH neighbors(id) AS (
        SELECT target_id FROM edges WHERE source_id = ?
        UNION
        SELECT source_id FROM edges WHERE target_id = ?
    )
    SELECT n.id, n.slug, n.title, n.language
    FROM neighbors AS x
    JOIN nodes AS n ON n.id = x.id
    ORDER BY n.slug`.trim(),

  nodeBySlug: `
    SELECT id, slug, title, language
    FROM nodes
    WHERE slug = ?`.trim(),

  allNodes: `
    SELECT id, slug, title, language
    FROM nodes
    ORDER BY slug`.trim(),

  allEdges: `
    SELECT source_id, target_id
    FROM edges
    ORDER BY source_id, target_id`.trim(),

  /**
   * Every tagged note, with its tag's canonical key and label.
   *
   * The build reads this once and groups in memory, which is the access path
   * `docs/core-design/sqlite-contract.md` names for "build-time tags for all
   * notes": `node_tags` is scanned through its primary key and the two joins
   * probe `tags` and `nodes` by primary key, so the cost is the membership
   * count and never an N-per-page scan. `slug` before `key` is the grouping
   * order the reader wants; the `ORDER BY` is explicit rather than left to the
   * tables' storage order, so two readers see the rows in one order.
   */
  allNodeTags: `
    SELECT n.slug, t.key, t.label
    FROM node_tags AS nt
    JOIN tags AS t ON t.id = nt.tag_id
    JOIN nodes AS n ON n.id = nt.node_id
    ORDER BY n.slug, t.key`.trim(),

  /** Distinct adjacent notes per node, as one aggregate over the edge set. */
  nodeDegrees: NODE_DEGREES,

  /** A tag's member nodes. The tag key is the only parameter. */
  tagNodes: `
    SELECT n.id, n.slug, n.title, n.language
    FROM tags AS t
    JOIN node_tags AS nt ON nt.tag_id = t.id
    JOIN nodes AS n ON n.id = nt.node_id
    WHERE t.key = ?
    ORDER BY n.slug`.trim(),

  /**
   * Distinct adjacent notes per node **within one tag's subgraph**, mirroring
   * `nodeDegrees` scoped to a tag: both endpoints must be members, and
   * `COUNT(DISTINCT neighbour)` makes a reciprocal pair one neighbour, as
   * `selectGlobal` computes it. Each branch is driven by the tag's memberships:
   * the first searches out-edges through the edge primary key, the second
   * searches in-edges through `edges_by_target`, and both probe the other
   * endpoint's membership by primary key. Cost follows the members' edges
   * rather than a member-by-member `IN (members)` list, which makes SQLite probe
   * the member cross-product and degrades with tag size. A member with no
   * in-tag edge has no row; callers treat a missing id as degree 0, which is
   * also how `nodeDegrees` covers an isolated node.
   */
  tagNodeDegrees: TAG_NODE_DEGREES,

  /** Candidate count for the unfiltered global ranking, for its `omitted`. */
  nodeCount: `
    SELECT COUNT(*) AS count
    FROM nodes`.trim(),

  /** Candidate count for a tag-filtered global ranking, for its `omitted`. */
  tagMemberCount: `
    SELECT COUNT(*) AS count
    FROM tags AS t
    JOIN node_tags AS nt ON nt.tag_id = t.id
    WHERE t.key = ?`.trim(),

  /** The id a tag-filtered global ranking resolves once and binds as `?`. */
  tagIdByKey: `
    SELECT id
    FROM tags
    WHERE key = ?`.trim(),

  /**
   * The unfiltered global ranking's candidate rows.
   *
   * Selecting every node row and sorting it in JS made the operation O(corpus)
   * in string materialisation. The prefilter here keeps only the degree the
   * ranking reads: the materialised `degrees` rows are small integers, the
   * cutoff is the 60th-highest degree, and only nodes at or above it can enter
   * the drawn set. `rankGlobal` still decides order and membership among those
   * rows, including the title/slug tie-break, so no text ordering moves into
   * SQLite's BINARY collation. The caller falls back to every node when the
   * candidate count is at most the limit or the degree rows do not fill it
   * (isolated nodes are absent from `degrees`).
   */
  globalRankedNodes: `
    WITH degrees AS MATERIALIZED (${NODE_DEGREES}),
    cutoff AS (
      SELECT MIN(degree) AS degree FROM (
        SELECT degree FROM degrees ORDER BY degree DESC LIMIT ?
      )
    )
    SELECT n.id, n.slug, n.title, n.language, d.degree
    FROM degrees AS d
    JOIN nodes AS n ON n.id = d.id, cutoff AS c
    WHERE d.degree >= c.degree`.trim(),

  /** The tag-filtered form of {@link SNAPSHOT_QUERIES.globalRankedNodes}. */
  globalRankedTagNodes: `
    WITH degrees AS MATERIALIZED (${TAG_NODE_DEGREES}),
    cutoff AS (
      SELECT MIN(degree) AS degree FROM (
        SELECT degree FROM degrees ORDER BY degree DESC LIMIT ?
      )
    )
    SELECT n.id, n.slug, n.title, n.language, d.degree
    FROM degrees AS d
    JOIN nodes AS n ON n.id = d.id, cutoff AS c
    WHERE d.degree >= c.degree`.trim(),

} as const;

/**
 * Turn up to `pageSize + 1` ordered rows into one page.
 *
 * `nextCursor` is the last **returned** slug, never the lookahead row's; a
 * cursor built from the extra row skips a real result on the next request.
 */
export function pageOf<T extends { slug: string }>(rows: readonly T[], pageSize: number): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, pageSize);
  const nextCursor = rows.length > pageSize ? (items.at(-1)?.slug ?? null) : null;
  return { items, nextCursor };
}

/**
 * Whether a slug is a plausible lookup key before a query is attempted.
 *
 * Uses the shared note-slug grammar (`isNoteSlug`) rather than only a length
 * bound: SQL binds the value as a parameter, so a traversal string cannot
 * escape, but a request that is not a slug is a caller defect that should fail
 * as `bad-argument` rather than silently return "no match".
 */
export function isLookupSlug(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && isNoteSlug(value);
}

/** Route-key characters a canonical tag key may carry; no separators or controls. */
const LOOKUP_TAG_INVALID = /[/\p{Cc}\p{Cf}]/u;

/**
 * Whether a canonical tag key is plausible before a query is attempted.
 *
 * Wider than a slug because a tag key may be any script (including CJK and
 * combining marks) and may contain `_`; it must still be one path segment.
 */
export function isLookupTagKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !LOOKUP_TAG_INVALID.test(value)
  );
}

/**
 * Bound a requested page size to the accepted range. The Worker validates this
 * rather than trusting a caller-supplied number; LIMIT bounds output, not work.
 */
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export function normalizePageSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(value, MAX_PAGE_SIZE);
}
