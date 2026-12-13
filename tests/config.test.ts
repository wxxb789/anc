/**
 * Configuration loading, validation, YAML-rewrite protection, disclosure
 * boundaries, and site-level key validation (`origin`, `language`, `theme`).
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  CONFIG_FILENAME,
  CORRUPTION_GATE,
  DEFAULTS,
  DEFAULT_TITLE,
  isLoopbackOrigin,
  loadConfig,
  parseConfig,
} from '../scripts/load-config.ts';
import { DEFAULT_THEME_PRESET, THEME_PRESETS } from '../src/lib/themes.ts';
import { withScratch, writeText } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const YAML_CODES = [
  'ALIAS_PROPS', 'BAD_ALIAS', 'BAD_COLLECTION_TYPE', 'BAD_DIRECTIVE', 'BAD_DQ_ESCAPE',
  'BAD_INDENT', 'BAD_PROP_ORDER', 'BAD_SCALAR_START', 'BLOCK_AS_IMPLICIT_KEY',
  'BLOCK_FOLDED', 'BLOCK_IN_FLOW', 'BLOCK_LITERAL', 'DUPLICATE_KEY', 'IMPOSSIBLE',
  'MISSING_CHAR', 'MULTILINE_IMPLICIT_KEY', 'MULTIPLE_ANCHORS', 'MULTIPLE_DOCS',
  'MULTIPLE_TAGS', 'NON_STRING_KEY', 'PLAIN', 'QUOTE_DOUBLE', 'QUOTE_SINGLE',
  'RESOURCE_EXHAUSTION', 'TAB_AS_INDENT', 'TAG_RESOLVE_FAILED', 'UNEXPECTED_TOKEN',
];

const VOCABULARY: ReadonlySet<string> = new Set([
  ...[
    ...[
      readFileSync(join(ROOT, 'scripts/load-config.ts'), 'utf8'),
      readFileSync(join(ROOT, 'scripts/config-validators.ts'), 'utf8'),
    ]
      .join('\n')
      .toLowerCase()
      .matchAll(/[a-z][a-z0-9_]*/g),
  ].map(([word]) => word),
  ...YAML_CODES.map((code) => code.toLowerCase()),
  ...THEME_PRESETS,
]);

function refusalOf(body: () => unknown): string {
  try {
    body();
  } catch (error) {
    assert.ok(error instanceof Error, 'threw a non-Error');
    assert.equal(error.name, 'BuildFailure', 'the refusal would not be printed by the CLI boundary');
    return error.message;
  }
  return assert.fail('was accepted');
}

function assertVocabularyOnly(message: string, context: string): void {
  for (const line of message.split('\n').slice(1)) {
    const stripped = line.replaceAll(/\bline \d+\b/g, ' ').replaceAll(/\bexclude\[\d+\]\b/g, ' ');
    for (const [token] of stripped.matchAll(/[A-Za-z][A-Za-z0-9_]*/g)) {
      assert.ok(VOCABULARY.has(token.toLowerCase()), `${context}: leaked ${JSON.stringify(token)}:\n${line}`);
    }
  }
}

// --- Defaults & file discovery ------------------------------------------------

test('a repository with no configuration file loads the documented defaults', async () => {
  await withScratch('tk30-absent-', async (directory) => {
    const config = loadConfig(directory);
    assert.deepEqual(config, DEFAULTS);
    assert.equal(config.title, DEFAULT_TITLE);
    assert.deepEqual([...config.exclude], []);
    assert.equal(config.origin, undefined);
  });
});

test('the default title belongs to nobody, and the two modules holding one agree', async () => {
  const site = await readFile(join(ROOT, 'src/lib/site.ts'), 'utf8');
  const fallback = /export const DEFAULT_SITE_TITLE = '([^']*)'/.exec(site)?.[1];
  assert.ok(fallback, 'src/lib/site.ts declares no DEFAULT_SITE_TITLE');
  assert.equal(fallback, DEFAULT_TITLE, 'site.ts and load-config disagree on default title');

  const own = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string })
    .name.replace(/^@[^/]+\//, '');
  assert.ok(own.length > 2, 'package.json declares no name');
  for (const [what, value] of [['the loader', DEFAULT_TITLE], ['src/lib/site.ts', fallback]] as const) {
    assert.doesNotMatch(value, new RegExp(own, 'i'), `${what}'s default title carries project name`);
  }
});

test('an empty or comment-only configuration file is the defaults, not a failure', () => {
  for (const text of ['', '\n\n', '# nothing configured yet\n']) {
    assert.deepEqual(parseConfig(text), DEFAULTS, `${JSON.stringify(text)} did not default`);
  }
});

