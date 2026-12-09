/**
 * User configuration loader (`publish.config.yaml`) and build-environment bridge.
 *
 * Parses strict single-document YAML (promoting all warnings to failures,
 * catching eaten `!` tags via AST nodes, and refusing near-miss filenames),
 * delegates field validation to `scripts/config-validators.ts`, and enforces
 * the disclosure boundary on every error message.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LineCounter, parseAllDocuments } from 'yaml';
import {
  DEFAULT_THEME_PRESET,
  SITE_THEME_VARIABLE,
  type ThemePreset,
} from '../src/lib/themes.ts';
import { AGENT_OUTPUT_VARIABLE } from '../src/lib/agent-output.ts';
import { BuildFailure } from './write-report.ts';
import type { ExclusionOptions } from './markdown-to-artifact.ts';
import {
  KNOWN_KEYS,
  checkBoolean,
  checkExclude,
  checkLanguage,
  checkMap,
  checkMedia,
  checkOrigin,
  checkTheme,
  checkTitle,
  isLoopbackOrigin,
  isPlainObject,
  suggestionFor,
  typeName,
  type MediaConfig,
} from './config-validators.ts';
import {
  MAP_ATTRIBUTION_VARIABLE,
  MAP_TILES_VARIABLE,
  type MapTilesConfig,
} from '../src/lib/map-tiles.ts';

export { isLoopbackOrigin, type MapTilesConfig, type MediaConfig };

/** The one accepted configuration filename, anchored at the content directory root. */
export const CONFIG_FILENAME = 'publish.config.yaml';

/**
 * Near-miss filenames refused loudly instead of silently ignored.
 * Built by joining stems and extensions so `compile-package.ts` does not mistake
 * a quoted `.ts` user filename for an unrewritten module specifier.
 */
export const NEAR_MISS_NAMES: readonly string[] = [
  ...['yml', 'json', 'ts', 'js', 'mjs', 'toml'].map((extension) => `publish.config.${extension}`),
  ...['yaml', 'yml', 'json'].map((extension) => `publish.${extension}`),
  ...['yaml', 'yml'].flatMap((extension) => [`publish-config.${extension}`, `publish.conf.${extension}`]),
];

/** Resolved build configuration after defaults are applied. */
export interface LoadedConfig {
  title: string;
  /** Absolute public origin when configured; `undefined` lets `astro.config.mjs` supply its default. */
  origin: string | undefined;
  /** Gitignore-style globs, last match wins, `!` re-includes. */
  exclude: readonly string[];
  /** Site default BCP 47 language tag, or `undefined` for English default. */
  language: string | undefined;
  /** Built-in visual theme preset, defaulting to `garden`. */
  theme: ThemePreset;
  /** Opt-in S3-compatible media configuration; only read under `anc build --release --media <r2|s3>`. */
  media: MediaConfig | undefined;
  /** Opt-in tile source for `geojson` and `map` blocks; absent means no tile URL ships. */
  map: MapTilesConfig | undefined;
  /** Opt-in agent-facing output: `/llms.txt` and one `/notes/<slug>.md` per published note. */
  llms: boolean;
}

/** Neutral default title for unconfigured repositories. */
export const DEFAULT_TITLE = 'Notes';

/** Frozen default configuration (callers receive a fresh shallow-cloned `exclude` array). */
export const DEFAULTS: LoadedConfig = Object.freeze({
  title: DEFAULT_TITLE,
  origin: undefined,
  exclude: Object.freeze([]) as readonly string[],
  language: undefined,
  theme: DEFAULT_THEME_PRESET,
  media: undefined,
  map: undefined,
  llms: false,
});

function freshDefaults(): LoadedConfig {
  return { ...DEFAULTS, exclude: [] };
}

/**
 * Patterns plain YAML silently rewrites without error unless protected by
 * warning promotion, type/emptiness checks, and eaten-`!` AST inspection.
 */
export const CORRUPTION_GATE: readonly string[] = [
  '!README.md',
  '!private drafts/**',
  '&draft/**',
  '- dash/**',
  '! README.md',
];

const MAX_REPORTED_ISSUES = 50;

