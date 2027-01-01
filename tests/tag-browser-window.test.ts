/**
 * The windowed enhanced tag list: a bounded DOM over a complete logical list.
 *
 * `src/scripts/tag-browser.ts` renders only a window of the rows it has loaded,
 * because page-clock dispatch grew with the rendered list (the 0008 campaign).
 * The bound is a rendering decision, so these are the properties a reader keeps
 * from it, asserted in a real browser over tags larger than one window:
 *
 * - the DOM stays bounded while the logical collection keeps growing;
 * - every rendered row carries `aria-setsize` (the tag's complete membership,
 *   from page one, because a screen reader reads it for the list announcement)
 *   and a contiguous 1-based `aria-posinset` ending at the newest loaded row;
 * - the visible number equals the logical position, not the window-local one;
 * - released rows are one hidden spacer per side and nothing else;
 * - the final page moves focus to the first row it added, never to `<body>`;
 * - the window follows the reader's scroll position, not scroll events: a jump
 *   or a wheel run to the top reaches row 1 and no spacer enters the viewport;
 * - a width change leaves the position index usable;
 * - positions come from measured row heights, not one sampled `rowHeight`.
 *
 * One corpus carries both tags: `uniform` rows share one height at any width
 * (and rewrap when it changes), `wrapped` rows have four distinct heights.
 */

import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'vitest';
import { devices, type BrowserContext, type Page } from 'playwright';

import { TAG_PAGE_SIZE, TAG_WINDOW_SIZE } from '../src/lib/tag-browser-model.ts';
import { useBrowser } from './support/browser.ts';
import { useSite } from './support/markdown-browser.ts';

const UNIFORM = 'uniform';
/** Several windows (the resize case needs a deep released range), partial last page. */
const UNIFORM_MEMBERS = 245;
const WRAPPED = 'wrapped';
const WRAPPED_MEMBERS = 180;
const OLD_WIDTH = 412;
const NEW_WIDTH = 900;
const HEIGHT = 839;

/** A phrase long enough that repeated copies cross several lines at 412 px. */
const PHRASE = 'wrapped rows need measured geometry';

function uniformTitle(index: number): string {
  return `Uniform ${String(index).padStart(4, '0')} — a viewport width change leaves every measured row height behind`;
}

function wrappedTitle(index: number): string {
  const ordinal = String(index).padStart(3, '0');
  const [kind, copies] = (
    [['Short', 0], ['Wrapped', 2], ['Tall', 4], ['Mixed', 3]] as const
  )[index % 4]!;
  return copies === 0 ? `${kind} ${ordinal}` : `${kind} ${ordinal} — ${Array(copies).fill(PHRASE).join(' ')}`;
}

function taggedNotes(tag: string, members: number, title: (index: number) => string): [string, string][] {
  return Array.from({ length: members }, (_, offset) => {
    const slug = `${tag}-${String(offset + 1).padStart(4, '0')}`;
    const name = title(offset + 1);
    return [`${slug}.md`, `---\ntitle: "${name}"\ntags: [${tag}]\n---\n\n# ${name}\n\nBody for ${slug}.\n`];
  });
}

const site = useSite({
  files: Object.fromEntries([
    ...taggedNotes(UNIFORM, UNIFORM_MEMBERS, uniformTitle),
    ...taggedNotes(WRAPPED, WRAPPED_MEMBERS, wrappedTitle),
  ]),
});
const chromium = useBrowser();
let phone: BrowserContext;

beforeAll(async () => {
  const { defaultBrowserType: _ignored, ...profile } = devices['Pixel 7'];
  phone = await chromium.get().newContext(profile);
});

afterAll(async () => {
  await phone?.close();
});

interface RowState {
  position: number;
  setsize: number;
  top: number;
  bottom: number;
  height: number;
}

interface SpacerState {
  which: string;
  top: number;
  bottom: number;
  hidden: string | null;
}

