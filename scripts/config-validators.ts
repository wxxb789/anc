/**
 * Schema validators for `publish.config.yaml` fields and nested tables.
 *
 * All public diagnostics obey the disclosure boundary: known key names,
 * line/index coordinates, and closed-set type/literal names only — never raw
 * user-authored keys, values, or pattern text.
 */

import { isIP } from 'node:net';
import { FIELD_LIMITS, isLanguageTag } from '../src/lib/schema.ts';
import { THEME_PRESETS, isThemePreset } from '../src/lib/themes.ts';
import { attributionProblem, tileTemplateProblem, type MapTilesConfig } from '../src/lib/map-tiles.ts';

/** Every top-level key the config file may carry, in documented order. */
export const KNOWN_KEYS = [
  'title',
  'origin',
  'exclude',
  'language',
  'theme',
  'media',
  'map',
  'llms',
] as const;

/** Every key a `map:` table may carry. */
export const MAP_KEYS = ['tiles', 'attribution'] as const;

/** Every key a `media:` table may carry. */
export const MEDIA_KEYS = [
  'provider',
  'region',
  'addressing',
  'bucket',
  'endpoint',
  'public_base_url',
  'access_key_id_env',
  'secret_access_key_env',
] as const;

/** Every `media:` key the table must carry; `region` and `addressing` have defaults. */
export const MEDIA_REQUIRED_KEYS = [
  'provider',
  'bucket',
  'endpoint',
  'public_base_url',
  'access_key_id_env',
  'secret_access_key_env',
] as const;

/** The closed set of storage providers. */
export const MEDIA_PROVIDERS = ['r2', 's3'] as const;

/** The closed set of object-URL layouts. */
export const MEDIA_ADDRESSING = ['path', 'virtual'] as const;

/**
 * Opt-in managed-media configuration for an S3-compatible bucket.
 *
 * `endpoint` and `publicBaseUrl` are normalized to bare HTTPS origins so every
 * consumer forms URLs from one spelling.
 */
export interface MediaConfig {
  readonly provider: (typeof MEDIA_PROVIDERS)[number];
  readonly region: string;
  readonly addressing: (typeof MEDIA_ADDRESSING)[number];
  readonly bucket: string;
  readonly endpoint: string;
  readonly publicBaseUrl: string;
  readonly accessKeyIdEnv: string;
  readonly secretAccessKeyEnv: string;
}

/** Bucket-name shape, shared by this validator and the published JSON Schema. */
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** Environment-variable name shape, shared by this validator and the published JSON Schema. */
export const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Longest accepted environment-variable name. */
export const ENVIRONMENT_NAME_MAX = 128;
/** Region-slug shape, shared by this validator and the published JSON Schema. */
export const REGION_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** True for plain objects (rejects arrays, null, Set, Map, etc.). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Closed-set literal describing the runtime type of a config value. */
export function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'string') return 'a string';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'a boolean';
  if (typeof value === 'object') return 'a table';
  return 'nothing';
}

