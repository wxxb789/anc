/**
 * A long-lived process that runs `bin/anc.mjs` once per request, keeping the
 * dependency graph (Astro and Vite above all) imported between them.
 *
 * **The product is not refactored for this.** Each request imports the binary
 * again under a new URL, and a resolve hook gives every module of this package
 * the same request number. So the CLI's own top-level code runs, over fresh
 * module state: `src/lib/` reads `CONTENT_ARTIFACT`, the site title and others
 * once at import time, and a cached instance would serve the previous corpus's
 * values. Only `node_modules` stays cached, which is the cost being removed.
 *
 * A request *establishes* its whole process state (environment, cwd, argv, exit
 * code) instead of trusting the previous one to have cleaned up.
 *
 * Output is not intercepted. It leaves through this process's real stdout and
 * stderr, so native writes and grandchildren are captured as a cold run's are;
 * a marker on each stream tells the pool where a request ends. A `process.exit`
 * or a crash ends this process, and the pool reports its status like any child's.
 */

import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

export interface HostRequest {
  cwd: string;
  argv: readonly string[];
  env: Record<string, string>;
  /** Written to both streams once the run is over. */
  marker: string;
}

export interface HostReply {
  status: number;
}

const root = new URL('../../', import.meta.url);
const binary = new URL('bin/anc.mjs', root);
let request = 0;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!resolved.url.startsWith(root.href) || resolved.url.includes('/node_modules/')) return resolved;
    const url = new URL(resolved.url);
    url.searchParams.set('anc-request', String(request));
    return { ...resolved, url: url.href };
  },
});

function replaceEnvironment(env: Readonly<Record<string, string | undefined>>): void {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
}

const launch = { env: { ...process.env }, emitWarning: process.emitWarning };

// A rejection is left unhandled on purpose: a cold run would print it and exit 1,
// and so does this.
process.on('message', async ({ cwd, argv, env, marker }: HostRequest) => {
  request += 1;
  replaceEnvironment(env);
  process.chdir(cwd);
  process.argv = [process.execPath, fileURLToPath(binary), ...argv];
  process.exitCode = undefined;

  await import(binary.href);

  const status = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  // `src/lib/sqlite-warning.ts` wraps this once per module instance.
  process.emitWarning = launch.emitWarning;
  // Windows cannot remove the directory a process is standing in.
  process.chdir(fileURLToPath(root));
  replaceEnvironment(launch.env);
  process.stdout.write(marker);
  process.stderr.write(marker);
  process.send!({ status } satisfies HostReply);
});

process.on('disconnect', () => process.exit());