interface ListState {
  scrollY: number;
  innerHeight: number;
  /** The list's content box top in document coordinates: where row 1 starts. */
  origin: number;
  rows: RowState[];
  spacers: SpacerState[];
  /** `before`/`after` for a spacer, `row` otherwise, in DOM order. */
  items: string[];
  counterReset: string;
  windowStart: string;
}

async function listState(page: Page): Promise<ListState> {
  return page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('#tag-browser-results')!;
    const style = getComputedStyle(list);
    const items = [...list.querySelectorAll<HTMLElement>(':scope > li')];
    return {
      scrollY: window.scrollY,
      innerHeight: window.innerHeight,
      origin:
        list.getBoundingClientRect().top +
        window.scrollY +
        Number.parseFloat(style.borderTopWidth) +
        Number.parseFloat(style.paddingTop),
      rows: items
        .filter((row) => row.hasAttribute('aria-posinset'))
        .map((row) => {
          const rect = row.getBoundingClientRect();
          return {
            position: Number(row.getAttribute('aria-posinset')),
            setsize: Number(row.getAttribute('aria-setsize')),
            top: rect.top,
            bottom: rect.bottom,
            height: rect.height,
          };
        }),
      spacers: items
        .filter((item) => item.dataset['windowSpacer'] !== undefined)
        .map((spacer) => {
          const rect = spacer.getBoundingClientRect();
          return {
            which: spacer.dataset['windowSpacer']!,
            top: rect.top,
            bottom: rect.bottom,
            hidden: spacer.getAttribute('aria-hidden'),
          };
        }),
      items: items.map(
        (item) => item.dataset['windowSpacer'] ?? (item.hasAttribute('aria-posinset') ? 'row' : 'unmarked'),
      ),
      counterReset: style.counterReset,
      windowStart: list.style.getPropertyValue('--tag-window-start'),
    };
  });
}

/** Bounded, contiguous, the tag's membership, and numbered by logical position. */
function assertWindowShape(state: ListState, members: number, label = 'window'): number[] {
  const positions = state.rows.map((row) => row.position);
  assert.ok(positions.length > 0, `${label}: no numbered rows rendered`);
  assert.ok(positions.length <= TAG_WINDOW_SIZE, `${label}: the DOM kept ${positions.length} rows`);
  positions.forEach((position, index) => {
    assert.equal(position, positions[0]! + index, `${label}: positions jumped: ${positions.join(',')}`);
  });
  for (const row of state.rows) {
    assert.equal(row.setsize, members, `${label}: a row reported setsize ${row.setsize}, not ${members}`);
  }
  const start = positions[0]! - 1;
  assert.equal(state.windowStart, String(start), `${label}: the counter variable is ${state.windowStart}`);
  assert.equal(state.counterReset, `tag-row ${start}`, `${label}: the window would renumber visibly`);
  return positions;
}

/** One hidden spacer per released range, and nothing else unnumbered. */
function assertSpacers(state: ListState, loaded: number): void {
  const releasedAbove = state.rows[0]!.position > 1;
  const releasedBelow = state.rows.at(-1)!.position < loaded;
  assert.deepEqual(
    state.items,
    [...(releasedAbove ? ['before'] : []), ...state.rows.map(() => 'row'), ...(releasedBelow ? ['after'] : [])],
    'the released ranges are not represented by exactly one spacer each',
  );
  for (const spacer of state.spacers) assert.equal(spacer.hidden, 'true', 'a spacer is exposed to assistive technology');
}

function assertSpacersOffscreen(state: ListState, label: string): void {
  for (const spacer of state.spacers) {
    assert.ok(
      spacer.bottom <= 0.5 || spacer.top >= state.innerHeight - 0.5,
      `${label}: the ${spacer.which} spacer intersects the viewport (${spacer.top}..${spacer.bottom})`,
    );
  }
}

function coveringRow(state: ListState): RowState | undefined {
  return state.rows.find((row) => row.top <= 0 && row.bottom > 0);
}