function editDistance(from: string, to: string): number {
  let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 0; i < from.length; i += 1) {
    const current = [i + 1];
    for (let j = 0; j < to.length; j += 1) {
      current.push(
        Math.min(
          (previous[j + 1] ?? 0) + 1,
          (current[j] ?? 0) + 1,
          (previous[j] ?? 0) + (from[i] === to[j] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[to.length] ?? to.length;
}

/** Known key a misspelled key most likely meant, or `undefined`. */
export function suggestionFor(key: string, candidates: readonly string[] = KNOWN_KEYS): string | undefined {
  const folded = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (folded === '') return undefined;
  for (const known of candidates) {
    if (folded.length >= 3 && (folded.includes(known) || known.includes(folded))) return known;
  }
  for (const known of candidates) {
    if (editDistance(folded, known) <= 2) return known;
  }
  return undefined;
}

/** Whether a validated origin names only the current host rather than a public server. */
export function isLoopbackOrigin(origin: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '0.0.0.0' || hostname.startsWith('127.')) return true;
  if (hostname === '::' || hostname === '::1') return true;
  if (!hostname.startsWith('::ffff:')) return false;
  const mapped = hostname.slice('::ffff:'.length);
  if (mapped === '0.0.0.0' || mapped.startsWith('127.') || mapped === '0:0') return true;
  const first = Number.parseInt(mapped.split(':')[0] ?? '', 16);
  return Number.isFinite(first) && first >= 0x7f00 && first <= 0x7fff;
}

/** Validate an absolute bare `http(s)` origin (no whitespace, credentials, path, query, or fragment). */
export function checkOrigin(value: unknown, line: number | undefined, issues: string[], details: string[]): void {
  const at = line === undefined ? 'origin' : `origin (line ${line})`;
  if (typeof value !== 'string') {
    issues.push(`${at}: must be a string holding an absolute URL, found ${typeName(value)}`);
    details.push(`origin = ${JSON.stringify(value)}`);
    return;
  }
  if (value !== value.trim() || /\s/.test(value)) {
    issues.push(`${at}: must not contain whitespace`);
    details.push(`origin = ${JSON.stringify(value)}`);
    return;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push(`${at}: must be an absolute URL with a scheme, such as https://notes.example.com/`);
    details.push(`origin = ${JSON.stringify(value)}`);
    return;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    issues.push(`${at}: must use the https or http scheme`);
    details.push(`origin = ${JSON.stringify(value)}`);
    return;
  }
  if (url.username !== '' || url.password !== '') {
    issues.push(`${at}: must not carry a username or password — they would appear in every published URL`);
    details.push('origin carried credentials');
    return;
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    issues.push(
      `${at}: must be a bare origin with no path, query, or fragment — every ` +
        'canonical URL, feed id, and sitemap entry is resolved against it as a ' +
        'root-absolute route, so a path here is silently discarded',
    );
    details.push(`origin = ${JSON.stringify(value)}`);
  }
}

/** Validate a non-empty, untrimmed site title free of XML-invalid C0 control characters. */
export function checkTitle(value: unknown, line: number | undefined, issues: string[], details: string[]): void {
  const at = line === undefined ? 'title' : `title (line ${line})`;
  if (typeof value !== 'string') {
    issues.push(`${at}: must be a string, found ${typeName(value)}`);
    details.push(`title = ${JSON.stringify(value)}`);
    return;
  }
  if (value.trim() === '') {
    issues.push(`${at}: must not be empty`);
    return;
  }
  if (value !== value.trim()) {
    issues.push(`${at}: must not have leading or trailing whitespace`);
    details.push(`title = ${JSON.stringify(value)}`);
    return;
  }
  if (value.length > FIELD_LIMITS.strings.title) {
    issues.push(`${at}: is ${value.length} characters, over the ${FIELD_LIMITS.strings.title} character limit`);
    details.push(`title = ${JSON.stringify(value)}`);
    return;
  }
  // oxlint-disable-next-line no-control-regex -- refusing them is the point
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    issues.push(`${at}: must not contain a control character — XML has no escape for one, so the feed would not parse`);
    details.push(`title = ${JSON.stringify(value)}`);
  }
}

/** Validate a strict boolean switch; there is no truthy spelling in the accepted file. */
export function checkBoolean(
  value: unknown,
  key: string,
  line: number | undefined,
  issues: string[],
  details: string[],
): void {
  const at = line === undefined ? key : `${key} (line ${line})`;
  if (typeof value !== 'boolean') {
    issues.push(`${at}: must be true or false, found ${typeName(value)}`);
    details.push(`${key} = ${JSON.stringify(value)}`);
  }
}

/** Validate a BCP 47 language tag under the same bounds as note frontmatter. */
export function checkLanguage(value: unknown, line: number | undefined, issues: string[], details: string[]): void {
  const at = line === undefined ? 'language' : `language (line ${line})`;
  if (typeof value !== 'string') {
    issues.push(`${at}: must be a string holding a BCP 47 language tag, found ${typeName(value)}`);
    details.push(`language = ${JSON.stringify(value)}`);
    return;
  }
  if (!isLanguageTag(value) || value.length > FIELD_LIMITS.strings.language) {
    issues.push(`${at}: must be a BCP 47 language tag such as en, zh-CN, or zh-Hans-CN`);
    details.push(`language = ${JSON.stringify(value)}`);
  }
}

/** Validate a built-in theme preset name against the closed roster. */
export function checkTheme(value: unknown, line: number | undefined, issues: string[], details: string[]): void {
  const at = line === undefined ? 'theme' : `theme (line ${line})`;
  if (typeof value !== 'string') {
    issues.push(`${at}: must be one of ${THEME_PRESETS.join(', ')}, found ${typeName(value)}`);
    details.push(`theme = ${JSON.stringify(value)}`);
    return;
  }
  if (!isThemePreset(value)) {
    issues.push(`${at}: unknown theme preset — must be one of ${THEME_PRESETS.join(', ')}`);
    details.push(`theme = ${JSON.stringify(value)}`);
  }
}

/** Validate a bare HTTPS origin for R2 storage or public custom domain (no `r2.dev`). */
function checkMediaOrigin(
  value: unknown,
  at: string,
  issues: string[],
  details: string[],
): string | undefined {
  if (typeof value !== 'string') {
    issues.push(`${at}: must be a string holding an HTTPS origin, found ${typeName(value)}`);
    details.push(`${at} = ${JSON.stringify(value)}`);
    return undefined;
  }
  if (value !== value.trim() || /\s/.test(value)) {
    issues.push(`${at}: must not contain whitespace`);
    details.push(`${at} = ${JSON.stringify(value)}`);
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push(`${at}: must be an absolute HTTPS URL with a host, such as https://example.com/`);
    details.push(`${at} = ${JSON.stringify(value)}`);
    return undefined;
  }

  if (url.protocol !== 'https:') {
    issues.push(`${at}: must use the https scheme`);
    details.push(`${at} = ${JSON.stringify(value)}`);
    return undefined;
  }
  if (url.username !== '' || url.password !== '') {
    issues.push(`${at}: must not carry a username or password — credentials are read from the environment`);
    details.push(`${at} carried credentials`);
    return undefined;
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname === 'r2.dev' || hostname.endsWith('.r2.dev')) {
    issues.push(
      `${at}: must not use r2.dev — it is Cloudflare's development-only, rate-limited ` +
        'hostname with no normal CDN caching; connect a custom domain to the bucket instead',
    );
    details.push(`${at} named an r2.dev host`);
    return undefined;
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    issues.push(
      `${at}: must be a bare origin with no path, query, or fragment — ` +
        'the object path is appended to it',
    );
    details.push(`${at} = ${JSON.stringify(value)}`);
    return undefined;
  }

  return url.origin;
}

/** Validate the `media:` table and return a normalized `MediaConfig` when issue-free. */
export function checkMedia(
  value: unknown,
  line: number | undefined,
  memberLines: ReadonlyMap<string, number>,
  tagged: ReadonlySet<string>,
  issues: string[],
  details: string[],
): MediaConfig | undefined {
  const at = line === undefined ? 'media' : `media (line ${line})`;
  if (!isPlainObject(value)) {
    issues.push(`${at}: must be a table, found ${typeName(value)}`);
    details.push(`media = ${JSON.stringify(value)}`);
    return undefined;
  }

  const before = issues.length;
  const where = (key: string): string => {
    const memberLine = memberLines.get(key);
    return memberLine === undefined ? `media.${key}` : `media.${key} (line ${memberLine})`;
  };

  for (const key of tagged) {
    const memberLine = memberLines.get(key);
    issues.push(
      `${memberLine === undefined ? 'media' : `media (line ${memberLine})`}: the value carries a ` +
        '"!" tag, which YAML discards — remove it, or quote the value if the "!" is part of it',
    );
    details.push(`media.${key} carried an eaten "!" tag`);
  }

  for (const key of Object.keys(value)) {
    if ((MEDIA_KEYS as readonly string[]).includes(key)) continue;
    const memberLine = memberLines.get(key);
    const suggestion = suggestionFor(key, MEDIA_KEYS);
    issues.push(
      `${memberLine === undefined ? 'media' : `media (line ${memberLine})`}: unknown key is not allowed` +
        (suggestion === undefined
          ? `. The keys are ${MEDIA_KEYS.join(', ')}`
          : `. Did you mean "${suggestion}"?`),
    );
    details.push(`unknown media key ${JSON.stringify(key)}`);
  }

  for (const key of MEDIA_REQUIRED_KEYS) {
    if (key in value) continue;
    issues.push(`${where(key)}: is required`);
  }

  let provider: MediaConfig['provider'] | undefined;
  if ('provider' in value) {
    const raw = value['provider'];
    if (typeof raw !== 'string' || !(MEDIA_PROVIDERS as readonly string[]).includes(raw)) {
      issues.push(`${where('provider')}: must be one of ${MEDIA_PROVIDERS.join(', ')}`);
      details.push(`media.provider = ${JSON.stringify(raw)}`);
    } else {
      provider = raw as MediaConfig['provider'];
    }
  }

  let region = 'auto';
  if ('region' in value) {
    const raw = value['region'];
    if (typeof raw !== 'string' || !REGION_NAME.test(raw)) {
      issues.push(
        `${where('region')}: must be a lowercase region slug such as auto, us-east-1, or ap-southeast-1`,
      );
      details.push(`media.region = ${JSON.stringify(raw)}`);
    } else {
      region = raw;
    }
  } else if (provider === 's3') {
    issues.push(`${where('region')}: is required when provider is "s3"`);
  }

  let addressing: MediaConfig['addressing'] = 'path';
  if ('addressing' in value) {
    const raw = value['addressing'];
    if (typeof raw !== 'string' || !(MEDIA_ADDRESSING as readonly string[]).includes(raw)) {
      issues.push(`${where('addressing')}: must be one of ${MEDIA_ADDRESSING.join(', ')}`);
      details.push(`media.addressing = ${JSON.stringify(raw)}`);
    } else {
      addressing = raw as MediaConfig['addressing'];
    }
  }

  if ('bucket' in value) {
    const bucket = value['bucket'];
    if (typeof bucket !== 'string') {
      issues.push(`${where('bucket')}: must be a string, found ${typeName(bucket)}`);
      details.push(`media.bucket = ${JSON.stringify(bucket)}`);
    } else if (bucket !== bucket.trim() || /\s/.test(bucket)) {
      issues.push(`${where('bucket')}: must not contain whitespace`);
      details.push(`media.bucket = ${JSON.stringify(bucket)}`);
    } else if (!BUCKET_NAME.test(bucket)) {
      issues.push(
        `${where('bucket')}: must be 3–63 lowercase letters, digits, or hyphens, ` +
          'starting and ending with a letter or digit',
      );
      details.push(`media.bucket = ${JSON.stringify(bucket)}`);
    }
  }

  const endpoint =
    'endpoint' in value ? checkMediaOrigin(value['endpoint'], where('endpoint'), issues, details) : undefined;
  const publicBaseUrl =
    'public_base_url' in value
      ? checkMediaOrigin(value['public_base_url'], where('public_base_url'), issues, details)
      : undefined;

  if (addressing === 'virtual' && endpoint !== undefined) {
    const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) !== 0) {
      issues.push(
        `${where('addressing')}: "virtual" needs a DNS-name endpoint — a bucket subdomain of an IP ` +
          'address does not resolve; use "path" for an IP-addressed storage server',
      );
      details.push('media.addressing = "virtual" with an IP-literal endpoint');
    }
  }

  const envNames = new Map<string, string>();
  for (const key of ['access_key_id_env', 'secret_access_key_env'] as const) {
    if (!(key in value)) continue;
    const name = value[key];
    if (typeof name !== 'string') {
      issues.push(`${where(key)}: must be a string naming an environment variable, found ${typeName(name)}`);
      details.push(`media.${key} = ${JSON.stringify(name)}`);
      continue;
    }
    if (!ENVIRONMENT_NAME.test(name) || name.length > ENVIRONMENT_NAME_MAX) {
      issues.push(
        `${where(key)}: must be an environment variable name — letters, digits, and ` +
          'underscores, not starting with a digit',
      );
      details.push(`media.${key} = ${JSON.stringify(name)}`);
      continue;
    }
    envNames.set(key, name);
  }

  const accessKeyIdEnv = envNames.get('access_key_id_env');
  const secretAccessKeyEnv = envNames.get('secret_access_key_env');
  if (accessKeyIdEnv !== undefined && accessKeyIdEnv === secretAccessKeyEnv) {
    issues.push(
      `${where('secret_access_key_env')}: must name a different environment variable from ` +
        'media.access_key_id_env — one value cannot be both the key ID and the secret',
    );
    details.push('media.access_key_id_env and media.secret_access_key_env named the same variable');
  }

  if (issues.length !== before) return undefined;
  return {
    provider: provider!,
    region,
    addressing,
    bucket: value['bucket'] as string,
    endpoint: endpoint!,
    publicBaseUrl: publicBaseUrl!,
    accessKeyIdEnv: accessKeyIdEnv!,
    secretAccessKeyEnv: secretAccessKeyEnv!,
  };
}

