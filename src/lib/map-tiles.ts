/**
 * The opt-in tile layer's configuration contract.
 *
 * A site that never configures `map.tiles` must make zero external tile
 * requests and emit no tile URL at all, so this module is the one place that
 * turns two environment variables into a usable configuration. The same
 * predicates validate `publish.config.yaml` (`scripts/config-validators.ts`),
 * which is why the messages here are closed-set fragments rather than a second
 * parser: a validator and a renderer that disagree about "valid" is how a
 * configured tile host reaches a page the builder believed was offline.
 */

/** Environment variable carrying the validated tile URL template. */
export const MAP_TILES_VARIABLE = 'PUBLISH_MAP_TILES';

/** Environment variable carrying the tile provider's required attribution. */
export const MAP_ATTRIBUTION_VARIABLE = 'PUBLISH_MAP_ATTRIBUTION';

/** Longest accepted tile template, in UTF-16 units. */
const MAX_TEMPLATE_LENGTH = 2048;

/** Longest accepted attribution, in UTF-16 units. */
const MAX_ATTRIBUTION_LENGTH = 300;

/** One validated tile source, with the origin a CSP check compares against. */
export interface MapTilesConfig {
  /** The template exactly as configured, still carrying `{z}`, `{x}`, `{y}`. */
  readonly tiles: string;
  /** The provider's required attribution text, non-empty. */
  readonly attribution: string;
  /** The template's HTTPS origin, for a host-policy check. */
  readonly origin: string;
}

function countPlaceholder(template: string, name: 'z' | 'x' | 'y'): number {
  return template.split(`{${name}}`).length - 1;
}

/**
 * Whether `hostname` names the machine serving the page rather than a public
 * tile server. Mirrors `isLoopbackOrigin`'s literal set without importing the
 * config loader into a module the browser build reads.
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '0.0.0.0' || host.startsWith('127.')) return true;
  if (host === '::' || host === '::1') return true;
  if (!host.startsWith('::ffff:')) return false;
  const mapped = host.slice('::ffff:'.length);
  if (mapped === '0.0.0.0' || mapped.startsWith('127.') || mapped === '0:0') return true;
  const first = Number.parseInt(mapped.split(':')[0] ?? '', 16);
  return Number.isFinite(first) && first >= 0x7f00 && first <= 0x7fff;
}

/**
 * Why a tile template is unusable, or `undefined` when it is valid.
 *
 * Rejects every shape that could turn a published map into an unintended
 * request: a non-HTTPS scheme, credentials, whitespace, a query or fragment
 * (where keys and tokens live), loopback hosts, and a template missing any of
 * the three slippy-map placeholders.
 */
export function tileTemplateProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return 'must be a string holding an HTTPS URL template';
  if (value.trim() === '') return 'must not be empty';
  if (value !== value.trim()) return 'must not have leading or trailing whitespace';
  if (value.length > MAX_TEMPLATE_LENGTH) return `must be at most ${MAX_TEMPLATE_LENGTH} characters`;
  // oxlint-disable-next-line no-control-regex -- refusing them is the point
  if (/[\u0000-\u0020\u007F]/.test(value)) return 'must not contain whitespace or a control character';
  if (!/^https:\/\//i.test(value)) return 'must use the https scheme';
  if (value.includes('?') || value.includes('#')) {
    return 'must not carry a query or fragment — a key there would be published on every map page';
  }
  if (value.includes('@')) return 'must not carry credentials';
  for (const name of ['z', 'x', 'y'] as const) {
    const count = countPlaceholder(value, name);
    if (count !== 1) return `must contain the {${name}} placeholder exactly once`;
  }

  let url: URL;
  try {
    url = new URL(value.replace('{z}', '0').replace('{x}', '0').replace('{y}', '0'));
  } catch {
    return 'must be an absolute URL with a host';
  }
  if (url.protocol !== 'https:') return 'must use the https scheme';
  if (url.username !== '' || url.password !== '') return 'must not carry credentials';
  if (url.hostname === '') return 'must name a host';
  if (isLoopbackHost(url.hostname)) return 'must not name a loopback host';
  if (url.pathname === '/') return 'must carry a path with the tile placeholders';
  return undefined;
}

/** Why an attribution is unusable, or `undefined` when it is valid. */
export function attributionProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return 'must be a string';
  if (value.trim() === '') return 'must not be empty when tiles are configured';
  if (value !== value.trim()) return 'must not have leading or trailing whitespace';
  if (value.length > MAX_ATTRIBUTION_LENGTH) return `must be at most ${MAX_ATTRIBUTION_LENGTH} characters`;
  // oxlint-disable-next-line no-control-regex -- XML-invalid controls are the point
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) return 'must not contain a control character';
  return undefined;
}

/** The HTTPS origin a validated template requests from, or `undefined`. */
export function tileOrigin(value: string): string | undefined {
  if (tileTemplateProblem(value) !== undefined) return undefined;
  try {
    return new URL(value.replace('{z}', '0').replace('{x}', '0').replace('{y}', '0')).origin;
  } catch {
    return undefined;
  }
}

/**
 * The site's configured tile source, or `undefined` when it configured none.
 *
 * Invalid values fail closed: the build's config validator has already refused
 * them, and a page rendered with a different or stale environment emits no tile
 * URL rather than requesting an unvalidated host.
 */
export function configuredMapTiles(): MapTilesConfig | undefined {
  const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const tiles = environment?.[MAP_TILES_VARIABLE];
  const attribution = environment?.[MAP_ATTRIBUTION_VARIABLE];
  if (tiles === undefined || tiles === '' || attribution === undefined || attribution === '') return undefined;
  const origin = tileOrigin(tiles);
  if (origin === undefined || attributionProblem(attribution) !== undefined) return undefined;
  return { tiles, attribution, origin };
}