/** Let the scroll handler and its anchor correction finish, then read once. */
async function settle(page: Page, timeout = 4_000): Promise<ListState> {
  const deadline = Date.now() + timeout;
  let state = await listState(page);
  let previousScrollY = state.scrollY;
  let stable = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(50);
    state = await listState(page);
    stable = state.scrollY === previousScrollY ? stable + 1 : 0;
    previousScrollY = state.scrollY;
    const clear = state.spacers.every((spacer) => spacer.bottom <= 0.5 || spacer.top >= state.innerHeight - 0.5);
    if (clear && coveringRow(state) !== undefined && stable >= 2) break;
  }
  return state;
}

/** The newest loaded logical position, read from the rendered window. */
async function loadedSize(page: Page): Promise<number> {
  return page.evaluate(() =>
    [...document.querySelectorAll('#tag-browser-results [aria-posinset]')].reduce(
      (max, item) => Math.max(max, Number(item.getAttribute('aria-posinset'))),
      0,
    ),
  );
}

/**
 * One continuation, waiting for the logical collection to grow.
 *
 * `'dispatch'` clicks in-page, leaving the scroll position alone. `'pointer'` is
 * a reader's click, which scrolls the button into view and so makes the window
 * reposition between pages.
 */
async function loadMore(page: Page, press: 'dispatch' | 'pointer' = 'dispatch'): Promise<number> {
  const before = await loadedSize(page);
  if (press === 'pointer') await page.locator('#tag-browse-more').click();
  else await page.evaluate(() => document.getElementById('tag-browse-more')!.click());
  await page.waitForFunction(
    (count) =>
      [...document.querySelectorAll('#tag-browser-results [aria-posinset]')].some(
        (item) => Number(item.getAttribute('aria-posinset')) > count,
      ),
    before,
    { timeout: 15_000 },
  );
  return loadedSize(page);
}

async function loadUntil(page: Page, target: number, press?: 'pointer'): Promise<void> {
  let total = await loadedSize(page);
  while (total < target) total = await loadMore(page, press);
}

async function openTag(page: Page, tag: string): Promise<void> {
  await page.goto(`${site.origin}/tags/${tag}/`, { waitUntil: 'load' });
  await page.locator('#tag-browse-start').click();
  await page.waitForSelector('#tag-browser-results [aria-posinset]');
}

async function scrollToInstantly(page: Page, top: number | 'end'): Promise<void> {
  await page.evaluate(
    (target) => window.scrollTo({ top: target === 'end' ? document.body.scrollHeight : target, behavior: 'instant' }),
    top,
  );
}

async function onPhone<T>(body: (page: Page) => Promise<T>): Promise<T> {
  const page = await phone.newPage();
  try {
    return await body(page);
  } finally {
    await page.close();
  }
}

/** Put the page at the loaded tail, so the next scroll up is the reader's own. */
async function openAtTail(page: Page, tag: string, members: number): Promise<void> {
  await openTag(page, tag);
  await loadUntil(page, members);
  await scrollToInstantly(page, 'end');
  await page.waitForTimeout(120);
}

test('the window stays bounded while the list grows, and the last page keeps focus', async () => {
  await chromium.withPage(async (page) => {
    await openTag(page, UNIFORM);
    let loaded = TAG_PAGE_SIZE;
    const check = async (): Promise<number[]> => {
      const state = await listState(page);
      const positions = assertWindowShape(state, UNIFORM_MEMBERS, `${loaded} loaded`);
      assert.equal(positions.at(-1), loaded, 'the window does not end at the newest loaded logical row');
      assertSpacers(state, loaded);
      return positions;
    };
    await check();

    const lastFullPage = UNIFORM_MEMBERS - (UNIFORM_MEMBERS % TAG_PAGE_SIZE);
    while (loaded < lastFullPage) {
      loaded = await loadMore(page);
      await check();
    }

    // The next continuation exhausts the cursor and hides the button, so the
    // keyboard reader must land on the first row it added.
    await page.locator('#tag-browse-more').focus();
    await page.locator('#tag-browse-more').click();
    await page.waitForFunction(() => document.getElementById('tag-browse-more')?.hasAttribute('hidden') === true);
    loaded = UNIFORM_MEMBERS;
    const positions = await check();
    assert.equal(positions.length, TAG_WINDOW_SIZE, `the full window rendered ${positions.length} rows`);
    assert.equal(
      await page.evaluate(() => document.activeElement?.closest('[aria-posinset]')?.getAttribute('aria-posinset') ?? null),
      String(lastFullPage + 1),
      'the last continuation did not move focus to the first row it added',
    );
  });
}, 120_000);

