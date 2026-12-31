/**
 * Frontmatter parsing, metadata & limit validation, `publish: false` opt-out
 * precedence, Unicode slugs, and hash fallbacks during discovery.
 */

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';

import { exclusionOptions, loadConfig } from '../scripts/load-config.ts';
import { discover, resolveCorpusLinks } from '../scripts/markdown-to-artifact.ts';
import { FIELD_LIMITS } from '../src/lib/schema.ts';
import { refusalOf } from './support/cli.ts';
import { withScratch, writeText, writeTree } from './support/scratch.ts';

// No property here reads a git date, and each real lookup spawns git.
vi.mock('../scripts/git-dates.ts', () => ({ gitDatesFor: async () => new Map() }));

function expectedHash(path: string): string {
  return `note-${createHash('sha256').update(path.normalize('NFC'), 'utf8').digest('hex').slice(0, 10)}`;
}

// --- Frontmatter parsing, facets, & limits ------------------------------------

test('a note opening with a thematic break is not frontmatter, however it parses', async () => {
  for (const [name, opener] of [
    ['plain sentence', 'Opens with a break.'],
    ['colon mapping', 'Status: draft note'],
    ['bold invalid yaml', '**Bold** opener.'],
    ['block quote', '> quoted'],
  ] as const) {
    await withScratch('tk26-break-', async (root) => {
      writeText(root, 'note.md', `---\n\n${opener}\n\n---\n\nAnd the rest.\n`);
      const found = await discover(root);
      assert.equal(found.entries.length, 1, name);
      assert.ok(found.entries[0]!.markdown.includes(opener), name);
      assert.match(found.entries[0]!.markdown, /And the rest/, name);
    });
  }
  await withScratch('tk26-break-ok-', async (root) => {
    writeText(root, 'note.md', '---\ntitle: Real\npublish: true\n---\n\n# Body\n\nprose\n');
    const found = await discover(root);
    assert.ok(!found.entries[0]!.markdown.includes('title:'));
    assert.equal(found.entries[0]!.title, 'Real');
  });
});

test('frontmatter tags and the first folder become artifact facets', async () => {
  await withScratch('producer-facets-', async (root) => {
    writeTree(root, {
      'Projects/deep/note.md':
        '---\ntags:\n  - Security\n  - field notes\naliases:\n  - Project Note\n  - 计划笔记\n---\n\n# Note\n',
      'root.md': '---\ntags: []\n---\n\n# Root\n',
    });
    const found = await discover(root);
    const nested = found.entries.find((e) => e.slug === 'projects-deep-note');
    const rootEntry = found.entries.find((e) => e.slug === 'root');
    assert.deepEqual(nested?.tags, ['Security', 'field notes']);
    assert.deepEqual(nested?.aliases, ['Project Note', '计划笔记']);
    assert.equal(nested?.collection, 'projects');
    assert.equal(rootEntry?.tags, undefined);
    assert.equal(rootEntry?.collection, undefined);
  });
});

test('slug language and description come from frontmatter', async () => {
  await withScratch('producer-frontmatter-fields-', async (root) => {
    writeTree(root, {
      '研究/简介.md': '---\nslug: zh-introduction\nlanguage: zh-CN\ndescription: A concise public summary.\n---\n\n# 简介\n',
      'alternate.md': '---\nlang: EN-gb\nlanguage: en-GB\n---\n\n# Alternate\n',
    });
    const found = await discover(root);
    const intro = found.entries.find((e) => e.slug === 'zh-introduction');
    assert.equal(intro?.language, 'zh-CN');
    assert.equal(intro?.description, 'A concise public summary.');
    assert.equal(intro?.collection, '研究');
    assert.equal(found.entries.find((e) => e.slug === 'alternate')?.language, 'en-GB');
  });
});

/** One refused note: the stable code, the public message, and the source only in private detail. */
interface Refusal {
  name: string;
  source: string;
  code: string;
  path?: string;
  message?: string;
  /** The stage that refuses, when discovery alone accepts the note. */
  resolves?: boolean;
}