/**
 * Validate the opt-in `map:` table.
 *
 * `tiles` is the only thing that can make a built page request another origin,
 * so both members are required together and both are validated by the same
 * predicates the renderer reads. Diagnostics name a field and a closed-set
 * reason, never the configured host or text.
 */
export function checkMap(
  value: unknown,
  line: number | undefined,
  memberLines: ReadonlyMap<string, number>,
  tagged: ReadonlySet<string>,
  issues: string[],
  details: string[],
): MapTilesConfig | undefined {
  const at = line === undefined ? 'map' : `map (line ${line})`;
  if (!isPlainObject(value)) {
    issues.push(`${at}: must be a table, found ${typeName(value)}`);
    details.push(`map = ${JSON.stringify(value)}`);
    return undefined;
  }
  const before = issues.length;
  const where = (key: string): string => {
    const memberLine = memberLines.get(key);
    return memberLine === undefined ? `map.${key}` : `map.${key} (line ${memberLine})`;
  };

  for (const key of tagged) {
    const memberLine = memberLines.get(key);
    issues.push(
      `${memberLine === undefined ? 'map' : `map (line ${memberLine})`}: the value carries a ` +
        '"!" tag, which YAML discards — remove it, or quote the value if the "!" is part of it',
    );
    details.push(`map.${key} carried an eaten "!" tag`);
  }

  for (const key of Object.keys(value)) {
    if ((MAP_KEYS as readonly string[]).includes(key)) continue;
    const memberLine = memberLines.get(key);
    const suggestion = suggestionFor(key, MAP_KEYS);
    issues.push(
      `${memberLine === undefined ? 'map' : `map (line ${memberLine})`}: unknown key is not allowed` +
        (suggestion === undefined
          ? `. The keys are ${MAP_KEYS.join(', ')}`
          : `. Did you mean "${suggestion}"?`),
    );
    details.push(`unknown map key ${JSON.stringify(key)}`);
  }
  if (!('tiles' in value)) issues.push(`${where('tiles')}: is required — a map table without it opts into nothing`);
  if (!('attribution' in value)) {
    issues.push(`${where('attribution')}: is required when tiles are configured`);
  }
  const tilesProblem = 'tiles' in value ? tileTemplateProblem(value['tiles']) : undefined;
  if (tilesProblem !== undefined) {
    issues.push(`${where('tiles')}: ${tilesProblem}`);
    details.push('map.tiles was refused');
  }
  const attributionIssue = 'attribution' in value ? attributionProblem(value['attribution']) : undefined;
  if (attributionIssue !== undefined) {
    issues.push(`${where('attribution')}: ${attributionIssue}`);
    details.push('map.attribution was refused');
  }
  if (issues.length !== before) return undefined;
  return { tiles: value['tiles'] as string, attribution: value['attribution'] as string };
}