function refuse(issues: readonly string[], details: readonly string[]): never {
  const shown = issues.slice(0, MAX_REPORTED_ISSUES);
  const remainder = issues.length - shown.length;
  throw new BuildFailure(
    'config-invalid',
    `${CONFIG_FILENAME}: ${issues.length} configuration violation${issues.length === 1 ? '' : 's'}\n` +
      shown.map((issue) => `  - ${issue}`).join('\n') +
      (remainder === 0 ? '' : `\n  … and ${remainder} more`),
    details.length === 0 ? issues.join('; ') : details.join('; '),
  );
}

type YamlDocLike = { get(key: string, keepScalar: true): unknown };

/**
 * Whether a YAML node (following aliases) carries the non-specific `!` tag.
 * Must match `'!'` strictly so named tags (`!private`) remain covered by warning promotion.
 */
function carriesEatenTag(node: unknown, document: YamlDocLike): boolean {
  if (node === null || typeof node !== 'object') return false;
  if ('tag' in node && node.tag === '!') return true;
  if (!('resolve' in node) || typeof node.resolve !== 'function') return false;
  const target: unknown = (node.resolve as (document: unknown) => unknown).call(node, document);
  return target !== null && typeof target === 'object' && 'tag' in target && target.tag === '!';
}

function nodeItems(node: unknown): unknown[] | undefined {
  const items: unknown =
    node !== null && typeof node === 'object' && 'items' in node ? node.items : undefined;
  return Array.isArray(items) ? items : undefined;
}

/** Inspect a nested config table's YAML nodes for per-member lines and eaten `!` tags. */
function inspectTableNodes(
  document: YamlDocLike,
  key: string,
  lineCounter: LineCounter,
): { lines: ReadonlyMap<string, number>; eatenTags: ReadonlySet<string> } {
  const lines = new Map<string, number>();
  const eatenTags = new Set<string>();
  const items = nodeItems(document.get(key, true));
  if (items === undefined) return { lines, eatenTags };
  for (const item of items) {
    if (item === null || typeof item !== 'object' || !('key' in item)) continue;
    const key: unknown = item.key;
    if (key === null || typeof key !== 'object' || !('value' in key) || typeof key.value !== 'string') continue;
    if ('value' in item && carriesEatenTag(item.value, document)) eatenTags.add(key.value);
    if ('range' in key && Array.isArray(key.range) && typeof key.range[0] === 'number') {
      lines.set(key.value, lineCounter.linePos(key.range[0]).line);
    }
  }
  return { lines, eatenTags };
}

/** Inspect `exclude:` sequence nodes for per-member 1-indexed lines and eaten `!` tags. */
function inspectExcludeNodes(
  document: YamlDocLike,
  lineCounter: LineCounter,
): { lines: (number | undefined)[]; tagged: boolean[] } {
  const items = nodeItems(document.get('exclude', true));
  if (items === undefined) return { lines: [], tagged: [] };
  const lines: (number | undefined)[] = [];
  const tagged: boolean[] = [];
  for (const item of items) {
    tagged.push(carriesEatenTag(item, document));
    const range: unknown = item !== null && typeof item === 'object' && 'range' in item ? item.range : undefined;
    lines.push(Array.isArray(range) && typeof range[0] === 'number' ? lineCounter.linePos(range[0]).line : undefined);
  }
  return { lines, tagged };
}

