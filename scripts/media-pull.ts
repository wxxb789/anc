/**
 * Reversible archiving: download this site's hosted `_assets/` images and rewrite
 * Markdown references to relative local files, so an ordinary offline build
 * keeps working without the media host.
 */

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { markdownToMdast } from 'satteri';
import { parseAssetUrl } from '../src/lib/media.ts';
import type { MediaConfig } from './load-config.ts';
import {
  MEDIA_PUBLISH_LIMITS,
  discard,
  isRetryableStatus,
  readBoundedBytes,
  type MediaPublishLimits,
} from './media-client.ts';
import { codeSourceRanges, insideRanges } from '../src/lib/markdown-span-edits.ts';
import { BuildFailure } from './write-report.ts';

export interface MediaPullOptions {
  readonly contentDirectory: string;
  readonly assetsDirectory: string;
  readonly dryRun: boolean;
}

export interface MediaPullSummary {
  readonly filesScanned: number;
  readonly filesRewritten: number;
  readonly assetsPulled: number;
  readonly assetsReused: number;
  readonly referencesRewritten: number;
  readonly dryRun: boolean;
}

export interface MediaReference {
  readonly start: number;
  readonly end: number;
  readonly digest: string;
  readonly fileName: string;
  readonly assetPath: string;
}

export interface RewriteResult {
  readonly text: string;
  readonly references: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether the hosted URL at `at` is a whole Markdown destination: the inline
 * destination of a link or image, or a reference definition's destination.
 *
 * Both ends are anchored. Backwards the destination may only be preceded by
 * whitespace and the `](` of a link or image (optionally after `<`) or the
 * `]:` of a definition; forwards it must end at whitespace, `)`, `>`, or the
 * line end. That is what keeps a third-party proxy URL which merely carries the
 * hosted URL in its query (`…?url=https://host/_assets/…`) out of the rewrite
 * set: the match has to begin where the destination begins. CommonMark
 * destinations carry no line break of their own, so the check stays on one
 * line.
 */
function isWholeDestination(line: string, at: number, length: number): boolean {
  const end = at + length;
  let cursor = at;
  let angle = false;
  if (line[at - 1] === '<') {
    angle = true;
    cursor = at - 1;
  }
  while (cursor > 0 && (line[cursor - 1] === ' ' || line[cursor - 1] === '\t')) cursor -= 1;
  if (cursor === 0) return false;

  if (line[cursor - 1] === '(') {
    if (cursor < 2 || line[cursor - 2] !== ']') return false;
  } else if (line[cursor - 1] === ':') {
    const label = line
      .slice(0, cursor - 1)
      .replace(/^(?: {0,3}> ?)+/, '')
      .replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/, '');
    if (!/^ {0,3}\[[^\]\n]+\]$/.test(label)) return false;
  } else {
    return false;
  }

  if (angle) return end < line.length && line[end] === '>';
  if (end === line.length) return true;
  const boundary = line[end];
  return boundary === ')' || boundary === '>' || boundary === ' ' || boundary === '\t';
}

/**
 * Every canonical hosted asset URL that is a whole Markdown destination,
 * outside code spans and code blocks.
 *
 * Code protection comes from the parser the build itself uses, so a code span
 * that crosses a line ending (CommonMark §6.1) hides its whole body, a fenced
 * block inside a blockquote ends with its blockquote (§5.1), a fence whose info
 * string carries a backtick is inline code (§4.5), and an unmatched backtick
 * never protects the next paragraph.
 */
export function scanMediaReferences(text: string, origin: string): MediaReference[] {
  const found: MediaReference[] = [];
  const pattern = new RegExp(
    `${escapeRegExp(origin)}/_assets/([0-9a-f]{64})-([A-Za-z0-9._~%-]+)`,
    'g',
  );
  const code = codeSourceRanges(
    markdownToMdast(text, { features: { wikilinks: true, gfm: true } }),
  );
  for (const match of text.matchAll(pattern)) {
    const start = match.index!;
    if (insideRanges(code, start)) continue;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const lineBreak = text.indexOf('\n', start);
    let lineEnd = lineBreak === -1 ? text.length : lineBreak;
    if (lineEnd > lineStart && text[lineEnd - 1] === '\r') lineEnd -= 1;
    const line = text.slice(lineStart, lineEnd);
    if (!isWholeDestination(line, start - lineStart, match[0].length)) continue;
    const assetPath = `/_assets/${match[1]}-${match[2]}`;
    const parsed = parseAssetUrl(assetPath);
    if (parsed === undefined) continue;
    found.push({
      start,
      end: start + match[0].length,
      digest: parsed.digest,
      fileName: parsed.fileName,
      assetPath,
    });
  }
  return found;
}