/** Validate gitignore-style exclusion patterns with per-member line coordinates and eaten-tag checks. */
export function checkExclude(
  value: unknown,
  line: number | undefined,
  memberLines: readonly (number | undefined)[],
  tagged: readonly boolean[],
  issues: string[],
  details: string[],
): void {
  const at = line === undefined ? 'exclude' : `exclude (line ${line})`;
  if (!Array.isArray(value)) {
    issues.push(`${at}: must be a list of strings, found ${typeName(value)}`);
    details.push(`exclude = ${JSON.stringify(value)}`);
    return;
  }

  const seen = new Map<string, number>();

  for (const [index, member] of value.entries()) {
    const memberLine = memberLines[index];
    const where = `exclude[${index}]${memberLine === undefined ? '' : ` (line ${memberLine})`}`;
    if (typeof member !== 'string') {
      issues.push(`${where}: must be a string, found ${typeName(member)}`);
      details.push(`exclude[${index}] = ${JSON.stringify(member)}`);
      continue;
    }
    if (member.trim() === '') {
      issues.push(`${where}: must not be empty`);
      continue;
    }
    if (member !== member.trim()) {
      issues.push(`${where}: must not have leading or trailing whitespace`);
      details.push(`exclude[${index}] = ${JSON.stringify(member)}`);
      continue;
    }
    if (member.includes('\\')) {
      issues.push(
        `${where}: must use "/" separators on every platform — a backslash is ` +
          'matched literally, so this pattern would match nothing',
      );
      details.push(`exclude[${index}] = ${JSON.stringify(member)}`);
      continue;
    }

    const original = seen.get(member);
    if (original !== undefined) {
      issues.push(`${where}: repeats exclude[${original}] — a duplicate pattern is dead config`);
      details.push(`exclude[${index}] = ${JSON.stringify(member)} duplicates exclude[${original}]`);
      continue;
    }
    seen.set(member, index);

    if (tagged[index] === true && !member.startsWith('!')) {
      issues.push(
        `${where}: a re-include must be written as "!pattern" in quotes, with no ` +
          'space after the "!" — unquoted, YAML reads it as a tag and discards it, ' +
          'which turns a rule that keeps a file into one that removes it',
      );
      details.push(`exclude[${index}] = ${JSON.stringify(member)} carried an eaten "!" tag`);
    }
  }
}