test('an instant jump to the top lands on the first rows', async () => {
  await onPhone(async (page) => {
    await openAtTail(page, UNIFORM, UNIFORM_MEMBERS);
    await scrollToInstantly(page, 0);
    await page.waitForFunction(
      () =>
        window.scrollY === 0 &&
        document.querySelector('#tag-browser-results [aria-posinset]')?.getAttribute('aria-posinset') === '1',
      undefined,
      { timeout: 10_000 },
    );
    const state = await listState(page);
    const positions = assertWindowShape(state, UNIFORM_MEMBERS);
    assertSpacers(state, UNIFORM_MEMBERS);
    assert.equal(positions.length, TAG_WINDOW_SIZE, `the window rendered ${positions.length} rows`);
    assert.ok(state.rows[0]!.top < state.innerHeight, 'row 1 is below the viewport');
    assert.ok(state.rows[0]!.bottom > 0, 'row 1 is above the viewport');
  });
}, 120_000);

test('a continuous wheel-up run reaches row 1 without a gap or a visible spacer', async () => {
  await onPhone(async (page) => {
    await openAtTail(page, UNIFORM, UNIFORM_MEMBERS);
    await page.mouse.move(200, 400);

    const covered = new Set<number>();
    let reachedZero = false;
    for (let step = 0; step < 80 && !reachedZero; step += 1) {
      await page.mouse.wheel(0, -900);
      // The scroll handler and the reposition are frame work; let both settle.
      await page.waitForTimeout(50);
      const state = await listState(page);
      const positions = assertWindowShape(state, UNIFORM_MEMBERS, `wheel step ${step}`);
      for (const position of positions) covered.add(position);
      // When rows exist on a side, the window must extend past that viewport edge.
      if (positions[0]! > 1) {
        assert.ok(state.rows[0]!.bottom <= 0, `wheel step ${step}: the before spacer entered the viewport`);
      }
      if (positions.at(-1)! < UNIFORM_MEMBERS) {
        assert.ok(state.rows.at(-1)!.top >= state.innerHeight, `wheel step ${step}: the after spacer entered the viewport`);
      }
      reachedZero = state.scrollY === 0;
    }

    assert.equal(reachedZero, true, 'the wheel run did not reach scrollY 0');
    await page.waitForFunction(
      () => document.querySelector('#tag-browser-results [aria-posinset]')?.getAttribute('aria-posinset') === '1',
      undefined,
      { timeout: 10_000 },
    );
    assert.deepEqual(
      [...covered].sort((a, b) => a - b),
      Array.from({ length: UNIFORM_MEMBERS }, (_, index) => index + 1),
      'the covered range has a gap between row 1 and the loaded tail',
    );
  });
}, 180_000);

/**
 * A width change rewraps every row, so the cached heights and the Fenwick
 * index built over them are both invalid. The index must be usable again
 * before the next query: a reader whose viewport sits inside a released range
 * asks the descent "which row is at this offset", and a cleared index used to
 * answer row 0 at every offset — rendering the head of the list far above the
 * reader and leaving the spacer that was under them on screen.
 *
 * The window is left at the loaded tail (the only released region a settled
 * window has), the viewport is then widened — every row relaid out, the scroll
 * offset unchanged — and one jump lands the viewport inside the released
 * range's spacer. The resize may or may not schedule a sync of its own: on the
 * cleared index that pass only invalidates, so the jump's pass is the one that
 * queries, and it must not read the cleared index.
 */