const frontmatter = (line: string): string => `---\n${line}\n---\n\n# Note\n`;
const tagList = (tags: readonly string[]): string => `tags:\n${tags.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}`;
const { strings, arrays } = FIELD_LIMITS;
const overItems = (limit: number): string[] => Array.from({ length: limit + 1 }, (_, i) => `item-${i}`);

const REFUSALS: readonly Refusal[] = [
  ...(
    [
      ['invalid-slug-frontmatter', ['slug: Bad Slug', 'slug: []', 'slug: ""', 'slug: ../private', `slug: ${'a'.repeat(strings.slug + 1)}`, 'slug: 笔记--一', 'slug: Café', `slug: ${'长'.repeat(43)}`]],
      ['invalid-language-frontmatter', ['language: not_a_locale', `language: en-${Array.from({ length: 6 }, () => 'abcdef').join('-')}`, 'lang: []\nlanguage: en']],
      ['invalid-description-frontmatter', ['description: []', 'description: "   "', `description: ${'x'.repeat(strings.description + 1)}`]],
      ['invalid-title-frontmatter', ['title: []']],
    ] as const
  ).flatMap(([code, lines]) => lines.map((line) => ({ name: line.slice(0, 40), source: frontmatter(line), code }))),
  {
    name: 'conflicting lang and language',
    source: frontmatter('lang: en\nlanguage: zh-CN'),
    code: 'conflicting-language-frontmatter',
    message: 'frontmatter lang and language must name the same locale',
  },
  {
    name: 'unsafe description',
    source: frontmatter('description: "javascript:alert(1)"'),
    code: 'invalid-description-frontmatter',
    message: 'frontmatter description must be valid public text',
  },
  ...['tags: Security', 'tags: [Security, ""]', 'tags: [" Security " ]'].map((line) => ({
    name: line,
    source: frontmatter(line),
    code: 'invalid-tags-frontmatter',
    message: 'frontmatter tags must be a YAML list of non-empty text',
  })),
  ...[
    tagList(overItems(arrays.tags.items)),
    tagList(['x'.repeat(arrays.tags.itemChars + 1)]),
    tagList(['private/path']),
    tagList([`safe${String.fromCharCode(0x202e)}name`]),
  ].map((line) => ({ name: line.slice(0, 40), source: frontmatter(line), code: 'invalid-tags-frontmatter' })),
  ...[
    'aliases: Older Name',
    'aliases: ["Same", "Same"]',
    'aliases: ["private/path"]',
    `aliases: ${JSON.stringify(['x'.repeat(arrays.aliases.itemChars + 1)])}`,
    `aliases: ${JSON.stringify(overItems(arrays.aliases.items))}`,
  ].map((line) => ({
    name: line.slice(0, 40),
    source: frontmatter(line),
    code: 'invalid-aliases-frontmatter',
    message: 'frontmatter aliases must be a YAML list of non-empty text',
  })),
  { name: 'over-long title', source: `# ${'x'.repeat(strings.title + 1)}\n`, code: 'title-too-long', resolves: true },
  {
    name: 'over-long collection folder',
    path: `${'x'.repeat(strings.collection + 1)}/private-note.md`,
    source: '# Note\n',
    code: 'collection-folder-too-long',
  },
  // A block that opens, carries `publish`, and never closes may not publish as prose.
  {
    name: 'unterminated block',
    source: '---\ntitle: Plan\npublish: false\n\n# Withheld\n\nCANARY-BODY\n',
    code: 'unrecognised-frontmatter',
  },
  {
    name: 'unterminated long block',
    source: `---\n${Array.from({ length: 200 }, (_, i) => `key${i}: value`).join('\n')}\npublish: false\n\n# Withheld\n`,
    code: 'unrecognised-frontmatter',
  },
  { name: 'malformed YAML', source: '---\ntitle: [unclosed\npublish: false\n---\n\n# Note\n', code: 'malformed-frontmatter' },
  // Near misses of the opt-out flag fail loudly rather than publishing.
  ...['no', 'No', 'off', '"false"', '0', 'nope'].map((spelling) => ({
    name: `publish: ${spelling}`,
    source: frontmatter(`publish: ${spelling}`),
    code: 'non-boolean-publish-flag',
  })),
];

