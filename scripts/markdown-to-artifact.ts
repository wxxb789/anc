/**
 * Discovery, corpus link resolution, and artifact emission: a git repository
 * of Markdown in, a validated content artifact and staged media assets out.
 *
 * Keeps native bindings (`satteri` via `resolve-links.ts` and
 * `markdown-plain.ts`, `sharp` via `artifact-media.ts`) dynamically loaded so
 * cross-platform discovery can run without platform-specific parsers or image
 * codecs.
 */

import type { Dirent } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, matchesGlob, relative } from 'node:path';
import { RESERVED_SLUGS, validateArtifact } from '../src/lib/schema.ts';
import { indexCorpus, type CorpusFile } from '../src/lib/link-resolution.ts';
import { compareSlugs } from '../src/lib/route-path.ts';
import { SNAPSHOT_DIRECTORY, SNAPSHOT_FILE_PATTERN } from '../src/lib/snapshot.ts';
import {
  BuildFailure,
  bySourceThenLine,
  type DroppedFile,
  type LinkFindingRow,
} from './write-report.ts';
import type { MediaFailureRow } from './resolve-links.ts';
import { gitDatesFor } from './git-dates.ts';
import {
  FrontmatterError,
  checkedTitle,
  collectionFor,
  descriptionFor,
  frontmatterOf,
  languageFor,
  publicLabelsFor,
  publishFlag,
  slugFor,
  slugOverrideFor,
  titleFrom,
} from './markdown-frontmatter.ts';
import {
  createMediaPublisher,
  failMediaReferences,
  stageAssets,
  type AssetEmission,
  type MediaEntry,
} from './artifact-media.ts';

const REPOSITORY_README = 'README.md';
const CONFIG_LOCATION = /^[A-Za-z0-9._-]+\.(?:ts|js|mjs|cjs|json|ya?ml|toml)$/;

/** User exclusion patterns, config origin label, and optional site default language. */
export interface ExclusionOptions {
  /** Gitignore-style globs, last match wins, `!` re-includes. */
  exclude?: readonly string[];
  /** Validated config filename label (never a discovered filesystem path). */
  excludeSource?: string;
  /** Validated site default BCP 47 language tag for notes that declare none. */
  language?: string;
}

/** One unvalidated candidate entry produced by discovery and rewritten in place by link resolution. */
export interface ContentEntryInput {
  slug: string;
  tags?: string[];
  aliases?: string[];
  collection?: string;
  language?: string;
  description?: string;
  created?: string;
  updated?: string;
  /** The authored title, or `''` when the render stage must derive one from the body. */
  title: string;
  /** `''` until the render stage projects the rewritten body's plain prose. */
  excerpt: string;
  markdown: string;
  outgoing: string[];
  backlinks: string[];
}

/** Result of walking and classifying a content directory before schema validation. */
export interface Discovery {
  entries: ContentEntryInput[];
  counts: { discovered: number; published: number; dropped: number };
  dropped: DroppedFile[];
  paths: readonly string[];
  pathBySlug: ReadonlyMap<string, string>;
  assetRoot: string;
  media: ReadonlyMap<string, MediaEntry>;
  assets: AssetEmission[];
  declaredTitles: ReadonlySet<string>;
}

/** Map a published slug to its served route path. */
export type RouteForSlug = (slug: string) => string;

const defaultRouteForSlug: RouteForSlug = (slug) => `/${slug}/`;
const resolved = new WeakSet<Discovery>();

/**
 * Whether a directory is this tool's own build output, marked by its
 * digest-named SQLite snapshot under `data/`. Such output is not input: an
 * opted-in build writes `notes/<slug>.md`, and without this prune a second
 * build would discover its own copies as notes. Only the marker is skipped, so
 * a stranger's ordinary `dist/` or `data/` keeps its own meaning.
 */
async function isBuiltOutput(directory: string, entries: readonly Dirent[]): Promise<boolean> {
  if (!entries.some((entry) => entry.name === SNAPSHOT_DIRECTORY && entry.isDirectory())) return false;
  const members = await readdir(`${directory}/${SNAPSHOT_DIRECTORY}`).catch(() => []);
  return members.some((name) => SNAPSHOT_FILE_PATTERN.test(name));
}

/** Depth-first sorted directory walk pruning dotfiles, `node_modules`, and this tool's build output. */
async function walk(root: string, escaped: Set<string>, prefix = ''): Promise<string[]> {
  const directory = prefix === '' ? root : `${root}/${prefix}`;
  const entries = (await readdir(directory, { withFileTypes: true })).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  if (prefix !== '' && (await isBuiltOutput(directory, entries))) return [];

  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;

    if (entry.isDirectory()) {
      found.push(...(await walk(root, escaped, relativePath)));
      continue;
    }
    if (entry.isFile()) {
      found.push(relativePath);
      continue;
    }
    if (!entry.isSymbolicLink()) continue;

    // Resolve file symlinks without descending into symlinked directories (cycle guard).
    const target = await stat(`${root}/${relativePath}`).catch(() => undefined);
    if (target?.isFile() !== true) continue;
    const resolvedRoot = await realpath(root);
    const resolvedTarget = await realpath(`${root}/${relativePath}`).catch(() => undefined);
    const step = resolvedTarget === undefined ? '..' : relative(resolvedRoot, resolvedTarget);
    found.push(relativePath);
    if (step === '' || step.startsWith('..') || isAbsolute(step)) escaped.add(relativePath);
  }
  return found;
}

