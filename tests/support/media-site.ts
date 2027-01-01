/**
 * One built site for every read-only media gate: the reading rules, the
 * transcoded corpus, and the SVG figures. `buildCached` builds it once per run.
 */

import sharp from 'sharp';

import { diagramSvg, photographicRgb, screenshotSvg, transparentSvg } from '../../scripts/media-corpus.ts';
import { buildCached } from './build-cache.ts';
import {
  AVIF,
  GIF_ANIMATED,
  JPEG,
  PNG_PORTRAIT,
  PNG_SCREENSHOT,
  PNG_SECOND,
  PNG_THIRD,
  PNG_TRANSPARENT,
  PNG_UNICODE,
  WEBP_ANIMATED,
  WEBP_LOSSY_WIDE,
} from './media.ts';
import { BENIGN_SIZES, svgFixture } from './media-svg.ts';

/**
 * Every supported raster form in one page. `unused.png` is embedded only by a
 * withheld note: the negative control for "everything published".
 */
const GALLERY = [
  '# Gallery',
  '',
  'The lead is a captioned figure:',
  '',
  '![A narrow vertical gradient](assets/portrait.png "A portrait figure: the caption, not the alt text")',
  '',
  'A wide screenshot without a title:',
  '',
  '![A wide screenshot of a command line](assets/screenshot.png)',
  '',
  'Decorative artwork:',
  '',
  '![](assets/transparent.png)',
  '',
  'An inline image: ![a hash-named chart](assets/chart%23one.png "Inline title") and the text continues.',
  '',
  'Unicode and a space: ![](<assets/图 表 one.png>)',
  '',
  'Reference form: ![a photograph][photo]',
  '',
  'An animation: ![a GIF](assets/anim.gif)',
  '',
  'A WebP animation: ![a WebP](assets/anim.webp)',
  '',
  'A lossy WebP: ![a lossy WebP](assets/lossy.webp)',
  '',
  'An AVIF: ![an AVIF](assets/still.avif)',
  '',
  'A linked image:',
  '[![a badge](assets/portrait.png)](https://example.test/target)',
  '',
  '## After the figures',
  '',
  'A paragraph below every image, used to measure reserved layout space. See [[second]].',
  '',
  '[photo]: assets/photo.jpeg',
  '',
].join('\n');

const FIGURES = [
  '# Figures',
  '',
  'A paragraph of prose so the page has text of its own.',
  '',
  ...Object.keys(BENIGN_SIZES).flatMap((stem) => [`![${stem}](assets/${stem}.svg)`, '']),
].join('\n');

const QUALITY = [
  '# Quality',
  '',
  ...['cjk.png', 'diagram.png', 'alpha.png', 'grain.jpg', 'oriented.jpg'].flatMap((name) => [`![${name}](assets/${name})`, '']),
].join('\n');

export const RASTERS: Readonly<Record<string, Uint8Array>> = {
  'assets/portrait.png': PNG_PORTRAIT,
  'assets/screenshot.png': PNG_SCREENSHOT,
  'assets/transparent.png': PNG_TRANSPARENT,
  'assets/图 表 one.png': PNG_UNICODE,
  'assets/photo.jpeg': JPEG,
  'assets/anim.gif': GIF_ANIMATED,
  'assets/anim.webp': WEBP_ANIMATED,
  'assets/lossy.webp': WEBP_LOSSY_WIDE,
  'assets/still.avif': AVIF,
  'assets/chart#one.png': PNG_THIRD,
  'assets/unused.png': PNG_SECOND,
};

/** A representative corpus: CJK UI, thin lines, alpha, a grainy photograph, an EXIF-rotated one. */
async function qualitySources(): Promise<Record<string, Buffer>> {
  const png = (svg: string): Promise<Buffer> => sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
  const coded = Buffer.alloc(300 * 450 * 3);
  for (let index = 0; index < coded.length; index++) coded[index] = (index * 7) % 256;
  return {
    'assets/cjk.png': await png(screenshotSvg(900, 600)),
    'assets/diagram.png': await png(diagramSvg(900, 450)),
    'assets/alpha.png': await png(transparentSvg(600, 400)),
    'assets/grain.jpg': await sharp(photographicRgb(900, 600, 0x2468), { raw: { width: 900, height: 600, channels: 3 } })
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toBuffer(),
    'assets/oriented.jpg': await sharp(coded, { raw: { width: 300, height: 450, channels: 3 } })
      .jpeg({ quality: 92 })
      .withMetadata({ orientation: 6 })
      .toBuffer(),
  };
}

export interface MediaSite {
  /** Read-only. */
  readonly dist: string;
  /** Every source by its corpus path. */
  readonly media: Readonly<Record<string, Uint8Array>>;
}

export async function mediaSite(): Promise<MediaSite> {
  const media: Record<string, Uint8Array> = { ...RASTERS, ...(await qualitySources()) };
  for (const stem of Object.keys(BENIGN_SIZES)) media[`assets/${stem}.svg`] = svgFixture('benign', `${stem}.svg`);
  const dist = await buildCached({
    files: {
      'gallery.md': GALLERY,
      'second.md': '# Second\n\n![from the second note](assets/photo.jpeg)\n\n![shared](assets/shared.svg)\n',
      'figures.md': FIGURES,
      'quality.md': QUALITY,
      'withheld.md': '---\npublish: false\n---\n\n# Held\n\n![never published](assets/unused.png)\n',
    },
    media,
  });
  return { dist, media };
}