test('a viewport width change leaves the position index usable for the next jump', async () => {
  // The shared context is a phone, where a viewport change is emulated; this
  // test resizes an ordinary desktop viewport instead.
  await chromium.withPage(async (page) => {
    await openTag(page, UNIFORM);
    await loadUntil(page, UNIFORM_MEMBERS);
    await scrollToInstantly(page, 'end');
    const tail = await settle(page);
    assert.equal(tail.rows.at(-1)?.position, UNIFORM_MEMBERS, 'the window did not settle at the loaded tail');

    const oldHeight = tail.rows[0]!.height;
    const releasedStart = tail.rows[0]!.position - 1;
    assert.ok(releasedStart > 0, 'the tail window released no rows above it');
    // The reference geometry is uniform rows packed from the list's content
    // top. Confirm that model against the settled window before resizing, so
    // the expectation below is a measurement rather than a guess.
    assert.ok(
      Math.abs(tail.rows[0]!.top + tail.scrollY - (tail.origin + releasedStart * oldHeight)) <= 1,
      'the settled window does not start where uniform rows put it',
    );
    const tailSpacer = tail.spacers.find((spacer) => spacer.which === 'before');
    assert.ok(tailSpacer, 'the released range above the tail window has no spacer');
    assert.ok(
      tailSpacer.bottom - tailSpacer.top > 2 * tail.innerHeight,
      'the released range is not taller than the viewport',
    );

    await page.setViewportSize({ width: NEW_WIDTH, height: HEIGHT });
    await page.waitForTimeout(250);

    const resized = await listState(page);
    const newHeight = resized.rows[0]!.height;
    assert.ok(
      Math.abs(newHeight - oldHeight) > 1,
      `the rows stayed ${oldHeight}px tall across the width change; the corpus does not rewrap`,
    );
    for (const row of resized.rows) {
      assert.ok(
        Math.abs(row.height - newHeight) <= 0.5,
        `rows are not uniform after the resize (${row.height}px against ${newHeight}px)`,
      );
    }
    assert.ok(
      Math.abs(resized.rows[1]!.top - resized.rows[0]!.top - newHeight) <= 0.5,
      'consecutive rows are not packed at one row height',
    );

    const releasedRows = resized.rows[0]!.position - 1;
    assert.ok(releasedRows > 0, 'the window lost its released range across the width change');
    const spacer = resized.spacers.find((candidate) => candidate.which === 'before');
    assert.ok(spacer, 'the released range lost its spacer across the width change');
    // Mid-row of the released range in the new geometry: an offset the reader
    // can hold, inside the spacer that still stands for those rows.
    const target = resized.origin + (Math.floor(releasedRows / 2) + 0.5) * newHeight;
    const spacerTop = spacer.top + resized.scrollY;
    const spacerBottom = spacer.bottom + resized.scrollY;
    assert.ok(
      target > spacerTop && target < spacerBottom,
      `the jump target ${target} is outside the released range (${spacerTop}..${spacerBottom})`,
    );

    await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), target);
    const state = await settle(page);

    const positions = assertWindowShape(state, UNIFORM_MEMBERS);
    assert.ok(
      positions[0]! > 1,
      `the window jumped to the head of the list after the width change (rows ${positions[0]}..${positions.at(-1)}, ` +
        `scrollY ${state.scrollY.toFixed(1)}, spacers ${state.spacers.map((candidate) => `${candidate.which} ${candidate.top.toFixed(0)}..${candidate.bottom.toFixed(0)}`).join(', ')})`,
    );
    assertSpacersOffscreen(state, 'after the width change');
    const covering = coveringRow(state);
    const expected = Math.floor((state.scrollY - resized.origin) / newHeight);
    assert.ok(covering, 'no rendered row covers the viewport top; a spacer is under the reader');
    assert.equal(
      covering.position,
      expected + 1,
      `row ${covering.position} covers the viewport top instead of row ${expected + 1} ` +
        `(scrollY ${state.scrollY.toFixed(1)}, ${newHeight}px rows, window ${positions[0]}..${positions.at(-1)})`,
    );
  }, { viewport: { width: OLD_WIDTH, height: HEIGHT } });
}, 180_000);

