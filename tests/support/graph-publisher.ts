/**
 * An image publisher over a virtual media set, for driving the link traversal
 * without staging bytes.
 */

import { resolveImageTarget, type ImagePublisher } from '../../src/lib/media.ts';

/** The content-addressed URL a virtual media file publishes as. */
export function virtualAssetUrl(fill: string, name: string): string {
  return `/_assets/${fill.repeat(64)}-${name}`;
}

/** Publishes exactly the paths in `media`, resolved the way the producer resolves them. */
export function virtualPublisher(media: ReadonlyMap<string, string>): ImagePublisher {
  return {
    async publish({ notePath, target, isWikilink }) {
      const resolved = resolveImageTarget(
        target,
        notePath,
        (path) => (media.has(path) ? path : undefined),
        isWikilink,
      );
      if (resolved.kind === 'external') return { kind: 'external' };
      if (resolved.kind !== 'local') return { kind: 'failed', reason: resolved.kind };
      const url = media.get(resolved.path);
      return url === undefined ? { kind: 'failed', reason: 'unsupported' } : { kind: 'published', url };
    },
  };
}
