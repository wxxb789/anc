/**
 * `schema/publish-config.schema.json`, generated from the validator.
 *
 * **Derived, never hand-maintained.** Every key list, enum, pattern, bound, and
 * conditional below is read from the module that enforces it —
 * `scripts/config-validators.ts` for the file's own rules, `src/lib/themes.ts`
 * for the preset roster, `src/lib/schema.ts` for the field bounds a config value
 * shares with a note field, and `src/lib/map-tiles.ts` for the tile limits. A
 * key added to `KNOWN_KEYS` with no schema entry fails generation rather than
 * shipping a schema that silently accepts less than the loader.
 *
 * **What the schema cannot say, and who is still the authority.** JSON Schema
 * has no URL parser and no cross-field predicates, so a few loader rules stay
 * outside it: `origin` must be a bare http(s) origin, `media.endpoint` and
 * `media.public_base_url` must be bare HTTPS origins without `r2.dev` or
 * credentials, `addressing: virtual` needs a DNS-name endpoint, the two media
 * environment-variable names must differ, `exclude` patterns must not repeat,
 * and a tile template must carry each placeholder exactly once. The schema is an
 * editor aid over the same constants; `scripts/load-config.ts` refuses what the
 * schema cannot express, and `tests/config-schema.test.ts` drives both over a
 * matrix so a rule that drifts apart is a red gate rather than a quiet
 * difference between two validators.
 *
 * **Deterministic bytes.** Two-level JSON with an explicit property order taken
 * from the source constants, LF endings, one trailing newline, and no clock or
 * path in the output, so `--check` can compare bytes.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTRIBUTION_LENGTH, MAX_TEMPLATE_LENGTH } from '../src/lib/map-tiles.ts';
import { FIELD_LIMITS, LANGUAGE_PATTERN } from '../src/lib/schema.ts';
import { DEFAULT_THEME_PRESET, THEME_PRESETS } from '../src/lib/themes.ts';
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
} from './config-validators.ts';
import { CONFIG_FILENAME, DEFAULT_TITLE } from './load-config.ts';

/** Where the generated schema lives, relative to the repository root. */
export const CONFIG_SCHEMA_PATH = 'schema/publish-config.schema.json';

const SCHEMA_FILE = fileURLToPath(new URL(`../${CONFIG_SCHEMA_PATH}`, import.meta.url));

const DRAFT = 'https://json-schema.org/draft/2020-12/schema';

/** A bare http(s) origin: a scheme, a host, one optional trailing slash, nothing else. */
const ORIGIN_PATTERN = '^https?://[^\\s/?#@]+/?$';

/** A bare HTTPS origin, the shape `media.endpoint` and `media.public_base_url` are normalized to. */
const MEDIA_ORIGIN_PATTERN = '^https://[^\\s/?#@]+/?$';

/** A title: no surrounding whitespace, and no C0 control XML cannot carry. */
const TITLE_PATTERN = '^(?!\\s)(?![\\s\\S]*\\s$)[^\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F]+$';

/** An exclusion pattern: no surrounding whitespace, no backslash separator. */
const EXCLUDE_PATTERN = '^(?!\\s)(?![\\s\\S]*\\s$)[^\\\\]+$';

/** An attribution: no surrounding whitespace. */
const ATTRIBUTION_PATTERN = '^(?!\\s)(?![\\s\\S]*\\s$).+$';

/** A tile template: HTTPS, no query/fragment/credentials, and all three placeholders present. */
const TILES_PATTERN =
  '^https://(?=[^\\s?#]*\\{z\\})(?=[^\\s?#]*\\{x\\})(?=[^\\s?#]*\\{y\\})[^\\s?#@]+$';

type Properties = Record<string, Record<string, unknown>>;

/** The `media:` table, with its optional members and the one cross-key requirement. */
function mediaSchema(): Record<string, unknown> {
  const properties: Properties = {};
  for (const key of MEDIA_KEYS) {
    if (key === 'provider') {
      properties[key] = { type: 'string', enum: [...MEDIA_PROVIDERS], description: 'Storage provider; `r2` and `s3` share one S3-compatible pipeline.' };
    } else if (key === 'region') {
      properties[key] = {
        type: 'string',
        pattern: REGION_NAME.source,
        description: 'Lowercase region slug such as `auto`, `us-east-1`, or `ap-southeast-1`. Defaults to `auto`; required when `provider` is `s3`.',
      };
    } else if (key === 'addressing') {
      properties[key] = {
        type: 'string',
        enum: [...MEDIA_ADDRESSING],
        description: 'Object-URL layout. `path` (`endpoint/bucket/key`) or `virtual` (`bucket.endpoint/key`); defaults to `path`.',
      };
    } else if (key === 'bucket') {
      properties[key] = { type: 'string', pattern: BUCKET_NAME.source, description: 'Bucket name: 3–63 lowercase letters, digits, or hyphens.' };
    } else if (key === 'endpoint') {
      properties[key] = { type: 'string', format: 'uri', pattern: MEDIA_ORIGIN_PATTERN, description: 'Bare HTTPS origin of the S3-compatible API, with no path, query, or credentials.' };
    } else if (key === 'public_base_url') {
      properties[key] = { type: 'string', format: 'uri', pattern: MEDIA_ORIGIN_PATTERN, description: 'Bare HTTPS origin readers fetch objects from; `r2.dev` is refused.' };
    } else {
      properties[key] = {
        type: 'string',
        pattern: ENVIRONMENT_NAME.source,
        maxLength: ENVIRONMENT_NAME_MAX,
        description: 'Name of the environment variable holding this credential. Never the value itself.',
      };
    }
  }
  return {
    type: 'object',
    description: 'Opt-in S3-compatible image hosting, read only by a release build and the media commands.',
    additionalProperties: false,
    required: [...MEDIA_REQUIRED_KEYS],
    properties,
    if: { properties: { provider: { const: 's3' } }, required: ['provider'] },
    // oxlint-disable-next-line unicorn/no-thenable -- "then" is the JSON Schema keyword, not a promise
    then: { required: ['region'] },
  };
}