/** Whether the last pattern mentioning `relativePath` explicitly re-included it with `!`. */
function reincluded(relativePath: string, patterns: readonly string[]): boolean {
  let answer = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (matchesGlob(relativePath, negated ? pattern.slice(1) : pattern)) answer = negated;
  }
  return answer;
}

/** Match every pattern against `relativePath` (marking hits for zero-match detection) and return final exclusion verdict. */
function excludes(relativePath: string, patterns: readonly string[], matched: boolean[]): boolean {
  let verdict = false;
  for (const [index, pattern] of patterns.entries()) {
    const negated = pattern.startsWith('!');
    const body = negated ? pattern.slice(1) : pattern;
    if (!matchesGlob(relativePath, body)) continue;
    matched[index] = true;
    verdict = !negated;
  }
  return verdict;
}

/**
 * Walk a content directory, enforce exclusion precedence (rank 1 frontmatter
 * `publish: false`, rank 2 config globs with zero-match refusal), and classify
 * every discovered file so `discovered === published + dropped`.
 */
export async function discover(
  contentDirectory: string,
  options: ExclusionOptions = {},
): Promise<Discovery> {
  const patterns = options.exclude ?? [];
  const matched = patterns.map(() => false);
  const media = new Map<string, MediaEntry>();
  const escaped = new Set<string>();
  const paths = await walk(contentDirectory, escaped);
  const gitDates = await gitDatesFor(contentDirectory, paths);

  const reserved: { path: string; slug: string }[] = [];
  const claimed = new Map<string, string>();
  const pathBySlug = new Map<string, string>();
  const declaredTitles = new Set<string>();
  const dropped: DroppedFile[] = [];
  const entries: ContentEntryInput[] = [];

  for (const path of paths) {
    // Offer every discovered path to patterns before any drop so asset-folder exclusions match.
    const excluded = excludes(path, patterns, matched);

    if (!path.endsWith('.md')) {
      media.set(path.normalize('NFC'), {
        path,
        verdict: escaped.has(path) ? 'escaping' : excluded ? 'excluded' : 'available',
      });
      dropped.push({ path, reason: 'not-markdown' });
      continue;
    }

    if (path === REPOSITORY_README && !reincluded(path, patterns)) {
      dropped.push({ path, reason: 'repository-readme' });
      continue;
    }

    if (excluded) {
      dropped.push({ path, reason: 'excluded-by-pattern' });
      continue;
    }

    if (escaped.has(path)) {
      dropped.push({ path, reason: 'link-outside-content' });
      continue;
    }

    const source = (await readFile(`${contentDirectory}/${path}`, 'utf8')).replace(/\r\n/g, '\n');
    let parsed;
    let published;
    try {
      parsed = frontmatterOf(source);
      published = publishFlag(parsed.data);
    } catch (error) {
      if (error instanceof FrontmatterError) {
        throw new BuildFailure(error.code, error.message, `${path}: ${error.detail}`);
      }
      throw error;
    }

    if (published === false) {
      dropped.push({ path, reason: 'excluded-by-frontmatter' });
      continue;
    }

    const slug = slugOverrideFor(parsed.data, path) ?? slugFor(path);
    if (RESERVED_SLUGS.has(slug)) {
      reserved.push({ path, slug });
      continue;
    }

    const winner = claimed.get(slug);
    if (winner !== undefined) {
      dropped.push({ path, reason: 'slug-collision', collidedWith: winner });
      continue;
    }
    claimed.set(slug, path);

    const title = titleFrom(parsed.data, path);
    const tags = publicLabelsFor(parsed.data, 'tags', path);
    const aliases = publicLabelsFor(parsed.data, 'aliases', path);
    const collection = collectionFor(path);
    const language = languageFor(parsed.data, path) ?? options.language;
    const description = descriptionFor(parsed.data, path);
    const dates = gitDates.get(path);
    entries.push({
      slug,
      ...(dates?.created === undefined ? {} : { created: dates.created }),
      ...(dates?.updated === undefined ? {} : { updated: dates.updated }),
      ...(tags === undefined ? {} : { tags }),
      ...(aliases === undefined ? {} : { aliases }),
      ...(collection === undefined ? {} : { collection }),
      ...(language === undefined ? {} : { language }),
      ...(description === undefined ? {} : { description }),
      title: title ?? '',
      excerpt: '',
      markdown: parsed.body,
      outgoing: [],
      backlinks: [],
    });
    if (title !== undefined) declaredTitles.add(slug);
    pathBySlug.set(slug, path);
  }

  const idle = matched.flatMap((hit, index) => (hit ? [] : [index]));
  if (idle.length > 0) {
    const source = options.excludeSource;
    const where = source !== undefined && CONFIG_LOCATION.test(source) ? source : 'the exclude list';
    throw new BuildFailure(
      'exclusion-pattern-matched-nothing',
      `${where} — ${idle.map((index) => `exclude[${index}]`).join(', ')} matched 0 files. ` +
        'A pattern that matches nothing is usually a typo, and a mistyped exclusion ' +
        'publishes what it was meant to withhold. Correct it, or delete it.',
      idle.map((index) => `exclude[${index}] = ${JSON.stringify(patterns[index])}`).join('; '),
    );
  }

  if (reserved.length > 0) {
    throw new BuildFailure(
      'reserved-slug',
      `${reserved.length} published ${reserved.length === 1 ? 'note uses' : 'notes use'} reserved route slugs`,
      reserved
        .map(({ path, slug }) => `${path}: slug "${slug}" is reserved by the site; rename the source file or its directory`)
        .join('\n'),
    );
  }

  return {
    entries,
    counts: { discovered: paths.length, published: entries.length, dropped: dropped.length },
    dropped,
    paths,
    pathBySlug,
    declaredTitles,
    assetRoot: contentDirectory,
    media,
    assets: [],
  };
}