test.each(REFUSALS)('$code refuses $name, naming the source only in detail', async (refusal) => {
  const path = refusal.path ?? 'private-note.md';
  await withScratch('producer-refusal-', async (root) => {
    writeText(root, path, refusal.source);
    const failure = await refusalOf(async () => {
      const found = await discover(root);
      if (refusal.resolves === true) await resolveCorpusLinks(found);
    });
    assert.equal(failure.code, refusal.code);
    if (refusal.message !== undefined) assert.equal(failure.message, refusal.message);
    assert.ok(failure.detail.includes('private-note'), failure.detail);
    assert.ok(!failure.message.includes('private-note'), failure.message);
  });
});

test('a slug override colliding with a path slug keeps the sorted first source', async () => {
  await withScratch('producer-slug-collision-', async (root) => {
    writeTree(root, { 'first.md': '---\nslug: shared\n---\n\n# First\n', 'shared.md': '# Shared\n' });
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug), ['shared']);
    assert.deepEqual(found.dropped, [{ path: 'shared.md', reason: 'slug-collision', collidedWith: 'first.md' }]);
  });
});

test('a non-ASCII first folder is part of the slug and names the collection', async () => {
  await withScratch('producer-cjk-collection-', async (root) => {
    writeTree(root, { '研究/note.md': '# Note\n', '🌱/other.md': '# Other\n' });
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['other', '研究-note']);
    assert.equal(found.entries.find((e) => e.slug === '研究-note')?.collection, '研究');
    assert.equal(found.entries.find((e) => e.slug === 'other')?.collection, undefined);
  });
});

test('the same alias may belong to two notes, and an alias may equal another note’s slug', async () => {
  await withScratch('producer-alias-shared-', async (root) => {
    writeTree(root, {
      'first.md': '---\naliases: ["Shared Name", "second"]\n---\n\n# First\n',
      'second.md': '---\naliases: ["Shared Name"]\n---\n\n# Second\n',
    });
    const artifact = await discover(root);
    assert.deepEqual(artifact.entries.find((e) => e.slug === 'first')?.aliases, ['Shared Name', 'second']);
    assert.deepEqual(artifact.entries.find((e) => e.slug === 'second')?.aliases, ['Shared Name']);
    assert.equal(artifact.entries.length, 2);
  });
});

test('aliases remain metadata rather than wikilink targets', async () => {
  await withScratch('producer-alias-link-', async (root) => {
    writeTree(root, {
      'target.md': '---\naliases: ["Old Name"]\n---\n\n# Target\n',
      'source.md': '# Source\n\n[[Old Name]]\n',
    });
    const found = await discover(root);
    const findings = await resolveCorpusLinks(found);
    assert.deepEqual(found.entries.find((e) => e.slug === 'source')?.outgoing, []);
    assert.ok(findings.some((r) => r.outcome === 'unresolved' && r.link === '[[Old Name]]'));
  });
});

test('the configured site language fills in only the notes that declare none', async () => {
  await withScratch('producer-site-language-', async (root) => {
    writeTree(root, {
      'publish.config.yaml': 'language: zh-CN\n',
      'plain.md': '# 园艺\n\n今天我们讨论番茄。\n',
      'english.md': '---\nlanguage: en\n---\n\n# English\n',
    });
    const found = await discover(root, exclusionOptions(loadConfig(root)));
    assert.equal(found.entries.find((e) => e.slug === 'plain')?.language, 'zh-CN');
    assert.equal(found.entries.find((e) => e.slug === 'english')?.language, 'en');
    assert.equal((await discover(root)).entries.find((e) => e.slug === 'plain')?.language, undefined);
  });
});

// --- `publish: false` opt-out & malformed frontmatter -------------------------