/** Parse one configuration document and apply defaults for omitted fields. */
export function parseConfig(text: string): LoadedConfig {
  const issues: string[] = [];
  const details: string[] = [];
  let media: MediaConfig | undefined;
  let map: MapTilesConfig | undefined;

  // Strip Notepad UTF-8 BOM; leave CRLF to `yaml` which preserves exact line numbers and scalars.
  const source = text.replace(/^\uFEFF/, '');
  const lineCounter = new LineCounter();
  let documents;
  try {
    documents = parseAllDocuments(source, { lineCounter, logLevel: 'silent' });
  } catch (error) {
    throw new BuildFailure(
      'config-unparsable',
      `${CONFIG_FILENAME}: is not valid YAML`,
      error instanceof Error ? error.message : String(error),
    );
  }

  const lineOf = (offset: number | undefined): number | undefined =>
    offset === undefined ? undefined : lineCounter.linePos(offset).line;

  if (documents.length === 0) return freshDefaults();
  if (documents.length > 1) {
    const second = documents[1]?.range?.[0];
    const line = lineOf(typeof second === 'number' ? second : undefined);
    refuse(
      [
        `${line === undefined ? 'the document' : `line ${line}`}: a second document begins here, ` +
          'and only the first is read — remove the "---" separator and the documents after it',
      ],
      [`${documents.length} documents in one file`],
    );
  }

  const document = documents[0]!;
  for (const problem of [...document.errors, ...document.warnings]) {
    const line = problem.linePos?.[0]?.line;
    issues.push(`${line === undefined ? 'the document' : `line ${line}`}: ${problem.code}`);
    details.push(problem.message);
  }
  if (issues.length > 0) refuse(issues, details);

  let value: unknown;
  try {
    value = document.toJS({ logLevel: 'silent' });
  } catch (error) {
    throw new BuildFailure(
      'config-unparsable',
      `${CONFIG_FILENAME}: is not valid YAML`,
      error instanceof Error ? error.message : String(error),
    );
  }

  if (value === null || value === undefined) return freshDefaults();
  if (!isPlainObject(value)) {
    refuse([`the document: must be a table of keys, found ${typeName(value)}`], []);
  }

  const table = value;
  const lines = new Map<string, number>();
  const eatenTags = new Set<string>();
  const items = nodeItems(document.contents);
  if (items !== undefined) {
    for (const item of items) {
      if (item === null || typeof item !== 'object' || !('key' in item)) continue;
      const key: unknown = item.key;
      if (key === null || typeof key !== 'object') continue;
      const range: unknown = 'range' in key ? key.range : undefined;
      const name: unknown = 'value' in key ? key.value : undefined;
      if (typeof name !== 'string' || !Array.isArray(range)) continue;
      const line = lineOf(typeof range[0] === 'number' ? range[0] : undefined);
      if (line !== undefined) lines.set(name, line);
      if (name !== 'exclude' && 'value' in item && carriesEatenTag(item.value, document)) {
        eatenTags.add(name);
      }
    }
  }

  for (const key of eatenTags) {
    const line = lines.get(key);
    issues.push(
      `${line === undefined ? 'a key' : `line ${line}`}: the value carries a "!" tag, which YAML ` +
        'discards — remove it, or quote the value if the "!" is part of it',
    );
    details.push(`${key} carried an eaten "!" tag`);
  }

  for (const key of Object.keys(table)) {
    if ((KNOWN_KEYS as readonly string[]).includes(key)) continue;
    const line = lines.get(key);
    const suggestion = suggestionFor(key);
    issues.push(
      `${line === undefined ? 'a key' : `line ${line}`}: unknown key is not allowed` +
        (suggestion === undefined
          ? `. The keys are ${KNOWN_KEYS.join(', ')}`
          : `. Did you mean "${suggestion}"?`),
    );
    details.push(`unknown key ${JSON.stringify(key)}`);
  }

  if ('title' in table) checkTitle(table['title'], lines.get('title'), issues, details);
  if ('origin' in table) checkOrigin(table['origin'], lines.get('origin'), issues, details);
  if ('language' in table) checkLanguage(table['language'], lines.get('language'), issues, details);
  if ('theme' in table) checkTheme(table['theme'], lines.get('theme'), issues, details);
  if ('media' in table) {
    const mediaMeta = inspectTableNodes(document, 'media', lineCounter);
    media = checkMedia(
      table['media'],
      lines.get('media'),
      mediaMeta.lines,
      mediaMeta.eatenTags,
      issues,
      details,
    );
  }
  if ('map' in table) {
    const mapMeta = inspectTableNodes(document, 'map', lineCounter);
    map = checkMap(table['map'], lines.get('map'), mapMeta.lines, mapMeta.eatenTags, issues, details);
  }
  if ('llms' in table) checkBoolean(table['llms'], 'llms', lines.get('llms'), issues, details);
  if ('exclude' in table) {
    const excludeMeta = inspectExcludeNodes(document, lineCounter);
    checkExclude(
      table['exclude'],
      lines.get('exclude'),
      excludeMeta.lines,
      excludeMeta.tagged,
      issues,
      details,
    );
  }

  if (issues.length > 0) refuse(issues, details);

  return {
    title: 'title' in table ? (table['title'] as string) : DEFAULTS.title,
    origin: 'origin' in table ? (table['origin'] as string) : DEFAULTS.origin,
    exclude: 'exclude' in table ? [...(table['exclude'] as string[])] : [],
    language: 'language' in table ? (table['language'] as string) : DEFAULTS.language,
    theme: 'theme' in table ? (table['theme'] as ThemePreset) : DEFAULTS.theme,
    media,
    map,
    llms: 'llms' in table ? (table['llms'] as boolean) : DEFAULTS.llms,
  };
}