/** Replace every scanned reference in `text` with the caller's local href. */
export function rewriteMediaReferences(
  text: string,
  origin: string,
  hrefFor: (reference: MediaReference) => string,
  references: readonly MediaReference[] = scanMediaReferences(text, origin),
): RewriteResult {
  if (references.length === 0) return { text, references: 0 };
  let cursor = 0;
  let rewritten = '';
  for (const reference of references) {
    rewritten += text.slice(cursor, reference.start);
    rewritten += hrefFor(reference);
    cursor = reference.end;
  }
  rewritten += text.slice(cursor);
  return { text: rewritten, references: references.length };
}

async function markdownFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name.startsWith('.') ||
          entry.name === 'node_modules' ||
          entry.name === 'dist'
        ) {
          continue;
        }
        await walk(path);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        files.push(path);
      }
    }
  };
  await walk(root);
  return files;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeRelativePath(path: string): string {
  return path.split('/').map(encodeSegment).join('/');
}

/**
 * Refuse a destination the later offline build cannot walk.
 *
 * Discovery descends real directories only, so an asset written through a
 * symbolic link would be published nowhere while every rewritten reference
 * claimed it was local.
 */
async function assertRealAssetsDirectory(content: string, inside: string): Promise<void> {
  let current = content;
  for (const segment of inside.split(sep)) {
    if (segment === '') continue;
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch {
      return;
    }
    if (!info.isDirectory()) {
      throw new BuildFailure(
        'media-pull-target',
        'the assets directory must be a real directory inside the content directory, not a symbolic link or a file',
        'discovery walks real directories only',
      );
    }
  }
}

/** Characters NTFS cannot store, plus the trailing dot or space Windows drops. */
function isWindowsIllegalName(fileName: string): boolean {
  if (/[<>:"|?*]/.test(fileName)) return true;
  if (/[. ]$/.test(fileName)) return true;
  for (const character of fileName) {
    if (character.codePointAt(0)! < 0x20) return true;
  }
  return false;
}

/**
 * Refuse an asset name this machine cannot store before any byte is written.
 *
 * The canonical name comes from the note author's source filename and may carry
 * `:` or `*`, which Windows either refuses or turns into an alternate data
 * stream; a raw `fs` error would surface only as the generic `build failed`.
 */
function assertPortableAssetName(fileName: string): void {
  if (isWindowsIllegalName(fileName)) {
    throw new BuildFailure(
      'media-pull-target',
      'a hosted asset name contains a character Windows cannot store in a file name',
      'asset name contained a Windows-reserved character or a trailing dot or space',
    );
  }
}

async function writeAsset(assetsRoot: string, target: string, bytes: Buffer): Promise<void> {
  const staging = join(assetsRoot, `.pull-${randomBytes(8).toString('hex')}.part`);
  try {
    await writeFile(staging, bytes, { flag: 'wx' });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {});
    throw new BuildFailure(
      'media-pull-target',
      'a downloaded image could not be written into the assets directory',
      String((error as Error).message ?? error),
    );
  }
}

async function verifyExisting(path: string, digest: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return false;
  }
  if (!info.isFile()) {
    throw new BuildFailure(
      'media-pull-target',
      'a local asset path is occupied by something that is not a regular file',
      `not a regular file: local asset path`,
    );
  }
  const bytes = await readFile(path);
  return createHash('sha256').update(bytes).digest('hex') === digest;
}

async function downloadAsset(
  reference: MediaReference,
  config: MediaConfig,
  limits: MediaPublishLimits,
): Promise<Buffer> {
  const url = `${config.publicBaseUrl}${reference.assetPath}`;
  for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(limits.requestTimeoutMs),
      });
    } catch (error) {
      if (attempt === limits.attempts) {
        throw new BuildFailure(
          'media-pull-unreachable',
          'a hosted image could not be fetched for archiving',
          `${url}: ${String((error as Error).message ?? error)}`,
        );
      }
      await delay(limits.retryDelayMs * attempt);
      continue;
    }
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new BuildFailure(
        'media-pull-redirect',
        'a hosted image answered with a redirect, which is refused',
        `${url}: status ${response.status}`,
      );
    }
    if (isRetryableStatus(response.status) && attempt < limits.attempts) {
      await discard(response);
      await delay(limits.retryDelayMs * attempt);
      continue;
    }
    if (response.status !== 200) {
      await discard(response);
      throw new BuildFailure(
        'media-pull-unreachable',
        'a hosted image did not return a successful response',
        `${url}: status ${response.status}`,
      );
    }
    const declared = response.headers.get('content-length');
    if (declared !== null && Number(declared) > limits.maxObjectBytes) {
      await discard(response);
      throw new BuildFailure(
        'media-pull-mismatch',
        'a hosted image is larger than the validated image size budget',
        `${url}: content-length ${declared}`,
      );
    }
    const body = await readBoundedBytes(
      response,
      limits.maxObjectBytes,
      (bytes) =>
        new BuildFailure(
          'media-pull-mismatch',
          'a hosted image is larger than the validated image size budget',
          `${url}: read ${bytes} bytes`,
        ),
    );
    if (body.digest !== reference.digest) {
      throw new BuildFailure(
        'media-pull-mismatch',
        'a hosted image does not hash to the digest its URL names',
        `${url}: expected ${reference.digest}, found ${body.digest}`,
      );
    }
    return body.body;
  }
  throw new BuildFailure(
    'media-pull-unreachable',
    'a hosted image could not be fetched for archiving after bounded retries',
    `${url}: retry budget exhausted`,
  );
}

