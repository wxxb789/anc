/** The committed SVG fixtures and the sizes their documents define. */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_ROOT = fileURLToPath(new URL('../fixtures/svg/', import.meta.url));

export type SvgKind = 'benign' | 'hostile';

export const svgFixtureNames = (kind: SvgKind): string[] => readdirSync(join(FIXTURE_ROOT, kind)).sort();

export const svgFixture = (kind: SvgKind, name: string): Buffer => readFileSync(join(FIXTURE_ROOT, kind, name));

/** CSS layout size and emitted pixel size of every benign fixture, by stem. */
export const BENIGN_SIZES: Readonly<
  Record<string, { readonly css: readonly [number, number]; readonly pixels: readonly [number, number] }>
> = {
  'arrow-labels': { css: [560, 220], pixels: [1120, 440] },
  'cjk-text': { css: [560, 240], pixels: [1120, 480] },
  'clip-paths': { css: [560, 320], pixels: [1120, 640] },
  'explicit-size': { css: [640, 320], pixels: [1280, 640] },
  'filters': { css: [640, 300], pixels: [1280, 600] },
  'gradients': { css: [600, 300], pixels: [1200, 600] },
  'latin-text': { css: [520, 200], pixels: [1040, 400] },
  'lighting': { css: [400, 240], pixels: [800, 480] },
  'line-art': { css: [480, 240], pixels: [960, 480] },
  'masks': { css: [600, 300], pixels: [1200, 600] },
  'physical-mm': { css: [378, 189], pixels: [755, 377] },
  'shared': { css: [360, 160], pixels: [720, 320] },
  'small-text': { css: [320, 140], pixels: [640, 280] },
  'stylesheet': { css: [480, 240], pixels: [960, 480] },
  'symbols': { css: [420, 120], pixels: [840, 240] },
  'transparent': { css: [320, 320], pixels: [640, 640] },
  'viewbox-only': { css: [720, 340], pixels: [1440, 680] },
};
