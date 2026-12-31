/** Reading this package's sources as code, shared by the packaging gates. */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The code regions of an `.astro` file: its frontmatter, **and each `<script>`
 * body**, returned separately.
 *
 * Both regions are load-bearing and the second was missing. An Astro `<script>`
 * is bundled and shipped — eagerly, which is why a conditional tag does not keep
 * a chunk out of the output — so an import inside one is as much a build-time
 * dependency as an import in the frontmatter, and it is where a devDependency
 * import would be least visible. `src/layouts/Layout.astro:288-290` imports
 * three modules that way.
 *
 * **Separately, not concatenated.** Joining them was tried and silently lost
 * imports: a `<script>` earlier in the file contains a prose comment with an
 * unpaired backtick, and once the regions share a parse that backtick opens a
 * template literal which swallows every later region. Measured — the joined form
 * found one of the four specifiers in `Layout.astro`, the separated form finds
 * all four. Each region is its own scope in the real build too, so parsing them
 * apart is also the more faithful model.
 */
export function astroRegions(source: string): string[] {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(source)?.[1] ?? '';
  return [frontmatter, ...[...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]!)];
}

/** Every file under `directory` that `matches`, as absolute paths; none if it is absent. */
export function sourceFilesUnder(directory: string, matches: (path: string) => boolean): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) found.push(...sourceFilesUnder(path, matches));
    else if (matches(path)) found.push(path);
  }
  return found;
}