test('a configuration file under a near-miss name is refused, naming both spellings', async () => {
  for (const name of ['publish.config.yml', 'publish.config.ts', 'publish.yaml', 'publish.config.json']) {
    await withScratch('tk30-nearmiss-', async (directory) => {
      writeText(directory, name, 'title: Notes\n');
      const message = refusalOf(() => loadConfig(directory));
      assert.ok(message.includes(name) && message.includes(CONFIG_FILENAME), `${name}: ${message}`);
    });
  }
});

test('an unrelated config.yaml does not stop the build', async () => {
  await withScratch('tk30-unrelated-', async (directory) => {
    for (const name of ['config.yaml', 'config.yml', 'settings.yaml', 'app.config.yaml']) {
      writeText(directory, name, 'theme: mytheme\n');
    }
    assert.deepEqual(loadConfig(directory), DEFAULTS);
  });
});

test('a returned configuration cannot poison the defaults', () => {
  const first = parseConfig('');
  (first.exclude as string[]).push('POISON');
  assert.deepEqual([...parseConfig('').exclude], []);
  assert.deepEqual([...DEFAULTS.exclude], []);
});

test('the configuration loader declares no origin of its own', async () => {
  assert.equal(DEFAULTS.origin, undefined);
  assert.equal(parseConfig('').origin, undefined);
  assert.equal(parseConfig('title: Notes\n').origin, undefined);
  await withScratch('tk30-noorigin-', async (directory) => {
    assert.equal(loadConfig(directory).origin, undefined);
  });
});

// --- Unknown keys, types, YAML syntax, & corruption guards --------------------

test('an unknown key fails, naming the file, the line, and the key it resembles', () => {
  const message = refusalOf(() => parseConfig('title: Notes\nsiteTitle: Notes\n'));
  for (const needle of [CONFIG_FILENAME, 'line 2', 'unknown key', '"title"']) {
    assert.ok(message.includes(needle), `missing ${needle}: ${message}`);
  }
});

test('each near-miss key suggests the key it was a near miss for', () => {
  for (const [written, meant] of [
    ['siteTitle', 'title'], ['excludes', 'exclude'], ['exclud', 'exclude'],
    ['orgin', 'origin'], ['Origin', 'origin'], ['titel', 'title'],
  ]) {
    const message = refusalOf(() => parseConfig(`${written}: x\n`));
    assert.ok(message.includes(`"${meant}"`), `${written}: ${message}`);
  }
});

test('a key resembling nothing is told what the keys are, not given a wrong guess', () => {
  const message = refusalOf(() => parseConfig('bananas: 3\n'));
  assert.ok(message.includes('title, origin, exclude, language, theme, media'));
  assert.ok(!message.includes('Did you mean'));
});

test('a very short unknown key is told what the keys are, not given a guess', () => {
  for (const key of ['e', 'x', 'o', 't', 'lu', 'gi']) {
    const message = refusalOf(() => parseConfig(`${key}: 1\n`));
    assert.ok(message.includes('title, origin, exclude, language, theme, media'), `${key}: ${message}`);
  }
});

test('a wrong-typed value names the key, the expected type, and what was found', () => {
  const cases: readonly (readonly [string, string, string, string, number])[] = [
    ['exclude: drafts/**\n', 'exclude', 'list of strings', 'a string', 1],
    ['exclude: 3\n', 'exclude', 'list of strings', 'a number', 1],
    ['exclude:\n  - 3\n', 'exclude[0]', 'string', 'a number', 2],
    ['exclude:\n  - "a/**"\n  - true\n', 'exclude[1]', 'string', 'a boolean', 3],
    ['title: 3\n', 'title', 'string', 'a number', 1],
    ['title:\n  - a\n', 'title', 'string', 'a list', 1],
    ['origin: 3\n', 'origin', 'absolute URL', 'a number', 1],
    ['origin:\n  a: b\n', 'origin', 'absolute URL', 'a table', 1],
  ];
  for (const [text, key, expected, found, line] of cases) {
    const message = refusalOf(() => parseConfig(text));
    for (const needle of [CONFIG_FILENAME, key, expected, found, `line ${line}`]) {
      assert.ok(message.includes(needle), `${text}: missing ${needle}: ${message}`);
    }
  }
});

