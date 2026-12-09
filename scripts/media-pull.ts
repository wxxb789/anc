/**
 * Reversible archiving: download this site's hosted `_assets/` images and rewrite
 * Markdown references to relative local files, so an ordinary offline build
 * keeps working without the media host.
 */

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAssetUrl } from '../src/lib/media.ts';
import type { MediaConfig } from './load-config.ts';
import {
  MEDIA_PUBLISH_LIMITS,
  discard,
  isRetryableStatus,
  readBoundedBytes,
  type MediaPublishLimits,
} from './media-client.ts';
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

function codeRanges(line: string): [number, number][] {
  const ranges: [number, number][] = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    let close = index;
    while (close < line.length && line[close] === '`') close += 1;
    const run = close - index;
    let cursor = close;
    let found = -1;
    while (cursor < line.length) {
      if (line[cursor] !== '`') {
        cursor += 1;
        continue;
      }
      let end = cursor;
      while (end < line.length && line[end] === '`') end += 1;
      if (end - cursor === run) {
        found = end;
        break;
      }
      cursor = end;
    }
    if (found === -1) {
      index = close;
      continue;
    }
    ranges.push([index, found]);
    index = found;
  }
  return ranges;
}

function scanLine(
  line: string,
  lineOffset: number,
  pattern: RegExp,
  into: MediaReference[],
): void {
  const protectedRanges = codeRanges(line);
  let cursor = 0;
  const scan = (from: number, to: number): void => {
    const segment = line.slice(from, to);
    for (const match of segment.matchAll(pattern)) {
      const digest = match[1]!;
      const encoded = match[2]!;
      const assetPath = `/_assets/${digest}-${encoded}`;
      const parsed = parseAssetUrl(assetPath);
      if (parsed === undefined) continue;
      into.push({
        start: lineOffset + from + match.index!,
        end: lineOffset + from + match.index! + match[0].length,
        digest: parsed.digest,
        fileName: parsed.fileName,
        assetPath,
      });
    }
  };
  for (const [start, end] of protectedRanges) {
    if (start > cursor) scan(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < line.length) scan(cursor, line.length);
}

const QUOTE_PREFIX = /^(?: {0,3}> ?)+/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/**
 * Every canonical hosted asset URL in Markdown outside fenced blocks and code spans.
 *
 * CommonMark §4.5: a backtick fence's info string cannot contain a backtick, so
 * a paragraph line that starts with three backticks but carries another one
 * later is inline code, not the start of a block that would hide the rest of
 * the file. CommonMark §5.1: a blockquote ending also closes any fence inside
 * it, so a fence opened under a `>` stops at the first line with fewer `>`.
 */
export function scanMediaReferences(text: string, origin: string): MediaReference[] {
  const found: MediaReference[] = [];
  const pattern = new RegExp(
    `${escapeRegExp(origin)}/_assets/([0-9a-f]{64})-([A-Za-z0-9._~%-]+)`,
    'g',
  );
  let fence:
    | { readonly marker: string; readonly length: number; readonly quoteDepth: number }
    | undefined;
  let offset = 0;
  while (offset <= text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline === -1 ? text.length : newline;
    let contentEnd = lineEnd;
    if (contentEnd > offset && text[contentEnd - 1] === '\r') contentEnd -= 1;
    const line = text.slice(offset, contentEnd);

    const prefix = QUOTE_PREFIX.exec(line)?.[0] ?? '';
    let quoteDepth = 0;
    for (const character of prefix) if (character === '>') quoteDepth += 1;
    const content = line.slice(prefix.length);

    let insideFence = false;
    if (fence !== undefined) {
      if (quoteDepth < fence.quoteDepth) {
        fence = undefined;
      } else {
        insideFence = true;
        const close = FENCE_CLOSE.exec(content)?.[1];
        if (
          quoteDepth === fence.quoteDepth &&
          close !== undefined &&
          close[0] === fence.marker &&
          close.length >= fence.length
        ) {
          fence = undefined;
        }
      }
    }
    if (!insideFence) {
      const opening = FENCE_OPEN.exec(content);
      if (
        opening !== null &&
        (opening[1]![0] !== '`' || !content.slice(opening[0].length).includes('`'))
      ) {
        fence = {
          marker: opening[1]![0]!,
          length: opening[1]!.length,
          quoteDepth,
        };
      } else {
        scanLine(line, offset, pattern, found);
      }
    }

    if (newline === -1) break;
    offset = newline + 1;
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
