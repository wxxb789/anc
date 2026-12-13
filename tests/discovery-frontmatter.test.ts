/**
 * Frontmatter parsing, metadata & limit validation, `publish: false` opt-out
 * precedence, Unicode slugs, and hash fallbacks during discovery.
 */

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { exclusionOptions, loadConfig } from '../scripts/load-config.ts';
import { discover, resolveCorpusLinks } from '../scripts/markdown-to-artifact.ts';
import { FIELD_LIMITS } from '../src/lib/schema.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { withScratch, writeText, writeTree } from './support/scratch.ts';

function expectedHash(path: string): string {
  return `note-${createHash('sha256').update(path.normalize('NFC'), 'utf8').digest('hex').slice(0, 10)}`;
}

async function expectBuildFailure(run: () => Promise<unknown>): Promise<BuildFailure> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof BuildFailure, `expected BuildFailure, got ${String(error)}`);
    return error;
  }
  return assert.fail('expected BuildFailure');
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

test('invalid remaining frontmatter fields fail with the source path only in detail', async () => {
  for (const [field, value, code] of [
    ['slug', 'Bad Slug', 'invalid-slug-frontmatter'],
    ['slug', '[]', 'invalid-slug-frontmatter'],
    ['slug', '""', 'invalid-slug-frontmatter'],
    ['slug', '../private', 'invalid-slug-frontmatter'],
    ['language', 'not_a_locale', 'invalid-language-frontmatter'],
    ['description', '[]', 'invalid-description-frontmatter'],
    ['description', '"   "', 'invalid-description-frontmatter'],
    ['title', '[]', 'invalid-title-frontmatter'],
  ] as const) {
    await withScratch('producer-frontmatter-invalid-', async (root) => {
      writeText(root, 'private-project.md', `---\n${field}: ${value}\n---\n\n# Note\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, code);
      assert.ok(failure.detail.includes('private-project.md') && !failure.message.includes('private-project.md'));
    });
  }
});

test('frontmatter metadata limits fail at the source-path seam', async () => {
  for (const [field, value, code] of [
    ['slug', 'a'.repeat(FIELD_LIMITS.strings.slug + 1), 'invalid-slug-frontmatter'],
    ['language', `en-${Array.from({ length: 6 }, () => 'abcdef').join('-')}`, 'invalid-language-frontmatter'],
    ['description', 'x'.repeat(FIELD_LIMITS.strings.description + 1), 'invalid-description-frontmatter'],
  ] as const) {
    await withScratch('producer-frontmatter-limit-', async (root) => {
      writeText(root, 'bounded.md', `---\n${field}: ${value}\n---\n\n# Note\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, code);
      assert.ok(failure.detail.includes('bounded.md') && !failure.message.includes('bounded.md'));
    });
  }
});

test('a slug override colliding with a path slug keeps the sorted first source', async () => {
  await withScratch('producer-slug-collision-', async (root) => {
    writeTree(root, { 'first.md': '---\nslug: shared\n---\n\n# First\n', 'shared.md': '# Shared\n' });
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug), ['shared']);
    assert.deepEqual(found.dropped, [{ path: 'shared.md', reason: 'slug-collision', collidedWith: 'first.md' }]);
  });
});

