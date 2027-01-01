/**
 * One harness for the link-preview browser gates: a cached build of a shared
 * corpus ({@link previewCorpus}, also built by `csp-meta` and
 * `producer-metadata`), one Chromium per file, and per test a private server,
 * context, page, and Worker instrument, so tests can run concurrently.
 */

import assert from 'node:assert/strict';
import { beforeAll } from 'vitest';
import type { Locator, Page } from 'playwright';

import { serveDist, type ServedSite } from './browser-site.ts';
import { useBrowser } from './browser.ts';
import { buildCached } from './build-cache.ts';

export const PANEL = '#link-preview';

/**
 * alpha links beta, gamma, and delta (a heading only: an empty excerpt); gamma
 * links alpha and beta, so a page that is neither can preview both. beta's
 * aliases are deliberately not alphabetical.
 */
function runtimeFiles(alphaTitle: string): Record<string, string> {
  return {
    'alpha.md': `---\ntitle: "${alphaTitle}"\n---\n\n# ${alphaTitle}\n\nAlpha body links to [[beta]], [[gamma]], and [[delta]].\n`,
    'beta.md':
      '---\ntitle: Beta Note\naliases: ["Zulu Beta", "Alpha Beta"]\n---\n# Beta Heading\n\nBeta excerpt paragraph for the preview.\n',
    'gamma.md': '---\ntitle: Gamma\n---\n\n# Gamma\n\nGamma links to [[alpha]] and [[beta]].\n',
    'delta.md': '# Delta\n',
  };
}

/** The alias the design-contract corpus deliberately gives to two different notes. */
export const SHARED_ALIAS = 'shared';

/** Planted strings: they can only appear in output if the withheld note leaked. */
export const WITHHELD_TITLE = 'WithheldTitleZZQ';
export const WITHHELD_BODY = 'withheldbodyzzq';

/**
 * What `tests/preview-content.test.ts` hovers from: non-alphabetical
 * aliases, CJK and emoji, an empty excerpt, the language fallback, and the
 * same alias on two notes (`emoji` and `shared`) — the case row 2 names and
 * `content-semantics.md` permits.
 */
const CONTENT_FILES: Readonly<Record<string, string>> = {
  // The page every preview is opened from. `[[withheld]]` becomes a live
  // `/private/` anchor and the external link keeps its off-origin URL. The
  // `[unknown](/notes/missing/)` link is here as the author wrote it, but the
  // producer degrades an unresolved Markdown link to plain text, so the
  // unknown-target check injects a probe anchor with that href and says so.
  'source.md': [
    '# Source',
    '',
    'Body links to [[zh]], [[emoji]], [[empty]], [[fallback]], [[shared]], [[markup]], and [[withheld]].',
    'Plus [unknown](/notes/missing/) and [external](https://example.com/notes/emoji/).',
    '',
  ].join('\n'),
  // A foreign-language note: its metadata must be marked with `lang` when the
  // panel is shown on the default-language page below.
  'zh.md': ['---', 'language: zh-CN', '---', '# 中文标题', '', '这是中文摘要正文。', ''].join('\n'),
  // Non-alphabetical aliases, including CJK, plus `shared`, which the shared
  // note below also claims. If any layer re-sorted by collation, `zulu` would
  // land last.
  'emoji.md': [
    '---',
    'aliases: ["zulu", "苹果", "Alpha", "shared"]',
    '---',
    '# Wave 🌊',
    '',
    'Emoji wave 🌊 and 中文 body text.',
    '',
  ].join('\n'),
  // Heading only: the excerpt must be empty, and the panel must still render a
  // (present, empty) excerpt paragraph rather than dropping it.
  'empty.md': ['# Empty', ''].join('\n'),
  // No language frontmatter: the DB stores the navigation fallback, so the
  // panel must not repeat the page's own language as a redundant `lang`.
  'fallback.md': ['# Fallback', '', 'Fallback body with no language field.', ''].join('\n'),
  'shared.md': [
    '---',
    'aliases: ["shared", "其他"]',
    '---',
    '# Shared alias note',
    '',
    'Body for the shared alias note.',
    '',
  ].join('\n'),
  // Metadata only an HTML parser would treat as elements: it must stay text.
  'markup.md': '---\ntitle: "<i>Title</i>"\naliases: ["<em>Older"]\n---\n# Markup Title\n\nMarkup body.\n',
  'withheld.md': [
    '---',
    'publish: false',
    '---',
    `# ${WITHHELD_TITLE}`,
    '',
    WITHHELD_BODY,
    '',
  ].join('\n'),
};