test('an opt-out publishes nowhere whatever spelling its frontmatter block uses', async () => {
  const BOM = String.fromCharCode(0xfeff);
  const variants: Record<string, string> = {
    bom: `${BOM}---\npublish: false\n---\n\n# Withheld\n\nCANARY-BODY\n`,
    'bom-crlf': `${BOM}---\r\npublish: false\r\n---\r\n\r\n# Withheld\r\n\r\nCANARY-BODY\r\n`,
    'padded-open': '---  \npublish: false\n---\n\n# Withheld\n\nCANARY-BODY\n',
    'padded-both': '--- \t\npublish: false\n--- \n\n# Withheld\n\nCANARY-BODY\n',
    'yaml-document-end': '---\npublish: false\n...\n\n# Withheld\n\nCANARY-BODY\n',
  };
  for (const [name, source] of Object.entries(variants)) {
    await withScratch(`producer-optout-${name}-`, async (root) => {
      writeTree(root, { 'withheld.md': source, 'open.md': '# Open\n\nprose\n' });
      const found = await discover(root);
      assert.deepEqual(found.entries.map((e) => e.slug), ['open'], name);
      assert.deepEqual(found.dropped, [{ path: 'withheld.md', reason: 'excluded-by-frontmatter' }], name);
      assert.ok(!JSON.stringify(found.entries).includes('CANARY-BODY'), name);
    });
  }
  await withScratch('producer-optout-bom-published-', async (root) => {
    writeText(root, 'kept.md', `${BOM}---\ntitle: Kept\n---\n\nbody\n`);
    const [entry] = (await discover(root)).entries;
    assert.equal(entry?.title, 'Kept');
    assert.ok(!entry?.markdown.includes('title:'));
  });
});

test('an unterminated break with no publish key is prose', async () => {
  await withScratch('producer-optout-rule-', async (root) => {
    writeText(root, 'note.md', '---\n\nOpens with a break and never closes it.\n');
    assert.equal((await discover(root)).entries.length, 1);
  });
});

test('publish: false is honoured, and outranks a re-including pattern', async () => {
  await withScratch('tk26-flag-', async (root) => {
    writeTree(root, {
      'private.md': '---\npublish: false\n---\n\n# Private\n\nwithheld prose\n',
      'open.md': '---\npublish: true\n---\n\n# Open\n\nprose\n',
      'plain.md': '# Plain\n\nprose\n',
    });
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['open', 'plain']);
    assert.deepEqual(found.dropped, [{ path: 'private.md', reason: 'excluded-by-frontmatter' }]);

    const reincluded = await discover(root, {
      exclude: ['*.md', '!private.md', '!open.md', '!plain.md'],
      excludeSource: 'publish.config.ts',
    });
    assert.ok(!reincluded.entries.some((e) => e.slug === 'private'));

    const open = found.entries.find((e) => e.slug === 'open')!;
    assert.ok(!open.markdown.includes('publish:'));
    await resolveCorpusLinks(found);
    assert.ok(!open.excerpt.includes('publish:'));
  });
});

test('thematic breaks in a body are not frontmatter', async () => {
  await withScratch('tk26-thematic-', async (root) => {
    writeText(root, 'note.md', '# Note\n\n---\n\nAfter the break.\n\n---\n\nAnd after the second.\n');
    const found = await discover(root);
    assert.equal(found.entries.length, 1);
    assert.match(found.entries[0]!.markdown, /After the break[\s\S]*And after the second/);
  });
});

// --- Unicode slugs & hash fallbacks -------------------------------------------

test('a path that derives no slug publishes under a hash of its own path', async () => {
  await withScratch('producer-hash-slug-', async (root) => {
    writeTree(root, { '___.md': '# No route key\n', '🌱.md': '# Seedling\n', '---.md': '# Dashes\n', 'note.md': '# Note\n' });
    const found = await discover(root);
    assert.deepEqual(
      found.entries.map((e) => e.slug).sort(),
      [expectedHash('---.md'), expectedHash('___.md'), expectedHash('🌱.md'), 'note'].sort(),
    );
    assert.deepEqual(found.dropped, []);
    assert.match(expectedHash('🌱.md'), /^note-[0-9a-f]{10}$/);
  });
});