/** Download or reuse every referenced asset and rewrite the Markdown references. */
export async function pullMedia(
  options: MediaPullOptions,
  config: MediaConfig,
  limits: MediaPublishLimits = MEDIA_PUBLISH_LIMITS,
): Promise<MediaPullSummary> {
  const content = options.contentDirectory;
  if (isAbsolute(options.assetsDirectory)) {
    throw new BuildFailure(
      'media-pull-target',
      'the assets directory must be a path relative to the content directory',
      'assets directory was absolute',
    );
  }
  const assetsRoot = join(content, options.assetsDirectory);
  const inside = relative(content, assetsRoot);
  if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
    throw new BuildFailure(
      'media-pull-target',
      'the assets directory must stay inside the content directory',
      'assets directory escaped the content root',
    );
  }
  if (
    inside === '' ||
    inside
      .split(sep)
      .some((segment) => segment === 'node_modules' || segment.startsWith('.'))
  ) {
    throw new BuildFailure(
      'media-pull-target',
      'the assets directory must be a visible directory outside hidden and dependency directories',
      'assets directory was empty, hidden, or inside node_modules',
    );
  }
  await assertRealAssetsDirectory(content, inside);

  const assets = new Map<string, Promise<'pulled' | 'reused'>>();
  const ensure = (reference: MediaReference): Promise<'pulled' | 'reused'> => {
    const key = `${reference.digest}/${reference.fileName}`;
    const cached = assets.get(key);
    if (cached !== undefined) return cached;
    const task = (async (): Promise<'pulled' | 'reused'> => {
      const target = join(assetsRoot, `${reference.digest}-${reference.fileName}`);
      if (await verifyExisting(target, reference.digest)) return 'reused';
      if (options.dryRun) return 'pulled';
      const bytes = await downloadAsset(reference, config, limits);
      await mkdir(assetsRoot, { recursive: true });
      await writeAsset(assetsRoot, target, bytes);
      return 'pulled';
    })();
    assets.set(key, task);
    return task;
  };

  let filesScanned = 0;
  let filesRewritten = 0;
  let referencesRewritten = 0;
  const pending: { readonly file: string; readonly text: string }[] = [];
  for (const file of await markdownFiles(content)) {
    filesScanned += 1;
    const source = await readFile(file, 'utf8');
    const references = scanMediaReferences(source, config.publicBaseUrl);
    if (references.length === 0) continue;
    for (const reference of references) {
      assertPortableAssetName(reference.fileName);
      await ensure(reference);
    }
    const hrefs = new Map<string, string>();
    const hrefFor = (reference: MediaReference): string => {
      const cached = hrefs.get(reference.assetPath);
      if (cached !== undefined) return cached;
      const target = join(assetsRoot, `${reference.digest}-${reference.fileName}`);
      const fromNote = relative(dirname(file), target).split(sep).join('/');
      const href = encodeRelativePath(fromNote);
      hrefs.set(reference.assetPath, href);
      return href;
    };
    const rewritten = rewriteMediaReferences(source, config.publicBaseUrl, hrefFor, references);
    referencesRewritten += rewritten.references;
    filesRewritten += 1;
    pending.push({ file, text: rewritten.text });
  }

  let assetsPulled = 0;
  let assetsReused = 0;
  for (const state of await Promise.all(assets.values())) {
    if (state === 'pulled') assetsPulled += 1;
    else assetsReused += 1;
  }

  // Every byte is verified above; only now may a note stop naming its host, so
  // a mid-corpus refusal leaves the whole repository on its hosted URLs.
  if (!options.dryRun) {
    for (const entry of pending) await writeFile(entry.file, entry.text);
  }

  return {
    filesScanned,
    filesRewritten,
    assetsPulled,
    assetsReused,
    referencesRewritten,
    dryRun: options.dryRun,
  };
}
