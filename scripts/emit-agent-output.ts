/**
 * Post-build step emitting `/llms.txt` and `/notes/<slug>.md` when the config
 * opted in, beside `scripts/emit-redirects.ts` and for the same reason: an
 * Astro route always writes a file, while "off" must leave `dist/`
 * byte-identical.
 *
 * The body is `src/lib/agent-output.ts`'s projection of the validated artifact.
 * The only read from `dist/` is the origin, taken from the `Sitemap:` line in
 * `robots.txt` so `astro.config.mjs` remains its single home.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LLMS_PATH,
  agentNoteFile,
  agentOutputEnabled,
  renderAgentNoteMarkdown,
  renderLlmsIndex,
  type AgentSite,
} from '../src/lib/agent-output.ts';
import { loadArtifact } from '../src/lib/artifact-source.ts';
import { mediaDeliveryOrigin } from '../src/lib/media-delivery.ts';
import { translate } from '../src/lib/translations.ts';
import { BuildFailure } from './write-report.ts';
import { CONFIG_DIRECTORY_VARIABLE, loadConfig } from './load-config.ts';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));

/** The absolute origin `robots.txt` declares in its `Sitemap:` line; fails closed without one. */
function builtSiteOrigin(root: string): string {
  let robots: string;
  try {
    robots = readFileSync(join(root, 'robots.txt'), 'utf8');
  } catch (error) {
    throw new BuildFailure(
      'agent-output-origin-unreadable',
      'the built site has no robots.txt, so its public origin is unknown',
      error instanceof Error ? error.message : String(error),
    );
  }
  const sitemap = /^Sitemap: (.+)$/m.exec(robots)?.[1]?.trim();
  if (sitemap === undefined) {
    throw new BuildFailure(
      'agent-output-origin-missing',
      'the built robots.txt names no sitemap, so its public origin is unknown',
      'robots.txt has no Sitemap: line',
    );
  }
  let url: URL;
  try {
    url = new URL(sitemap);
  } catch {
    throw new BuildFailure(
      'agent-output-origin-invalid',
      'the built robots.txt names a sitemap that is not an absolute URL',
      'Sitemap: value did not parse',
    );
  }
  return url.origin;
}

/**
 * Write the agent-facing files, or nothing.
 *
 * @param outDirectory Where the build wrote; defaults to this repository's `dist/`.
 * @param options `enabled` overrides the build environment for a caller that
 *   already knows the configuration.
 * @returns Whether output was written and how many notes it covers.
 */
export function emitAgentOutput(
  outDirectory: string = DIST,
  options: { enabled?: boolean } = {},
): { enabled: boolean; notes: number } {
  const enabled = options.enabled ?? agentOutputEnabled();
  if (!enabled) return { enabled: false, notes: 0 };

  const artifact = loadArtifact();
  const config = loadConfig(process.env[CONFIG_DIRECTORY_VARIABLE] || process.cwd());
  const mediaOrigin = mediaDeliveryOrigin();
  const site: AgentSite = {
    title: config.title,
    description: translate(config.language).siteDescription,
    origin: builtSiteOrigin(outDirectory),
    ...(config.language === undefined ? {} : { language: config.language }),
    ...(mediaOrigin === undefined ? {} : { mediaOrigin }),
  };
  const publishedSlugs = new Set(artifact.entries.map((entry) => entry.slug));

  writeFileSync(join(outDirectory, LLMS_PATH.slice(1)), renderLlmsIndex(site, artifact.entries), 'utf8');
  for (const entry of artifact.entries) {
    const path = join(outDirectory, agentNoteFile(entry.slug));
    writeFileSync(path, renderAgentNoteMarkdown(site, entry, publishedSlugs), 'utf8');
  }
  return { enabled: true, notes: artifact.entries.length };
}

function main(): number {
  try {
    emitAgentOutput();
    return 0;
  } catch (error) {
    console.error(error instanceof BuildFailure ? error.detail : error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main());
