/**
 * The published configuration schema: byte-identical to the generator, and
 * accepting exactly the configurations `scripts/load-config.ts` accepts.
 *
 * The evaluator below is a deliberate subset of JSON Schema implementing only
 * the keywords the schema emits. It is a comparison harness, not a validator
 * product, so a keyword the schema grows without a case here is a red test.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  CONFIG_SCHEMA_PATH,
  configSchema,
  configSchemaDrift,
  renderConfigSchema,
} from '../scripts/config-schema.ts';
import {
  BUCKET_NAME,
  ENVIRONMENT_NAME,
  ENVIRONMENT_NAME_MAX,
  KNOWN_KEYS,
  MAP_KEYS,
  MEDIA_ADDRESSING,
  MEDIA_KEYS,
  MEDIA_PROVIDERS,
  MEDIA_REQUIRED_KEYS,
  REGION_NAME,
} from '../scripts/config-validators.ts';
import { DEFAULTS, parseConfig } from '../scripts/load-config.ts';
import { MAX_ATTRIBUTION_LENGTH, MAX_TEMPLATE_LENGTH } from '../src/lib/map-tiles.ts';
import { FIELD_LIMITS, LANGUAGE_PATTERN } from '../src/lib/schema.ts';
import { DEFAULT_THEME_PRESET, THEME_PRESETS } from '../src/lib/themes.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCHEMA_FILE = join(ROOT, ...CONFIG_SCHEMA_PATH.split('/'));

type SchemaObject = Record<string, unknown>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasType(type: string, value: unknown): boolean {
  if (type === 'object') return isObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'number') return typeof value === 'number';
  return false;
}

/** Whether `value` satisfies the subset of JSON Schema this project's schema emits. */
function accepts(schema: SchemaObject, value: unknown): boolean {
  if (schema['const'] !== undefined && value !== schema['const']) return false;
  if (Array.isArray(schema['enum']) && !schema['enum'].some((item) => item === value)) return false;
  if (typeof schema['type'] === 'string' && !hasType(schema['type'], value)) return false;

  if (typeof value === 'string') {
    if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern']).test(value)) return false;
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) return false;
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength']) return false;
  }

  if (Array.isArray(value)) {
    const items = schema['items'];
    if (isObject(items) && !value.every((item) => accepts(items, item))) return false;
    if (schema['uniqueItems'] === true) {
      const forms = new Set(value.map((item) => JSON.stringify(item)));
      if (forms.size !== value.length) return false;
    }
  }

  if (isObject(value)) {
    const properties = isObject(schema['properties']) ? schema['properties'] : {};
    for (const key of Array.isArray(schema['required']) ? schema['required'] : []) {
      if (!Object.hasOwn(value, String(key))) return false;
    }
    for (const [key, member] of Object.entries(value)) {
      const property = properties[key];
      if (property === undefined) {
        if (schema['additionalProperties'] === false) return false;
        continue;
      }
      if (!isObject(property) || !accepts(property, member)) return false;
    }
  }

  if (isObject(schema['if']) && accepts(schema['if'], value)) {
    if (isObject(schema['then']) && !accepts(schema['then'], value)) return false;
  }
  return true;
}

