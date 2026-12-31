/**
 * The one CLI-built site of the snapshot domain: CJK and emoji names, a
 * site-language default, and a referenced image. `unicode-slugs` reads its
 * content and `host-snapshot-policy` reads its URL layout, so one `buildCached`
 * serves both.
 */

import { buildCached } from './build-cache.ts';
import { PNG_UNICODE } from './media.ts';

export const unicodeSite = (): Promise<string> =>
  buildCached({
    config: 'language: zh-CN\n',
    files: {
      '日记/今天.md': '# 今天\n\n今天我们讨论番茄的种植方法和浇水频率。\n',
      '日记/明天.md': '# 明天\n\n明天继续。\n\n![a picture](pic.png)\n',
      'Projects/观点.md': '# 观点\n\n见 [[今天]] 和 [明天](../日记/明天.md)。\n',
      '🌱.md': '---\nlanguage: en\n---\n\n# Seedling\n\nAn English note with an emoji name.\n',
    },
    media: { '日记/pic.png': PNG_UNICODE },
  });