test('a hash slug is stable across runs and independent of sibling files', async () => {
  const slugOf = (siblings: readonly string[]): Promise<string | undefined> =>
    withScratch('producer-hash-stable-', async (root) => {
      writeText(root, 'garden/🌱.md', '# Seedling\n');
      for (const sibling of siblings) writeText(root, sibling, '# Sibling\n');
      return (await discover(root)).entries.find((e) => e.markdown.startsWith('# Seedling'))?.slug;
    });
  const alone = await slugOf([]);
  assert.equal(alone, expectedHash('garden/🌱.md'));
  assert.equal(await slugOf([]), alone);
  assert.equal(await slugOf(['garden/🌻.md', 'a.md', 'garden/zz.md', '🌱.md']), alone);
});

test('CJK-only filenames publish under Unicode slugs and do not collide', async () => {
  await withScratch('producer-cjk-slug-', async (root) => {
    writeTree(root, {
      '日记/今天.md': '# 今天\n',
      '日记/明天.md': '# 明天\n',
      '工作/2024.md': '# 工作\n',
      '日记/2024.md': '# 日记\n',
      'Projects/观点.md': '# 观点\n',
    });
    const found = await discover(root);
    assert.deepEqual(
      found.entries.map((e) => e.slug).sort(),
      ['projects-观点', '工作-2024', '日记-2024', '日记-今天', '日记-明天'],
    );
    assert.deepEqual(found.dropped, []);
    assert.equal(found.entries.find((e) => e.slug === '日记-今天')?.collection, '日记');
  });
});

test('decomposed and composed spellings of one filename derive one slug', async () => {
  const nfd = 'Café'.normalize('NFD');
  assert.notEqual(nfd, 'Café'.normalize('NFC'));
  for (const spelling of [nfd, 'Café'.normalize('NFC')]) {
    await withScratch('producer-nfd-slug-', async (root) => {
      writeText(root, `${spelling}.md`, '# Cafe\n');
      assert.equal((await discover(root)).entries[0]?.slug, 'café'.normalize('NFC'));
    });
  }
});

test('an over-long derived slug falls back to the hash rather than failing', async () => {
  const cjk = '长'.repeat(50);
  const ascii = 'a'.repeat(129);
  await withScratch('producer-long-slug-', async (root) => {
    writeTree(root, { [`${cjk}.md`]: '# Long CJK\n', [`${ascii}.md`]: '# Long ASCII\n', [`${'长'.repeat(42)}.md`]: '# Fits\n' });
    const found = await discover(root);
    const slugOf = (heading: string) => found.entries.find((e) => e.markdown.startsWith(`# ${heading}`))?.slug;
    assert.equal(slugOf('Long CJK'), expectedHash(`${cjk}.md`));
    assert.equal(slugOf('Long ASCII'), expectedHash(`${ascii}.md`));
    assert.equal(slugOf('Fits'), '长'.repeat(42));
  });
});

test('a frontmatter slug override accepts the Unicode grammar', async () => {
  await withScratch('producer-unicode-override-', async (root) => {
    writeText(root, 'a.md', `---\nslug: ${'笔记-一'.normalize('NFD')}\n---\n\n# A\n`);
    assert.equal((await discover(root)).entries[0]?.slug, '笔记-一');
  });
});

test('wikilinks and relative links to CJK-named notes resolve to their slugs', async () => {
  await withScratch('producer-cjk-links-', async (root) => {
    writeTree(root, {
      '日记/今天.md': '# 今天\n',
      'Projects/观点.md': '# 观点\n\n见 [[今天]]，[x](../日记/今天.md)，[[日记/今天]]。\n',
    });
    const found = await discover(root);
    const findings = await resolveCorpusLinks(found);
    const source = found.entries.find((e) => e.slug === 'projects-观点')!;
    assert.deepEqual(source.outgoing, ['日记-今天']);
    assert.deepEqual(findings, []);
    assert.equal((source.markdown.match(/\/日记-今天\//g) ?? []).length, 3);
  });
});