/**
 * Resolve internal links and image references across every published note in
 * one traversal per note, derive inverse backlinks, and re-project derived
 * titles and excerpts from the rewritten Markdown.
 */
export async function resolveCorpusLinks(
  discovery: Discovery,
  routeForSlug: RouteForSlug = defaultRouteForSlug,
): Promise<LinkFindingRow[]> {
  const { entries, pathBySlug, paths: allPaths, declaredTitles } = discovery;

  if (resolved.has(discovery)) {
    throw new Error(
      'link resolution ran twice over one discovery. It rewrites bodies in place, so a ' +
        'second pass would read its own output as new links and drop them.',
    );
  }
  resolved.add(discovery);

  const slugByPath = new Map([...pathBySlug].map(([slug, path]) => [path, slug]));
  const corpus: CorpusFile[] = allPaths.map((path) => ({ path, slug: slugByPath.get(path) }));
  const index = indexCorpus(corpus);
  const { publisher, assets } = createMediaPublisher(discovery);
  const mediaFailures: MediaFailureRow[] = [];

  // Dynamic imports keep the walk free of `satteri`'s per-platform native binding.
  const { resolveLinksIn } = await import('./resolve-links.ts');
  const { projectMarkdown } = await import('./markdown-plain.ts');

  const findings: LinkFindingRow[] = [];
  for (const entry of entries) {
    const path = pathBySlug.get(entry.slug);
    if (path === undefined) continue;

    let result;
    try {
      result = await resolveLinksIn(entry.markdown, path, index, entry.slug, routeForSlug, publisher);
    } catch (error) {
      throw new BuildFailure(
        'link-rewrite-conflict',
        "a note's links could not be rewritten unambiguously. See the report for the file.",
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    entry.markdown = result.markdown;
    entry.outgoing = [...result.outgoing].sort(compareSlugs);
    mediaFailures.push(...result.mediaFailures);
    // Both fields describe the rewritten body, so they are projected here rather
    // than at discovery: a heading is only a heading to a parser, and discovery
    // must not load one to tell it from a `#` line inside a fence.
    const plain = projectMarkdown(entry.markdown);
    if (!declaredTitles.has(entry.slug)) entry.title = checkedTitle(plain.title ?? entry.slug, path);
    entry.excerpt = plain.excerpt;
    findings.push(...result.findings);
  }

  if (mediaFailures.length > 0) failMediaReferences(mediaFailures);
  discovery.assets = assets;

  const backlinks = new Map(entries.map((entry) => [entry.slug, [] as string[]]));
  for (const entry of entries) {
    for (const target of entry.outgoing) backlinks.get(target)?.push(entry.slug);
  }
  for (const entry of entries) entry.backlinks = (backlinks.get(entry.slug) ?? []).sort(compareSlugs);

  return findings.sort(bySourceThenLine);
}

/** Validate discovery output against the artifact contract, write JSON, and stage assets. */
export async function writeArtifact(
  discovery: Discovery,
  destination: string,
  options: { includeEdges?: boolean } = {},
): Promise<void> {
  if (discovery.entries.length === 0) {
    throw new BuildFailure(
      'no-markdown-found',
      'no Markdown found — this build reads *.md from the directory named by --content',
    );
  }

  const published = [...discovery.assets].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const artifact = validateArtifact(
    {
      version: 1,
      ...(published.length === 0
        ? {}
        : {
            assets: published.map((asset) => ({
              url: asset.url,
              ...(asset.displayDimensions ?? asset.dimensions),
            })),
          }),
      entries: discovery.entries,
    },
    'content directory',
  );
  const serialized =
    options.includeEdges === false
      ? {
          version: artifact.version,
          ...(artifact.assets === undefined ? {} : { assets: artifact.assets }),
          entries: artifact.entries.map(({ outgoing: _outgoing, backlinks: _backlinks, ...entry }) => entry),
        }
      : artifact;
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(serialized, null, 2)}\n`, 'utf8');
  await stageAssets(discovery, destination, published);
}