test('a malformed configuration file fails rather than defaulting', () => {
  for (const text of [
    'exclude:\n\t- drafts/**\n',
    'title: a\ntitle: b\n',
    'title: My Notes: a garden\n',
    'exclude:\n  - {a,b}/**\n',
  ]) {
    assert.ok(refusalOf(() => parseConfig(text)).includes(CONFIG_FILENAME), text);
  }
});

test('a construct YAML accepts while discarding part of it is refused', () => {
  for (const text of [
    'title: !custom My Notes\n',
    'origin: !url https://example.com/\n',
    'exclude: !weird\n  - "a/**"\n',
    '%FOO bar\n---\ntitle: a\n',
  ]) {
    const message = refusalOf(() => parseConfig(text));
    assert.ok(message.includes(CONFIG_FILENAME) && /line \d+/.test(message), `${text}: ${message}`);
  }
});

test('a pattern YAML would rewrite is refused, never silently rewritten', () => {
  for (const pattern of CORRUPTION_GATE) {
    let loaded: string | undefined;
    try {
      loaded = parseConfig(`exclude:\n  - ${pattern}\n`).exclude[0];
    } catch (error) {
      assert.ok(error instanceof Error && error.name === 'BuildFailure', `${pattern}: threw unprintable error`);
      continue;
    }
    assert.equal(loaded, pattern, `${JSON.stringify(pattern)} silently rewritten to ${JSON.stringify(loaded)}`);
  }
});

test('a negation whose "!" YAML would eat is refused, because it reverses the rule', () => {
  const verdict = (pattern: string): string => {
    const negated = pattern.startsWith('!');
    if (!matchesGlob('README.md', negated ? pattern.slice(1) : pattern)) return 'no opinion';
    return negated ? 're-include' : 'exclude';
  };
  assert.equal(verdict('!README.md'), 're-include');
  assert.equal(verdict('README.md'), 'exclude');

  for (const written of ['! README.md', '!  README.md', '! drafts/**']) {
    const message = refusalOf(() => parseConfig(`exclude:\n  - ${written}\n`));
    assert.ok(message.includes('exclude[0]') && message.includes('"!pattern"'), `${written}: ${message}`);
  }
  assert.deepEqual([...parseConfig('exclude:\n  - "!README.md"\n').exclude], ['!README.md']);
});

test('an eaten "!" is caught in flow style, when indented, and under CRLF', () => {
  for (const [name, text] of [
    ['plain', 'exclude:\n  - ! README.md\n'],
    ['flow', 'exclude: [! README.md]\n'],
    ['indented', 'exclude:\n  -\n    ! README.md\n'],
    ['CRLF', 'exclude:\r\n  - ! README.md\r\n'],
  ] as const) {
    const message = refusalOf(() => parseConfig(text));
    assert.ok(message.includes('exclude[0]') && message.includes('"!pattern"'), `${name}: ${message}`);
  }
  for (const [name, text, expected] of [
    ['quoted negation', 'exclude:\n  - "!README.md"\n', '!README.md'],
    ['quoted CRLF', 'exclude:\r\n  - "!README.md"\r\n', '!README.md'],
    ['explicit !!str', 'exclude:\n  - !!str "a/**"\n', 'a/**'],
    ['flow quoted', 'exclude: ["!README.md"]\n', '!README.md'],
  ] as const) {
    assert.equal(parseConfig(text).exclude[0], expected, name);
  }
});

test('an eaten "!" is caught through an alias and on every key', () => {
  for (const [name, text] of [
    ['alias, block', 'title: &r ! README.md\nexclude:\n  - *r\n'],
    ['alias, flow', 'title: &r ! README.md\nexclude: [*r]\n'],
    ['on title', 'title: ! My Notes\n'],
    ['on origin', 'origin: ! https://example.com/\n'],
  ] as const) {
    assert.match(refusalOf(() => parseConfig(text)), /line \d+/, name);
  }
  assert.ok(refusalOf(() => parseConfig('title: !custom My Notes\n')).includes('TAG_RESOLVE_FAILED'));
});

test('a quoted pattern reaches the loader byte for byte', () => {
  const patterns = [
    ...CORRUPTION_GATE, 'drafts/**', '*.md', '**/*.tmp.md', 'clients/acme/2026-renewal.md',
    'notes/[draft]/**', '日记/**', '{a,b}/**', '@work/**', '%archive/**',
  ];
  const document = ['exclude:', ...patterns.map((p) => `  - ${JSON.stringify(p)}`), ''].join('\n');
  assert.deepEqual([...parseConfig(document).exclude], patterns);
});

test('a document that is a set or an ordered map is refused, not silently defaulted', () => {
  for (const text of ['!!set\n? title\n? origin\n', '!!omap\n- title: Mine\n']) {
    assert.ok(refusalOf(() => parseConfig(text)).includes('table of keys'), text);
  }
});