/** Whether the loader accepts one configuration document. */
function loaderAccepts(text: string): boolean {
  try {
    parseConfig(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether the published schema accepts the document's parsed value. */
function schemaAccepts(text: string): boolean {
  return accepts(configSchema(), parseYaml(text) ?? {});
}

const MEDIA_REQUIRED = [
  'media:',
  '  provider: r2',
  '  bucket: field-notes',
  '  endpoint: https://r2.example.org',
  '  public_base_url: https://media.example.org',
  '  access_key_id_env: MEDIA_ACCESS_KEY_ID',
  '  secret_access_key_env: MEDIA_SECRET_ACCESS_KEY',
];

/** Configurations both validators accept. */
const VALID: Readonly<Record<string, string>> = {
  'a title': 'title: Notes\n',
  'a site origin': 'origin: https://notes.example.org/\n',
  'an uppercase scheme in the origin': 'origin: HTTPS://notes.example.org/\n',
  'an origin with an empty fragment tail': 'origin: https://notes.example.org/#\n',
  'a port-bearing loopback origin': 'origin: http://localhost:4321/\n',
  'quoted exclusion globs': 'exclude:\n  - "drafts/**"\n  - "!drafts/keep.md"\n',
  'a language tag': 'language: zh-CN\n',
  'a theme preset': 'theme: interchange\n',
  'a minimal r2 media table': `${MEDIA_REQUIRED.join('\n')}\n`,
  'a media endpoint with an uppercase scheme': `${MEDIA_REQUIRED.join('\n').replace('endpoint: https://', 'endpoint: HTTPS://')}\n`,
  'an s3 media table with a region': [
    ...MEDIA_REQUIRED.slice(0, 1),
    '  provider: s3',
    '  region: us-east-1',
    ...MEDIA_REQUIRED.slice(2),
  ].join('\n') + '\n',
  'a map table': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
  'an uppercase scheme in the tile template': 'map:\n  tiles: "HTTPS://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
  'a multi-line attribution': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "Line 1\\nLine 2"\n',
  'the agent output switched on': 'llms: true\n',
  'the agent output switched off': 'llms: false\n',
  'every key at once': [
    'title: Field Notes',
    'origin: https://notes.example.org/',
    'exclude:',
    '  - "drafts/**"',
    'language: zh-CN',
    'theme: zettel',
    'media:',
    '  provider: s3',
    '  region: us-east-1',
    '  addressing: virtual',
    '  bucket: field-notes',
    '  endpoint: https://s3.example.org',
    '  public_base_url: https://media.example.org',
    '  access_key_id_env: MEDIA_ACCESS_KEY_ID',
    '  secret_access_key_env: MEDIA_SECRET_ACCESS_KEY',
    'map:',
    '  tiles: "https://tile.example.org/{z}/{x}/{y}.png"',
    '  attribution: "© Example"',
    'llms: true',
    '',
  ].join('\n'),
};

/** Configurations both validators refuse. */
const INVALID: Readonly<Record<string, string>> = {
  'an unknown key': 'siteTitle: Notes\n',
  'a numeric title': 'title: 3\n',
  'an empty title': 'title: ""\n',
  'a padded title': 'title: " Notes"\n',
  'a control character in the title': 'title: "a\\u0001b"\n',
  'an oversized title': `title: ${'a'.repeat(FIELD_LIMITS.strings.title + 1)}\n`,
  'a schemeless origin': 'origin: notes.example.org\n',
  'an origin carrying a path': 'origin: https://notes.example.org/path/\n',
  'an origin carrying credentials': 'origin: https://user:secret@notes.example.org/\n',
  'an origin whose fragment carries text': 'origin: https://notes.example.org/#frag\n',
  'an origin whose query carries text': 'origin: https://notes.example.org/?q=1\n',
  'a scalar exclusion': 'exclude: drafts/**\n',
  'an empty exclusion': 'exclude:\n  - ""\n',
  'a padded exclusion': 'exclude:\n  - " drafts/**"\n',
  'a backslash exclusion': "exclude:\n  - 'drafts\\**'\n",
  'a duplicated exclusion': 'exclude:\n  - "a"\n  - "a"\n',
  'a language with spaces': 'language: not a tag\n',
  'a too-short language': 'language: x\n',
  'an unknown theme': 'theme: nope\n',
  'a scalar media table': 'media: r2\n',
  'a media table missing a required key': `${MEDIA_REQUIRED.filter((line) => !line.includes('bucket')).join('\n')}\n`,
  'an unknown media provider': `${MEDIA_REQUIRED.slice(0, 1).join('\n')}\n  provider: gcs\n${MEDIA_REQUIRED.slice(2).join('\n')}\n`,
  'an unknown addressing mode': `${MEDIA_REQUIRED.slice(0, 2).join('\n')}\n  addressing: host\n${MEDIA_REQUIRED.slice(2).join('\n')}\n`,
  'an uppercase bucket': `${MEDIA_REQUIRED.join('\n').replace('field-notes', 'Field-Notes')}\n`,
  'an uppercase region': `${MEDIA_REQUIRED.slice(0, 1).join('\n')}\n  provider: s3\n  region: US-East\n${MEDIA_REQUIRED.slice(2).join('\n')}\n`,
  'an s3 table without a region': `${MEDIA_REQUIRED.join('\n').replace('provider: r2', 'provider: s3')}\n`,
  'an http media endpoint': `${MEDIA_REQUIRED.join('\n').replace('endpoint: https://', 'endpoint: http://')}\n`,
  'a credential name starting with a digit': `${MEDIA_REQUIRED.join('\n').replace('MEDIA_ACCESS_KEY_ID', '1BAD')}\n`,
  'an unknown media key': `${MEDIA_REQUIRED.join('\n')}\n  extra: value\n`,
  'an empty map table': 'map: {}\n',
  'a map table missing attribution': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n',
  'an http tile template': 'map:\n  tiles: "http://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
  'a tile template carrying a query': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png?key=1"\n  attribution: "© Example"\n',
  'a tile template missing a placeholder': 'map:\n  tiles: "https://tile.example.org/{x}/{y}.png"\n  attribution: "© Example"\n',
  'a padded attribution': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n  attribution: " Example"\n',
  'a control character in the attribution': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "a\\u0001b"\n',
  'a C0 control character in the tile template': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png\\u0001"\n  attribution: "© Example"\n',
  'a DEL character in the tile template': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png\\u007f"\n  attribution: "© Example"\n',
  'a tile placeholder in the host': 'map:\n  tiles: "https://{z}.tile.example.org/{x}/{y}.png"\n  attribution: "© Example"\n',
  'an empty tile authority': 'map:\n  tiles: "https:///{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
  'an unknown map key': 'map:\n  tiles: "https://tile.example.org/{z}/{x}/{y}.png"\n  attribution: "© Example"\n  extra: value\n',
  'a string agent-output switch': 'llms: "true"\n',
  'a numeric agent-output switch': 'llms: 1\n',
  'a table agent-output switch': 'llms: {}\n',
};

test('the committed schema is byte-identical to the generator', () => {
  const rendered = renderConfigSchema();
  const onDisk = readFileSync(SCHEMA_FILE, 'utf8');
  assert.equal(onDisk, rendered, `${CONFIG_SCHEMA_PATH} has drifted; run \`pnpm run generate:schema\``);
  assert.ok(onDisk.endsWith('\n'), 'the schema does not end with a newline');
  assert.ok(!onDisk.includes('\r'), 'the schema carries a CR, so it is not LF');
  assert.equal(configSchemaDrift(SCHEMA_FILE), undefined, 'the drift check disagrees with a byte comparison');
  // Compared as text rather than deep-equal: the media table carries the JSON
  // Schema keyword `then`, which makes a parsed copy a thenable and confuses
  // value comparison. The formatted round-trip is the stronger check anyway.
  assert.equal(
    `${JSON.stringify(JSON.parse(onDisk), null, 2)}\n`,
    onDisk,
    'the schema does not round-trip through its own formatting',
  );
});

test('the drift check and its CLI fail on a one-byte mutation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'config-schema-'));
  try {
    const mutated = join(directory, 'publish-config.schema.json');
    writeFileSync(mutated, renderConfigSchema().replace('"default": false', '"default": true'), 'utf8');
    const drift = configSchemaDrift(mutated);
    assert.ok(drift, 'a mutated schema was reported as up to date');
    assert.match(drift, /out of date/, 'the drift message does not say what is wrong');
    assert.match(drift, /generate:schema/, 'the drift message does not name the fix');

    const check = spawnSync(process.execPath, ['scripts/config-schema.ts', '--check', mutated], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(check.status, 1, `--check accepted a mutated schema:\n${check.stdout}\n${check.stderr}`);
    assert.match(check.stderr, /out of date/, '--check failed without a drift message');

    const current = spawnSync(process.execPath, ['scripts/config-schema.ts', '--check'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(current.status, 0, `--check refused the committed schema:\n${current.stderr}`);
    assert.match(current.stdout, /schema ok/, '--check passed without saying so');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('every key, enum, pattern, and bound comes from the source constant', () => {
  const schema = configSchema();
  const properties = schema['properties'] as Record<string, SchemaObject>;
  assert.deepEqual(Object.keys(properties), [...KNOWN_KEYS], 'the schema lists different keys than the loader');
  assert.equal(schema['additionalProperties'], false, 'the root admits unknown keys');

  assert.equal(properties['title']?.['maxLength'], FIELD_LIMITS.strings.title);
  assert.equal(properties['title']?.['default'], DEFAULTS.title);
  assert.equal(properties['language']?.['pattern'], LANGUAGE_PATTERN.source);
  assert.equal(properties['language']?.['maxLength'], FIELD_LIMITS.strings.language);
  assert.deepEqual(properties['theme']?.['enum'], [...THEME_PRESETS]);
  assert.equal(properties['theme']?.['default'], DEFAULT_THEME_PRESET);
  assert.equal(properties['llms']?.['type'], 'boolean');
  assert.equal(properties['llms']?.['default'], false);
  assert.equal(DEFAULTS.llms, false, 'the loader default is not the schema default');
  assert.equal(properties['origin']?.['type'], 'string');

  const media = properties['media'] as SchemaObject;
  const mediaProperties = media['properties'] as Record<string, SchemaObject>;
  assert.deepEqual(Object.keys(mediaProperties), [...MEDIA_KEYS], 'the media table lists different keys');
  assert.deepEqual(media['required'], [...MEDIA_REQUIRED_KEYS]);
  assert.equal(media['additionalProperties'], false);
  assert.deepEqual(mediaProperties['provider']?.['enum'], [...MEDIA_PROVIDERS]);
  assert.deepEqual(mediaProperties['addressing']?.['enum'], [...MEDIA_ADDRESSING]);
  assert.equal(mediaProperties['bucket']?.['pattern'], BUCKET_NAME.source);
  assert.equal(mediaProperties['region']?.['pattern'], REGION_NAME.source);
  assert.equal(mediaProperties['access_key_id_env']?.['pattern'], ENVIRONMENT_NAME.source);
  assert.equal(mediaProperties['access_key_id_env']?.['maxLength'], ENVIRONMENT_NAME_MAX);
  assert.equal(mediaProperties['secret_access_key_env']?.['maxLength'], ENVIRONMENT_NAME_MAX);
  const thenClause = media['then'];
  assert.ok(isObject(thenClause), 'the media schema has no conditional requirement');
  assert.deepEqual(thenClause['required'], ['region'], 's3 does not require a region');

  const map = properties['map'] as SchemaObject;
  const mapProperties = map['properties'] as Record<string, SchemaObject>;
  assert.deepEqual(Object.keys(mapProperties), [...MAP_KEYS]);
  assert.deepEqual(map['required'], [...MAP_KEYS], 'tiles and attribution are not required together');
  assert.equal(map['additionalProperties'], false);
  assert.equal(mapProperties['tiles']?.['maxLength'], MAX_TEMPLATE_LENGTH);
  assert.equal(mapProperties['attribution']?.['maxLength'], MAX_ATTRIBUTION_LENGTH);
});

test('valid configurations are accepted by the schema and the loader', () => {
  assert.ok(Object.keys(VALID).length >= 12, 'the valid matrix is too small to prove anything');
  for (const [what, text] of Object.entries(VALID)) {
    assert.ok(loaderAccepts(text), `${what}: the loader refused a configuration this matrix calls valid`);
    assert.ok(schemaAccepts(text), `${what}: the schema refused a configuration this matrix calls valid`);
  }
});

test('the loader returns the agent-output switch as a boolean, off by default', () => {
  assert.equal(parseConfig('').llms, false);
  assert.equal(parseConfig('llms: false\n').llms, false);
  assert.equal(parseConfig('llms: true\n').llms, true);
});

test('invalid configurations are refused by the schema and the loader', () => {
  assert.ok(Object.keys(INVALID).length >= 30, 'the invalid matrix is too small to prove anything');
  for (const [what, text] of Object.entries(INVALID)) {
    assert.equal(loaderAccepts(text), false, `${what}: the loader accepted an invalid configuration`);
    assert.equal(schemaAccepts(text), false, `${what}: the schema accepted an invalid configuration`);
  }
});

/**
 * The loader rules JSON Schema cannot express, kept as loader assertions so the
 * schema is not read as accepting everything its patterns admit.
 */
test('the loader refuses the rules the schema cannot express', () => {
  const loaderOnly: Readonly<Record<string, string>> = {
    'a port beyond the URL range': 'origin: https://notes.example.org:99999/\n',
    'the r2.dev development host': `${MEDIA_REQUIRED.join('\n').replace('https://r2.example.org', 'https://bucket.r2.dev')}\n`,
    'a virtual host on an IP endpoint': `${MEDIA_REQUIRED.slice(0, 1).join('\n')}\n  addressing: virtual\n${MEDIA_REQUIRED.slice(1).join('\n').replace('https://r2.example.org', 'https://192.0.2.10')}\n`,
    'one variable named as both credentials': `${MEDIA_REQUIRED.join('\n').replace('MEDIA_SECRET_ACCESS_KEY', 'MEDIA_ACCESS_KEY_ID')}\n`,
    'a duplicated tile placeholder': 'map:\n  tiles: "https://tile.example.org/{z}/{z}/{x}/{y}.png"\n  attribution: "© Example"\n',
    'an eaten YAML tag on the agent-output switch': 'llms: ! true\n',
  };
  for (const [what, text] of Object.entries(loaderOnly)) {
    assert.equal(loaderAccepts(text), false, `${what}: the loader accepted it`);
  }
});
