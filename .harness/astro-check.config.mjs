/**
 * The site's Astro config with a cache of its own, for `verify`'s type check.
 *
 * `astro check` runs beside the build, and both run a content sync that renames
 * directories inside `cacheDir`.
 */

import config from '../astro.config.mjs';

export default { ...config, cacheDir: './node_modules/.astro-check' };