test('a file holding a second document is refused, naming where it begins', () => {
  assert.ok(refusalOf(() => parseConfig('title: One\n---\nexclude:\n  - "drafts/**"\n')).includes('line 2'));
  assert.equal(parseConfig('---\ntitle: One\n').title, 'One');
});

test('a refusal with very many issues is capped, and says how many it withheld', () => {
  const document = ['exclude:', ...Array.from({ length: 200 }, () => '  - 3'), ''].join('\n');
  const message = refusalOf(() => parseConfig(document));
  assert.ok(message.includes('200 configuration violations') && message.includes('and 150 more'));
  assert.ok(message.length < 10_000, `message length ${message.length}`);
});

test('a duplicate exclusion pattern is refused, naming both positions', () => {
  const message = refusalOf(() => parseConfig('exclude:\n  - "a/**"\n  - "b/**"\n  - "a/**"\n'));
  assert.ok(message.includes('exclude[2]') && message.includes('exclude[0]'));
  assert.deepEqual([...parseConfig('exclude:\n  - "a/**"\n  - "b/**"\n').exclude], ['a/**', 'b/**']);
});

// --- Field validation & disclosure --------------------------------------------

test('an origin with a path, query, or fragment is refused', () => {
  assert.equal(new URL('/notes/a/', new URL('https://example.com/prefix/')).href, 'https://example.com/notes/a/');
  for (const origin of [
    'https://example.com/prefix/', 'https://example.com/prefix',
    'https://example.com/?a=b', 'https://example.com/#x',
  ]) {
    assert.ok(refusalOf(() => parseConfig(`origin: ${JSON.stringify(origin)}\n`)).includes('origin'), origin);
  }
  const configured = /DEFAULT_ORIGIN = '([^']+)'/.exec(readFileSync(join(ROOT, 'astro.config.mjs'), 'utf8'))?.[1];
  assert.ok(configured, 'astro.config.mjs declares no default origin');
  for (const origin of ['https://example.com', 'https://example.com/', configured]) {
    assert.equal(parseConfig(`origin: ${JSON.stringify(origin)}\n`).origin, origin, origin);
  }
});

test('release origin classification rejects loopback and unspecified hosts', () => {
  for (const origin of [
    'http://localhost/', 'https://preview.localhost/', 'http://127.3.2.1/',
    'http://0.0.0.0/', 'http://[::]/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
  ]) {
    assert.equal(isLoopbackOrigin(origin), true, origin);
  }
  for (const origin of ['https://notes.example.org/', 'http://10.0.0.1/', 'https://[2001:db8::1]/']) {
    assert.equal(isLoopbackOrigin(origin), false, origin);
  }
});

test('an origin that is not an absolute http URL is refused', () => {
  for (const origin of ['notes.example.com', '/notes/', 'ftp://example.com/', 'javascript:alert(1)']) {
    assert.ok(refusalOf(() => parseConfig(`origin: ${JSON.stringify(origin)}\n`)).includes('origin'), origin);
  }
});

test('an origin carrying credentials or whitespace is refused', () => {
  assert.equal(
    new URL('/notes/a/', new URL('https://alice:s3cret@example.com/')).href,
    'https://alice:s3cret@example.com/notes/a/',
  );
  for (const origin of [
    'https://alice:s3cret@example.com/', 'https://alice@example.com/',
    '  https://example.com/  ', 'https://exa mple.com/',
  ]) {
    assert.ok(refusalOf(() => parseConfig(`origin: ${JSON.stringify(origin)}\n`)).includes('origin'), origin);
  }
});

test('a backslash-separated pattern is refused with the separator as the reason', () => {
  const message = refusalOf(() => parseConfig('exclude:\n  - "drafts\\\\**"\n'));
  assert.ok(message.includes('exclude[0]') && message.includes('/'));
});

test('a title carrying a character XML cannot represent is refused', () => {
  assert.ok(refusalOf(() => parseConfig('title: "a\\u0001b"\n')).includes('title'));
  for (const text of ['', '   ', '\n']) {
    refusalOf(() => parseConfig(`title: ${JSON.stringify(text)}\n`));
  }
});

