/**
 * Emits the opt-in agent-facing output: `/llms.txt` and `/notes/<slug>.md`.
 *
 * A post-build step beside `scripts/emit-redirects.ts`, run before the output
 * inventory and both scanners, and for the same shape of reason: an Astro route
 * cannot be omitted conditionally. A static endpoint is a route, and a route
 * always produces a file (or a broken one); the whole contract here is that a
 * build which did not opt in produces **no such file at all**. A step that
 * writes nothing is the only spelling of "off" that leaves `dist/` byte-identical
 * to a build from before this existed.
 *
 * What is written comes from the validated artifact (`loadArtifact`) and the
 * site's own build outputs, never from the content directory: the body is
 * `src/lib/agent-output.ts`'s projection of `entry.markdown`, which the producer
 * already stripped, resolved, and sanitized for publication.
 *
 * The one input read from `dist/` is the origin, taken from the `Sitemap:` line
 * `robots.txt` already carries. That is deliberate: the origin's single home is
 * `astro.config.mjs`, and this step runs in a different process. Reading the
 * built site's own declaration keeps the count at one rather than importing a
 * second copy of a default this module must not know.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LLMS_PATH,
  agentNotePath,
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

/**
 * The absolute origin the built site declares for itself.
 *
 * `robots.txt` names it in a `Sitemap:` directive, which is a required absolute
 * URL — the same value `canonicalUrl` resolves every other published URL
 * against. A build without one is not a site this step can project, so it fails
 * closed rather than emitting relative links.
 */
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
 * @param outDirectory Where the build actually wrote. Defaults to this
 *   repository's own `dist/`; the packaged CLI and the fixture build pass their
 *   staging directory.
 * @param options `enabled` overrides the build environment, for a caller that
 *   already knows the configuration (a test, or a future non-CLI driver).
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
    const path = join(outDirectory, ...agentNotePath(entry.slug).slice(1).split('/'));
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