/** The `map:` table; both members are required together because tiles without attribution request nothing. */
function mapSchema(): Record<string, unknown> {
  const properties: Properties = {};
  for (const key of MAP_KEYS) {
    properties[key] =
      key === 'tiles'
        ? {
            type: 'string',
            pattern: TILES_PATTERN,
            maxLength: MAX_TEMPLATE_LENGTH,
            description: 'HTTPS tile template carrying each of `{z}`, `{x}`, and `{y}` once. A `map` block opts in separately.',
          }
        : {
            type: 'string',
            pattern: ATTRIBUTION_PATTERN,
            maxLength: MAX_ATTRIBUTION_LENGTH,
            description: 'The tile provider’s required attribution, shown beside every map that requests tiles.',
          };
  }
  return {
    type: 'object',
    description: 'Opt-in slippy-map tile background; without it maps build as offline vector SVG.',
    additionalProperties: false,
    required: [...MAP_KEYS],
    properties,
  };
}

/** Every top-level key, in `KNOWN_KEYS` order. */
function rootProperties(): Properties {
  const properties: Properties = {
    title: {
      type: 'string',
      minLength: 1,
      maxLength: FIELD_LIMITS.strings.title,
      pattern: TITLE_PATTERN,
      default: DEFAULT_TITLE,
      description: 'The site’s name, used in the browser tab, page metadata, the feed, and the agent index.',
    },
    origin: {
      type: 'string',
      format: 'uri',
      pattern: ORIGIN_PATTERN,
      description: 'The public address the site is served from: a bare http(s) origin with no path. Without it every canonical URL points at a loopback preview origin.',
    },
    exclude: {
      type: 'array',
      description: 'Gitignore-style paths not to publish; `!` re-includes. Quote every pattern in YAML, and note that one matching no files fails the build.',
      uniqueItems: true,
      items: { type: 'string', minLength: 1, pattern: EXCLUDE_PATTERN },
    },
    language: {
      type: 'string',
      pattern: LANGUAGE_PATTERN.source,
      maxLength: FIELD_LIMITS.strings.language,
      description: 'BCP 47 site language, applied to every note that declares none and to the site navigation.',
    },
    theme: {
      type: 'string',
      enum: [...THEME_PRESETS],
      default: DEFAULT_THEME_PRESET,
      description: 'Built-in visual theme preset. Readers can still switch presets and light/dark independently.',
    },
    media: mediaSchema(),
    map: mapSchema(),
    llms: {
      type: 'boolean',
      default: false,
      description: 'Opt in to agent-facing output: `/llms.txt` and one `/notes/<slug>.md` per published note, projected from the published content only.',
    },
  };
  const ordered: Properties = {};
  for (const key of KNOWN_KEYS) {
    const entry = properties[key];
    if (entry === undefined) {
      throw new Error(`publish.config.yaml accepts "${key}" but the published schema has no entry for it`);
    }
    ordered[key] = entry;
  }
  const unlisted = Object.keys(properties).filter((key) => !(KNOWN_KEYS as readonly string[]).includes(key));
  if (unlisted.length > 0) {
    throw new Error(`the schema describes ${unlisted.join(', ')}, which publish.config.yaml does not accept`);
  }
  return ordered;
}

/** The schema object, before formatting. */
export function configSchema(): Record<string, unknown> {
  return {
    $schema: DRAFT,
    title: CONFIG_FILENAME,
    description: 'Configuration for a site built from Markdown. Every key is optional; omitted keys use the documented default.',
    type: 'object',
    additionalProperties: false,
    properties: rootProperties(),
  };
}

/** The exact bytes `schema/publish-config.schema.json` must carry. */
export function renderConfigSchema(): string {
  return `${JSON.stringify(configSchema(), null, 2)}\n`;
}

/** Write the schema to `path` (default: the committed location). */
export function writeConfigSchema(path: string = SCHEMA_FILE): void {
  writeFileSync(path, renderConfigSchema(), 'utf8');
}

/** Why a file on disk differs from the generator, or `undefined` when it is byte-identical. */
export function configSchemaDrift(path: string = SCHEMA_FILE): string | undefined {
  const expected = renderConfigSchema();
  if (!existsSync(path)) {
    return `${CONFIG_SCHEMA_PATH} is missing; run \`pnpm run generate:schema\``;
  }
  const actual = readFileSync(path, 'utf8');
  if (actual === expected) return undefined;
  let offset = 0;
  while (offset < actual.length && offset < expected.length && actual[offset] === expected[offset]) offset += 1;
  const line = expected.slice(0, offset).split('\n').length;
  return (
    `${CONFIG_SCHEMA_PATH} is out of date: it differs from the generator at line ${line} ` +
    `(byte ${offset}); run \`pnpm run generate:schema\` and review the result`
  );
}

function main(): number {
  const [mode, target] = process.argv.slice(2);
  const path = target === undefined ? SCHEMA_FILE : resolve(process.cwd(), target);
  if (mode === '--write') {
    writeConfigSchema(path);
    console.log(`schema written: ${CONFIG_SCHEMA_PATH}`);
    return 0;
  }
  if (mode === '--check') {
    const drift = configSchemaDrift(path);
    if (drift !== undefined) {
      console.error(drift);
      return 1;
    }
    console.log(`schema ok: ${CONFIG_SCHEMA_PATH}`);
    return 0;
  }
  console.error('usage: node scripts/config-schema.ts --write|--check [path]');
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main());