/**
 * The reference rows are built with the enhanced list's own markup because the
 * static route renders cards (`NoteList.astro`), whose geometry is not the
 * enhanced row's. The static route supplies the complete membership and order.
 */
interface ReferenceRow {
  /** Document offset from the list's own top. */
  top: number;
  height: number;
}

/**
 * The tag's complete static membership, across its bounded pages.
 *
 * The static route is paginated, so one page names at most `LIST_PAGE_SIZE`
 * members. The reference geometry needs the whole logical list, so this walks
 * the rendered pager anchors and leaves the page on the first one for the
 * enhanced leg.
 */
async function staticNotes(page: Page): Promise<{ href: string; title: string }[]> {
  const seen = new Set<string>();
  const notes: { href: string; title: string }[] = [];
  for (;;) {
    notes.push(
      ...(await page.evaluate(() =>
        [...document.querySelectorAll<HTMLAnchorElement>('#tag-static-list a[href^="/notes/"]')].map(
          (link) => ({ href: link.getAttribute('href') ?? '', title: link.textContent ?? '' }),
        ),
      )).filter((note) => {
        if (note.href === '' || seen.has(note.href)) return false;
        seen.add(note.href);
        return true;
      }),
    );
    const next = await page.evaluate(
      () => document.querySelector<HTMLAnchorElement>('a.pager-next')?.getAttribute('href') ?? null,
    );
    if (next === null) return notes;
    await page.goto(`${site.origin}${next}`, { waitUntil: 'load' });
  }
}

/**
 * Measure the complete logical list as enhanced rows.
 *
 * This runs before Start, while the results list is empty and visible. Every
 * static-route link becomes one row with the enhanced markup, so the measured
 * heights are the heights the enhanced list will lay out. The rows are removed
 * again before the reader starts the enhanced path.
 */