test('lang and language must agree when both are present', async () => {
  await withScratch('producer-language-type-', async (root) => {
    writeText(root, 'note.md', '---\nlang: []\nlanguage: en\n---\n\n# Note\n');
    assert.equal((await expectBuildFailure(() => discover(root))).code, 'invalid-language-frontmatter');
  });
  await withScratch('producer-language-conflict-', async (root) => {
    writeText(root, 'note.md', '---\nlang: en\nlanguage: zh-CN\n---\n\n# Note\n');
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'conflicting-language-frontmatter');
    assert.equal(failure.message, 'frontmatter lang and language must name the same locale');
    assert.ok(failure.detail.includes('note.md'));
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

test('producer limits and safety failures identify the source only in private detail', async () => {
  const tagLimit = FIELD_LIMITS.arrays.tags;
  for (const tags of [
    Array.from({ length: tagLimit.items + 1 }, (_, i) => `tag-${i}`),
    ['x'.repeat(tagLimit.itemChars + 1)],
    ['private/path'],
    [`safe${String.fromCharCode(0x202e)}name`],
  ]) {
    await withScratch('producer-tag-limit-', async (root) => {
      writeText(root, 'bounded-tags.md', `---\ntags:\n${tags.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}\n---\n\n# Note\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, 'invalid-tags-frontmatter');
      assert.ok(failure.detail.includes('bounded-tags.md') && !failure.message.includes('bounded-tags.md'));
    });
  }

  await withScratch('producer-description-safety-', async (root) => {
    writeText(root, 'bounded-description.md', '---\ndescription: "javascript:alert(1)"\n---\n\n# Note\n');
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'invalid-description-frontmatter');
    assert.equal(failure.message, 'frontmatter description must be valid public text');
    assert.ok(failure.detail.includes('bounded-description.md') && !failure.message.includes('bounded-description.md'));
  });

  await withScratch('producer-title-limit-', async (root) => {
    writeText(root, 'bounded-title.md', `# ${'x'.repeat(FIELD_LIMITS.strings.title + 1)}\n`);
    const failure = await expectBuildFailure(async () => resolveCorpusLinks(await discover(root)));
    assert.equal(failure.code, 'title-too-long');
    assert.ok(failure.detail.includes('bounded-title.md') && !failure.message.includes('bounded-title.md'));
  });

  await withScratch('producer-collection-limit-', async (root) => {
    writeText(root, `${'x'.repeat(FIELD_LIMITS.strings.collection + 1)}/note.md`, '# Note\n');
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'collection-folder-too-long');
    assert.ok(failure.detail.includes('/note.md') && !failure.message.includes('/note.md'));
  });
});

test('invalid alias lists fail with the source only in private detail', async () => {
  const limit = FIELD_LIMITS.arrays.aliases;
  for (const aliases of [
    'Older Name',
    '["Same", "Same"]',
    '["private/path"]',
    JSON.stringify(['x'.repeat(limit.itemChars + 1)]),
    JSON.stringify(Array.from({ length: limit.items + 1 }, (_, i) => `alias-${i}`)),
  ]) {
    await withScratch('producer-alias-invalid-', async (root) => {
      writeText(root, 'private-alias.md', `---\naliases: ${aliases}\n---\n\n# Note\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, 'invalid-aliases-frontmatter');
      assert.equal(failure.message, 'frontmatter aliases must be a YAML list of non-empty text');
      assert.ok(failure.detail.includes('private-alias.md') && !failure.message.includes('private-alias.md'));
    });
  }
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

test('a scalar or empty frontmatter tag fails without naming the file publicly', async () => {
  for (const tags of ['Security', '[Security, ""]', '[" Security " ]']) {
    await withScratch('producer-tags-', async (root) => {
      writeText(root, 'private-project.md', `---\ntags: ${tags}\n---\n\n# Note\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, 'invalid-tags-frontmatter');
      assert.equal(failure.message, 'frontmatter tags must be a YAML list of non-empty text');
      assert.ok(failure.detail.includes('private-project.md'));
    });
  }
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

test('an unterminated block carrying publish fails rather than publishing as prose', async () => {
  await withScratch('producer-optout-unterminated-', async (root) => {
    writeText(root, 'withheld.md', '---\ntitle: Plan\npublish: false\n\n# Withheld\n\nCANARY-BODY\n');
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'unrecognised-frontmatter');
    assert.match(failure.detail, /withheld\.md/);
    assert.ok(!failure.message.includes('withheld.md'));
  });
  await withScratch('producer-optout-rule-', async (root) => {
    writeText(root, 'note.md', '---\n\nOpens with a break and never closes it.\n');
    assert.equal((await discover(root)).entries.length, 1);
  });
  await withScratch('producer-optout-long-', async (root) => {
    const keys = Array.from({ length: 200 }, (_, i) => `key${i}: value`).join('\n');
    writeText(root, 'withheld.md', `---\n${keys}\npublish: false\n\n# Withheld\n\nCANARY-BODY\n`);
    assert.equal((await expectBuildFailure(() => discover(root))).code, 'unrecognised-frontmatter');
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

test('a near-miss publish flag fails loudly rather than publishing', async () => {
  for (const spelling of ['no', 'No', 'off', '"false"', '0', 'nope']) {
    await withScratch('tk26-nearmiss-', async (root) => {
      writeText(root, 'note.md', `---\npublish: ${spelling}\n---\n\n# Note\n\nwithheld prose\n`);
      const failure = await expectBuildFailure(() => discover(root));
      assert.equal(failure.code, 'non-boolean-publish-flag', spelling);
      assert.match(failure.detail, /note\.md/);
    });
  }
  await withScratch('tk26-nearmiss-ok-', async (root) => {
    writeTree(root, {
      'yes.md': '---\npublish: true\n---\n\n# Yes\n\nprose\n',
      'no.md': '---\npublish: false\n---\n\n# No\n\nprose\n',
    });
    assert.deepEqual((await discover(root)).entries.map((e) => e.slug), ['yes']);
  });
});

test('malformed YAML anywhere in the frontmatter fails rather than publishing', async () => {
  await withScratch('tk26-badyaml-', async (root) => {
    writeText(root, 'note.md', '---\ntitle: [unclosed\npublish: false\n---\n\n# Note\n\nwithheld prose\n');
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'malformed-frontmatter');
    assert.match(failure.detail, /note\.md/);
    assert.ok(!failure.message.includes('note.md'));
  });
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
  for (const bad of ['笔记--一', 'Café', '长'.repeat(43)]) {
    await withScratch('producer-unicode-override-bad-', async (root) => {
      writeText(root, 'a.md', `---\nslug: ${bad}\n---\n\n# A\n`);
      assert.equal((await expectBuildFailure(() => discover(root))).code, 'invalid-slug-frontmatter', bad);
    });
  }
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