/** The targets every content assertion hovers from `/notes/source/`. */
export const TARGETS = ['zh', 'emoji', 'empty', 'fallback', 'shared', 'markup'] as const;

/**
 * What `tests/producer-metadata.test.ts` follows to public routes: frontmatter
 * tags, aliases, and language on a nested note, and a wikilink to it by path.
 * The linking note is not `source.md`, which the content files own.
 */
const PRODUCER_FILES: Readonly<Record<string, string>> = {
  'Projects/deep/note.md':
    '---\nslug: custom-note\nlanguage: zh-CN\ndescription: A concise public summary.\n' +
    'tags:\n  - Security\n  - field notes\naliases:\n  - Earlier Note\n  - 旧标题\n---\n\n# Tagged note\n\nBody.\n',
  'producer-source.md': '# Source\n\n[[Projects/deep/note]]\n',
};

/**
 * One corpus for every gate that only reads a built site, so the run renders it
 * once: `buildCached` keys on the bytes, and any difference is another build.
 * The parts share no slug, and every assertion reads its own part by slug or
 * route. `[[alpha]]` still means `alpha.md` although `emoji` claims the alias
 * `Alpha`: a slug resolves before an alias.
 *
 * `alphaTitle` is the one byte a redeploy changes.
 */
export function previewCorpus(alphaTitle = 'Alpha One'): Record<string, string> {
  return { ...runtimeFiles(alphaTitle), ...CONTENT_FILES, ...PRODUCER_FILES };
}

/** Bytes served in place of the built file for every path matching `pattern`. */
export interface Override {
  pattern: RegExp;
  body: Uint8Array;
  /** Chunked and never ended: only a reader that stops at its own cap ever answers. */
  unending?: boolean;
}

export const SNAPSHOT_ROUTE = /^\/data\/site\./;
export const WASM_ROUTE = /^\/wasm\/sqlite3\..*\.wasm$/;

export interface PreviewServer extends ServedSite {
  override(next: Override | undefined): void;
}

async function servePreview(dist: string): Promise<PreviewServer> {
  let override: Override | undefined;
  const served = await serveDist(dist, {
    onRequest: (pathname, _request, response, headers) => {
      if (override === undefined || !override.pattern.test(pathname)) return false;
      // `no-store`: a poisoned answer must not satisfy the retry from cache.
      response.writeHead(200, {
        ...headers,
        'Cache-Control': 'no-store',
        'Content-Type': pathname.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
        ...(override.unending === true ? {} : { 'Content-Length': String(override.body.byteLength) }),
      });
      if (override.unending === true) response.write(override.body);
      else response.end(override.body);
      return true;
    },
  });
  return Object.assign(served, {
    override(next: Override | undefined) {
      override = next;
    },
  });
}

/** What the in-page instrument records, as `window.__preview`. */
export interface PreviewLog {
  /** `preview` slugs posted to a Worker, held ones included. */
  posted: string[];
  replies: { id: number; ok: boolean; code?: string }[];
  terminations: number;
  /** Every time the panel became visible, so a flicker cannot go unseen. */
  shown: { text: string; at: number }[];
  /** A `preview` for this slug is kept back until `release()`. */
  holdSlug?: string;
  held: number;
  releasedAt: number;
  release(): void;
}

type PreviewWindow = Window & { __preview: PreviewLog };