async function referenceGeometry(page: Page): Promise<ReferenceRow[]> {
  const notes = await staticNotes(page);
  await page.goto(`${site.origin}/tags/${WRAPPED}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector<HTMLElement>('#tag-browser')?.hidden === false);
  return page.evaluate((staticRows) => {
    const titles = [...staticRows]
      // The static route sorts by title (`notesForSlugs`); `byTag` pages by
      // slug. The logical list is slug-ordered, so the reference rows are too.
      .sort((left, right) => (left.href < right.href ? -1 : left.href > right.href ? 1 : 0))
      .map((note) => note.title);
    const list = document.querySelector<HTMLOListElement>('#tag-browser-results')!;
    const fragment = document.createDocumentFragment();
    titles.forEach((title, index) => {
      const item = document.createElement('li');
      item.setAttribute('aria-setsize', String(titles.length));
      item.setAttribute('aria-posinset', String(index + 1));
      const link = document.createElement('a');
      link.href = '#';
      link.textContent = title;
      item.append(link);
      fragment.append(item);
    });
    list.replaceChildren(fragment);
    const listTop = list.getBoundingClientRect().top + window.scrollY;
    const rects = [...list.querySelectorAll<HTMLElement>('li')].map((row) => row.getBoundingClientRect());
    const geometry = rects.map((rect) => ({
      top: rect.top + window.scrollY - listTop,
      height: rect.height,
    }));
    list.replaceChildren();
    return geometry;
  }, notes);
}

test('a jump into wrapped and mixed rows keeps the visible row rendered and still', async () => {
  await onPhone(async (page) => {
  await page.goto(`${site.origin}/tags/${WRAPPED}/`, { waitUntil: 'load' });

  const geometry = await referenceGeometry(page);
  assert.equal(geometry.length, WRAPPED_MEMBERS, 'the static route did not carry the complete logical list');
  const distinct = [...new Set(geometry.map((row) => Math.round(row.height)))].sort((a, b) => a - b);
  assert.ok(distinct.length >= 3, `the corpus rendered only ${distinct.length} distinct row heights`);
  assert.ok(
    distinct.at(-1)! >= distinct[0]! * 2,
    `the tallest row (${distinct.at(-1)}px) is not at least twice the shortest (${distinct[0]}px)`,
  );

  await page.locator('#tag-browse-start').click();
  await page.waitForSelector('#tag-browser-results li[aria-posinset]');
  await loadUntil(page, WRAPPED_MEMBERS, 'pointer');

  // The list's document top is fixed once the static route is detached and the
  // exhausted sentence is written; every jump below is relative to it.
  const listTop = await page.evaluate(() => {
    const list = document.querySelector('#tag-browser-results')!;
    return list.getBoundingClientRect().top + window.scrollY;
  });

  const tallest = Math.max(...geometry.map((row) => row.height));
  const tall = geometry
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => row.height >= tallest - 1 && index >= 20 && index <= WRAPPED_MEMBERS - 20)
    .map(({ index }) => index);
  const mixed = geometry
    .map((row, index) => ({ row, index }))
    .filter(
      ({ row, index }) =>
        row.height > distinct[0]! + 1 &&
        row.height < tallest - 1 &&
        index >= 20 &&
        index <= WRAPPED_MEMBERS - 20,
    )
    .map(({ index }) => index);
  assert.ok(tall.length > 0, 'the corpus produced no tall rows to jump into');
  assert.ok(mixed.length > 0, 'the corpus produced no intermediate-height rows to jump into');

  const targets = [
    tall[Math.floor(tall.length * 0.2)]!,
    tall[Math.floor(tall.length * 0.5)]!,
    tall[Math.floor(tall.length * 0.8)]!,
    mixed[Math.floor(mixed.length * 0.6)]!,
  ];

  for (const target of targets) {
    const reference = geometry[target]!;
    // Land the viewport top inside the row, not on its boundary.
    const fraction = 0.35;
    const offset = listTop + reference.top + reference.height * fraction;
    await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), offset);

    const state = await settle(page);
    const label = `row ${target + 1} (${Math.round(reference.height)}px) at offset ${Math.round(offset)}`;

    assertWindowShape(state, WRAPPED_MEMBERS, label);
    assertSpacersOffscreen(state, label);

    const covering = coveringRow(state);
    assert.ok(covering, `${label}: no rendered row covers the viewport top`);
    const renderedTarget = state.rows.find((row) => row.position === target + 1);
    assert.equal(
      covering.position,
      target + 1,
      `${label}: row ${covering.position} (top ${covering.top.toFixed(1)}, h ${covering.height.toFixed(1)}) ` +
        `covers the viewport top instead of the true row ${target + 1}; ` +
        `scrollY ${state.scrollY.toFixed(1)}, submitted ${offset.toFixed(1)}, ` +
        `target rendered ${renderedTarget ? `top ${renderedTarget.top.toFixed(1)} h ${renderedTarget.height.toFixed(1)}` : 'no'}`,
    );

    const rendered = renderedTarget;
    assert.ok(rendered, `${label}: the row under the viewport top is not rendered (spacer)`);
    const expectedTop = reference.top - (state.scrollY - listTop);
    assert.ok(
      Math.abs(rendered.top - expectedTop) <= rendered.height / 2,
      `${label}: the row under the viewport top moved ${Math.round(rendered.top - expectedTop)}px, ` +
        `more than half its ${Math.round(rendered.height)}px height`,
    );
  }

  });
}, 180_000);
