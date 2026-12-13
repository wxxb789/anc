/**
 * Shared producer-run and asset-assertion helpers for `tests/media-*.test.ts`.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import type { ContentArtifact } from '../../src/lib/schema.ts';
import { parseAssetUrl } from '../../src/lib/media.ts';
import { discover, resolveCorpusLinks, writeArtifact } from '../../scripts/markdown-to-artifact.ts';
import type { BuildFailure } from '../../scripts/write-report.ts';
import { withScratch, writeTree } from './scratch.ts';

export interface MediaWorkspace {
  readonly root: string;
  readonly content: string;
  readonly out: string;
}

export interface ProducedMedia {
  readonly artifact: ContentArtifact;
  readonly staged: ReadonlyMap<string, Buffer>;
  readonly markdown: ReadonlyMap<string, string>;
  readonly outgoing: ReadonlyMap<string, readonly string[]>;
}

export interface DeclaredAssetInfo {
  readonly url: string;
  readonly fileName: string;
  readonly digest: string;
  readonly width: number | undefined;
  readonly height: number | undefined;
}

export async function withMediaWorkspace<T>(
  prefix: string,
  files: Readonly<Record<string, string | Uint8Array>>,
  body: (workspace: MediaWorkspace) => Promise<T>,
): Promise<T> {
  return withScratch(prefix, async (root) => {
    const content = join(root, 'content');
    const out = join(root, 'out');
    mkdirSync(content, { recursive: true });
    mkdirSync(out, { recursive: true });
    writeTree(content, files);
    return body({ root, content, out });
  });
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function produceMedia(
  workspace: MediaWorkspace,
  exclude: string[] = [],
): Promise<ProducedMedia> {
  const discovery = await discover(workspace.content, { exclude });
  await resolveCorpusLinks(discovery);
  const destination = join(workspace.out, 'content.json');
  await writeArtifact(discovery, destination, { includeEdges: false });
  const artifact = JSON.parse(readFileSync(destination, 'utf8')) as ContentArtifact;
  const staged = new Map<string, Buffer>();
  const assetsDir = join(workspace.out, 'assets');
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) staged.set(name, readFileSync(join(assetsDir, name)));
  }
  return {
    artifact,
    staged,
    markdown: new Map(discovery.entries.map((entry) => [entry.slug, entry.markdown])),
    outgoing: new Map(discovery.entries.map((entry) => [entry.slug, entry.outgoing])),
  };
}

export async function expectMediaRefusal(
  workspace: MediaWorkspace,
  exclude: string[] = [],
): Promise<BuildFailure> {
  try {
    await produceMedia(workspace, exclude);
  } catch (error) {
    assert.equal((error as BuildFailure).name, 'BuildFailure', `not a disclosure-checked failure: ${String(error)}`);
    return error as BuildFailure;
  }
  assert.fail('the producer accepted an image reference it must refuse');
}

export function declaredAssets(artifact: ContentArtifact): DeclaredAssetInfo[] {
  return (artifact.assets ?? []).map((asset) => {
    const parsed = parseAssetUrl(asset.url);
    assert.ok(parsed !== undefined, `the artifact declares a non-canonical asset URL: ${asset.url}`);
    return {
      url: asset.url,
      fileName: parsed.fileName,
      digest: parsed.digest,
      width: asset.width,
      height: asset.height,
    };
  });
}

export function assetReferencesIn(markdown: string): string[] {
  return [...markdown.matchAll(/!\[[^\]]*\]\((\/_assets\/[^)\s]+)\)/g)].map((match) => match[1]!);
}