test('no configuration refusal puts a user’s own string on the stream', () => {
  const secrets = [
    'zzqclients/acme/zzq2026-layoffs.md',
    'zzqprivate/zzqq3-layoff-list.md',
    'zzqsecret-vendor-globex',
  ];
  const backslashed = 'zzqclients\\acme\\zzq2026-layoffs.md';
  const needles = [...secrets, backslashed, ...secrets.map((s) => s.replace(/\.md$/, '')), 'zzqp4ssw0rd', 'zzquser'];

  const documents = [
    `${JSON.stringify(secrets[0])}: true\n`,
    `exclude:\n  - ${JSON.stringify(secrets[0])}\n  - ${JSON.stringify(secrets[1])}\n  - 3\n`,
    `exclude:\n  - ${JSON.stringify(backslashed)}\n`,
    `exclude:\n  - ${JSON.stringify(secrets[0])}\n  - ${JSON.stringify(secrets[0])}\n`,
    `exclude:\n  - ${JSON.stringify(` ${secrets[1]} `)}\n`,
    `exclude:\n  - ! ${secrets[0]}\n`,
    `exclude:\n  - ${JSON.stringify(secrets[0])}\n\t- ${JSON.stringify(secrets[1])}\n`,
    `title:\n  - ${JSON.stringify(secrets[2])}\n`,
    `title: ${JSON.stringify(` ${secrets[2]} `)}\n`,
    'origin: "https://zzquser:zzqp4ssw0rd@example.com/"\n',
    `theme: ${JSON.stringify(secrets[2])}\n`,
    `theme: ! ${secrets[2]}\n`,
  ];

  for (const text of documents) {
    const message = refusalOf(() => parseConfig(text));
    for (const needle of needles) {
      assert.ok(!message.includes(needle), `refusal carried ${JSON.stringify(needle)}:\n${message}`);
    }
    assertVocabularyOnly(message, JSON.stringify(text));
  }
});

test('the refusal’s private half carries the text the public half withholds', () => {
  try {
    parseConfig('zzqclients/acme/zzq2026-layoffs.md: true\n');
    assert.fail('was accepted');
  } catch (error) {
    assert.ok(error instanceof Error && 'detail' in error, 'refusal carries no private half');
    assert.ok(String((error as { detail: unknown }).detail).includes('zzqclients/acme/zzq2026-layoffs.md'));
  }
});

test('language is a known key, validated as a BCP 47 tag', () => {
  assert.equal(parseConfig('language: zh-CN\n').language, 'zh-CN');
  assert.equal(parseConfig('').language, undefined);
  for (const [text, fragment] of [
    ['language: [zh-CN]\n', 'must be a string'],
    ['language: 3\n', 'must be a string'],
    ['language: not_a_locale\n', 'BCP 47'],
    ['language: " zh-CN"\n', 'BCP 47'],
    [`language: en-${Array.from({ length: 6 }, () => 'abcdef').join('-')}\n`, 'BCP 47'],
  ] as const) {
    const message = refusalOf(() => parseConfig(text));
    assert.ok(message.includes(fragment) && message.includes('language (line 1)'), `${text}: ${message}`);
  }
  assert.ok(refusalOf(() => parseConfig('languages: zh-CN\n')).includes('"language"'));
  assert.ok(refusalOf(() => parseConfig('locale: zh-CN\n')).includes('unknown key'));
});

test('theme is a known key validated against the closed 7-preset roster', () => {
  assert.equal(parseConfig('').theme, DEFAULT_THEME_PRESET);
  assert.equal(DEFAULTS.theme, 'garden');
  for (const preset of THEME_PRESETS) {
    assert.equal(parseConfig(`theme: ${preset}\n`).theme, preset);
  }
  const roster = THEME_PRESETS.join(', ');
  for (const [text, secret] of [
    ['theme: secret-client-theme\n', 'secret-client-theme'],
    ['theme: " garden "\n', ' garden '],
    ['theme: Songban\n', 'Songban'],
    ['theme: 42\n', '42'],
    ['theme: [garden]\n', 'garden]'],
    ['theme: ! songban\n', ''],
  ] as const) {
    const message = refusalOf(() => parseConfig(text));
    if (text === 'theme: ! songban\n') {
      assert.ok(message.includes('"!" tag'), message);
    } else {
      assert.ok(message.includes('theme (line 1)') && message.includes(roster), `${text}: ${message}`);
    }
    if (secret !== '') assert.ok(!message.includes(secret), `${text}: echoed ${secret}`);
    for (const [word] of message.toLowerCase().matchAll(/[a-z][a-z0-9_]*/g)) {
      assert.ok(VOCABULARY.has(word), `${text}: leaked "${word}": ${message}`);
    }
  }
  assert.ok(refusalOf(() => parseConfig('themes: songban\n')).includes('"theme"'));
});