function instrument(): void {
  const held: (() => void)[] = [];
  const log: PreviewLog = {
    posted: [],
    replies: [],
    terminations: 0,
    shown: [],
    held: 0,
    releasedAt: -1,
    release() {
      log.releasedAt = performance.now();
      for (const post of held.splice(0)) post();
    },
  };
  (window as unknown as PreviewWindow).__preview = log;

  window.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener('message', (event: MessageEvent) => {
        const reply = event.data as PreviewLog['replies'][number] | null;
        if (typeof reply?.ok === 'boolean') log.replies.push({ id: reply.id, ok: reply.ok, code: reply.code });
      });
    }
    override postMessage(message: unknown, transfer?: unknown): void {
      const { type, slug } = message as { type?: string; slug?: string };
      if (type === 'preview') {
        log.posted.push(slug!);
        if (log.holdSlug !== undefined && slug === log.holdSlug) {
          log.held += 1;
          held.push(() => super.postMessage(message, transfer as Transferable[]));
          return;
        }
      }
      super.postMessage(message, transfer as Transferable[]);
    }
    override terminate(): void {
      log.terminations += 1;
      super.terminate();
    }
  };

  new MutationObserver(() => {
    const panel = document.querySelector<HTMLElement>('#link-preview');
    if (panel !== null && !panel.hidden) log.shown.push({ text: panel.textContent ?? '', at: performance.now() });
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
}

export function previewLog(page: Page): Promise<Omit<PreviewLog, 'release'>> {
  return page.evaluate(() => {
    const { release: _release, ...log } = (window as unknown as PreviewWindow).__preview;
    return log;
  });
}

export async function holdPreview(page: Page, slug: string | undefined): Promise<void> {
  await page.evaluate((held) => {
    (window as unknown as PreviewWindow).__preview.holdSlug = held;
  }, slug);
}

export async function releaseHeld(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as PreviewWindow).__preview.release());
}

/** Wait until the instrument's `key` holds at least `count` items. */
export async function waitForLog(
  page: Page,
  key: 'posted' | 'replies' | 'terminations' | 'held',
  count: number,
): Promise<void> {
  await page.waitForFunction(
    ([name, wanted]) => {
      const value = (window as unknown as PreviewWindow).__preview[name];
      return (typeof value === 'number' ? value : value.length) >= wanted;
    },
    [key, count] as const,
    { timeout: 30_000 },
  );
}

export function noteLink(page: Page, slug: string): Locator {
  return page.locator(`article a[href="/notes/${slug}/"]`).first();
}

export async function panelShown(page: Page, shown = true): Promise<void> {
  await page.locator(PANEL).waitFor({ state: shown ? 'visible' : 'hidden', timeout: 30_000 });
}

/** Hover the note link and return the visible panel's text. */
export async function hoverPreview(page: Page, slug: string): Promise<string> {
  await noteLink(page, slug).hover();
  await panelShown(page);
  return (await page.locator(PANEL).textContent()) ?? '';
}

/** Move the pointer off every link and wait out the close delay. */
export async function dismiss(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await panelShown(page, false);
}

/**
 * What a failed preview owes the reader: no panel (nor a description pointing at
 * one), a working anchor, and the article.
 */
export async function assertStaticFallback(page: Page, slug: string, phase: string): Promise<void> {
  const link = noteLink(page, slug);
  assert.equal(await page.locator(PANEL).isHidden(), true, `${phase}: a failed preview showed the panel`);
  assert.equal(await link.getAttribute('aria-describedby'), null, `${phase}: a hidden panel described the link`);
  assert.equal(await link.getAttribute('href'), `/notes/${slug}/`, `${phase}: the anchor lost its static href`);
  assert.match((await page.locator('article').textContent()) ?? '', /links to/, `${phase}: the article text was lost`);
}

export interface PreviewContext {
  page: Page;
  server: PreviewServer;
  /** Navigate to a note page on this test's server. */
  open(slug: string): Promise<void>;
}

export interface PreviewSite {
  /** The cached, read-only build. */
  readonly dist: string;
  /** Run `body` on an instrumented page with its own server; any uncaught page error fails it. */
  withPage<T>(body: (context: PreviewContext) => Promise<T>): Promise<T>;
}

export function usePreviewSite(): PreviewSite {
  const browser = useBrowser();
  let dist = '';
  beforeAll(async () => {
    dist = await buildCached({ files: previewCorpus() });
  }, 600_000);

  return {
    get dist() {
      return dist;
    },
    async withPage(body) {
      const server = await servePreview(dist);
      try {
        return await browser.withPage(async (page) => {
          const errors: string[] = [];
          page.on('pageerror', (error) => errors.push(error.message));
          await page.addInitScript(instrument);
          const result = await body({
            page,
            server,
            open: async (slug) => {
              await page.goto(`${server.origin}/notes/${slug}/`, { waitUntil: 'load' });
            },
          });
          assert.deepEqual(errors, [], 'the page raised uncaught errors');
          return result;
        });
      } finally {
        await server.close();
      }
    },
  };
}