/** Load `publish.config.yaml` from `directory`, refusing near-miss filenames, or return defaults. */
export function loadConfig(directory?: string): LoadedConfig {
  if (directory === undefined) return freshDefaults();

  const path = join(directory, CONFIG_FILENAME);
  if (!existsSync(path)) {
    for (const name of NEAR_MISS_NAMES) {
      if (!existsSync(join(directory, name))) continue;
      throw new BuildFailure(
        'config-misnamed',
        `found ${name}, but the configuration file is ${CONFIG_FILENAME}. ` +
          'Rename it — a file under any other name is not read, and would ' +
          'leave you believing you had configured something.',
        `${name} present, ${CONFIG_FILENAME} absent, in the content directory`,
      );
    }
    return freshDefaults();
  }

  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new BuildFailure(
      'config-unreadable',
      `${CONFIG_FILENAME}: exists but could not be read`,
      error instanceof Error ? error.message : String(error),
    );
  }
  return parseConfig(text);
}

/** Build the `ExclusionOptions` argument for `discover()` from a loaded config. */
export function exclusionOptions(config: LoadedConfig): ExclusionOptions {
  return {
    exclude: config.exclude,
    excludeSource: CONFIG_FILENAME,
    ...(config.language === undefined ? {} : { language: config.language }),
  };
}

/** Environment variable naming the directory holding the user's config for Astro builds. */
export const CONFIG_DIRECTORY_VARIABLE = 'PUBLISH_CONFIG_DIR';

/**
 * Publish one loaded configuration as the environment every later step reads.
 *
 * The page modules, the agent-output emitter, the output inventory, and the
 * residue phase are separate processes (or separate module graphs), and this is
 * the channel between them. Every value written here comes from the `config`
 * argument; an omitted byte is a `delete` rather than a leftover, because an
 * empty shell variable is how a caller unsets one for a single command.
 */
export function applyBuildEnvironment(config: LoadedConfig): void {
  if (config.language === undefined) delete process.env[SITE_LANGUAGE_VARIABLE];
  else process.env[SITE_LANGUAGE_VARIABLE] = config.language;
  process.env[SITE_THEME_VARIABLE] = config.theme;
  if (config.map === undefined) {
    delete process.env[MAP_TILES_VARIABLE];
    delete process.env[MAP_ATTRIBUTION_VARIABLE];
  } else {
    process.env[MAP_TILES_VARIABLE] = config.map.tiles;
    process.env[MAP_ATTRIBUTION_VARIABLE] = config.map.attribution;
  }
  if (config.llms) process.env[AGENT_OUTPUT_VARIABLE] = '1';
  else delete process.env[AGENT_OUTPUT_VARIABLE];
}

/** Resolve build configuration from the environment and publish the build-environment values. */
export function configForBuild(): LoadedConfig {
  const config = loadConfig(process.env[CONFIG_DIRECTORY_VARIABLE] || process.cwd());
  applyBuildEnvironment(config);
  return config;
}

/** Environment variable `src/lib/translations.ts` reads the site language from. */
export const SITE_LANGUAGE_VARIABLE = 'PUBLISH_SITE_LANGUAGE';
export { SITE_THEME_VARIABLE };
