/**
 * The preview server: what it serves, what it refuses to serve, and where it can
 * be reached from.
 *
 * The properties here divide into two kinds and the division matters, because
 * only one of them is this repository's to keep true.
 *
 * **Properties of `scripts/preview-site.ts`** — the refusal, the argument
 * parsing, the binary's dispatch. A regression in these is a regression here.
 *
 * **Properties of Astro's `preview()`** — that `outDir` is served and `root` is
 * not, that traversal is refused, that a foreign `Host:` header is rejected.
 * These are *assumed* by the module and are asserted anyway, because the module
 * chose that dependency on the strength of them: an Astro upgrade that starts
 * serving `root` would turn this package's own source into a stranger's preview,
 * and the failure would be silent. A gate over a dependency's behaviour is how a
 * decision made on measurement stays made.
 *
 * Every server here is stopped by the hook that started it. A daemonized preview
 * would outlive the suite — measured against the `astro preview` **CLI**, which
 * prints `Preview server already running (pid …)` and survives its parent — and
 * the API deliberately does not, which is itself one of the properties below.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, get as httpGet } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, afterEach, beforeAll, test } from 'vitest';

import {
  DEFAULT_PREVIEW_PORT,
  parsePreviewArguments,
  startPreview,
} from '../scripts/preview-site.ts';
import { ROOT, runAncAsync, spawnAnc } from './support/cli.ts';
import { markBuiltSite } from './support/preview-marker.ts';
import { useScratch } from './support/scratch.ts';

/** Servers to stop however the test that started them ended. */
const running: { stop: () => Promise<void> }[] = [];

// Stopping a Vite preview server has been measured at 12.9 s under load.
afterEach(async () => {
  for (const server of running.splice(0)) await server.stop();
}, 45_000);

const temporary = useScratch('anc-preview-', 'all');

/** A directory `anc preview` recognises, and nothing else that makes it a real build. */
const markedDirectory = (): string => markBuiltSite(temporary()).directory;

/** Serve a marked directory on its own port, stopped by `afterEach`. */
async function serve(directory: string): Promise<number> {
  const server = await startPreview(directory, 0, ROOT);
  running.push(server);
  return server.port;
}

/** One GET, with the body, over a client that normalises the path as a browser would. */
function fetchPath(port: number, path: string): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve) => {
    const request = httpGet(`http://127.0.0.1:${port}${path}`, { timeout: 8000 }, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('timeout', () => { request.destroy(); resolve({ status: undefined, body: 'TIMEOUT' }); });
    request.on('error', (error) => resolve({ status: undefined, body: `ERR ${error.message}` }));
  });
}

/**
 * One request written onto the socket byte for byte.
 *
 * A `http.get` client resolves `..` in the path *before the request leaves*, so
 * it cannot measure whether the server refuses traversal — it measures its own
 * URL parser. Everything below that asks about a path the server should reject
 * uses this, and the difference is not cosmetic: `/../secret` through `http.get`
 * never reaches the wire as written.
 */
function rawRequest(port: number, path: string, host?: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host ?? `localhost:${port}`}\r\nConnection: close\r\n\r\n`);
    });
    let buffer = '';
    socket.setTimeout(8000, () => { socket.destroy(); resolve('TIMEOUT'); });
    socket.on('data', (chunk: Buffer) => { buffer += chunk.toString('utf8'); });
    socket.on('end', () => resolve(buffer));
    socket.on('error', (error) => resolve(`ERR ${error.message}`));
  });
}

/** The status line of a raw response, e.g. `HTTP/1.1 404 Not Found`. */
const statusOf = (response: string): string => response.split('\r\n')[0] ?? response;

/**
 * One server for every gate that only needs a built directory on a port: Astro's
 * cold start is paid once (measured 35 s alone, 187 s on a degraded host).
 */
let served = '';
let shared: { port: number; stop: () => Promise<void> } | undefined;

beforeAll(async () => {
  served = markedDirectory();
  shared = await startPreview(served, 0, ROOT);
}, 360_000);

afterAll(async () => {
  await shared?.stop();
}, 45_000);

/** The shared server's port, with the reason it might be missing. */
function sharedPort(): number {
  assert.ok(shared !== undefined, 'the shared preview never started, so this gate measured nothing');
  return shared.port;
}

/**
 * Nothing under the package root reaches the wire.
 *
 * This is the property the whole design rests on: `preview()` is given this
 * package as its `root` because that is where `astro.config.mjs` lives, and if
 * anything under it were served, a stranger's preview would serve this package's
 * source, `package.json`, and `node_modules`.
 *
 * **Committed files, and no canary written into the working tree.** A canary in
 * `public/` was written first — that is the directory an Astro *build* copies
 * wholesale, so it is the likeliest thing a `root`-reading server would serve —
 * and it is removed in a `finally` that a Ctrl-C or a timeout does not run,
 * leaving an untracked file in a directory the build copies verbatim into
 * `dist/`. The files below are already there and are as diagnostic: each is
 * present under `root` at a path that would resolve, and each is checked for a
 * string only that file carries, so a 200 *and* the content are both wrong.
 */
test('the preview serves the artifact and never the package root', async () => {
  const port = sharedPort();

  // Path under the package root, and a string only that file holds. The control
  // is the first assertion of each pair: the file really is there to be served,
  // so a 404 is the server declining rather than the file being absent.
  const underRoot: readonly [string, string][] = [
    ['package.json', '"packageManager"'],
    ['astro.config.mjs', 'DEFAULT_ORIGIN'],
    ['tsconfig.json', 'erasableSyntaxOnly'],
    ['public/_headers', 'Content-Security-Policy'],
  ];

  for (const [file, marker] of underRoot) {
    const onDisk = readFileSync(join(ROOT, file), 'utf8');
    assert.ok(onDisk.includes(marker), `${file} no longer contains ${marker}, so this gate would prove nothing`);

    // `/public/_headers` as well as `/_headers`: the first is the literal path
    // under `root`, the second is where it would land if `public/` were served
    // as a site root. Both must miss.
    for (const path of file === 'public/_headers' ? ['/public/_headers', '/_headers'] : [`/${file}`]) {
      const response = await fetchPath(port, path);
      assert.notEqual(response.status, 200, `the preview served ${path} out of the package root`);
      assert.ok(!response.body.includes(marker), `the preview served ${file}'s contents at ${path}`);
    }
  }
});

/**
 * A path that escapes the served directory reads nothing.
 *
 * Five spellings, because one is not a class: a percent-encoded separator, a
 * doubled dot-segment, and a backslash all defeat a guard written against the
 * literal `..`. The canary sits one level above the served directory, which is
 * exactly where a user's notes sit relative to their `dist/`.
 */
test('the preview refuses a path that escapes the served directory', async () => {
  const parent = temporary();
  const served = join(parent, 'dist');
  mkdirSync(served);
  markBuiltSite(served);
  writeFileSync(join(parent, 'secret.md'), 'zzqtraversalcanary\n', 'utf8');

  const port = await serve(served);

  // The control: the served directory really is one level below the canary, and
  // the server really is answering. Without both, every assertion below passes
  // against a server that answers nothing.
  assert.equal((await fetchPath(port, '/')).status, 200, 'the preview is not serving, so the escapes below prove nothing');
  assert.ok(existsSync(join(parent, 'secret.md')), 'the canary is absent, so nothing could have leaked');

  for (const path of [
    '/../secret.md',
    '/..%2fsecret.md',
    '/%2e%2e/secret.md',
    '/....//secret.md',
    '/..\\secret.md',
  ]) {
    const response = await rawRequest(port, path);

    // Each request is checked to have *reached the server* before its body is
    // checked for the canary. `rawRequest` resolves `ERR …` or `TIMEOUT` on a
    // failed connection, and a `doesNotMatch` for the canary passes on those
    // strings — measured, all five assertions passed against port 1, where
    // nothing listens. The control above uses `fetchPath`, a different client on
    // a different socket, so it proves the server answers `http.get` and not
    // that these five requests reached the wire.
    //
    // A status line rather than "not an error", because it is the stronger
    // statement and the responses are known: four 404 and one 500. The 500 is
    // `/..%2fsecret.md`, where Node's `fileURLToPath` throws on the encoded
    // separator inside Astro's preview middleware before any file is read.
    assert.match(statusOf(response), /^HTTP\/1\.1 (40\d|500)\b/, `${path} did not reach the server`);
    assert.doesNotMatch(response, /zzqtraversalcanary/, `${path} escaped the served directory`);
  }
});

/**
 * The options, and what each way of getting them wrong costs.
 *
 * `--port 4321abc` is the case that motivates `Number` over `parseInt`: the
 * latter reads it as 4321 and serves on a port the user did not name.
 */
test('preview parses its options and refuses the rest', () => {
  assert.deepEqual(parsePreviewArguments([]), { dist: 'dist', port: DEFAULT_PREVIEW_PORT });
  assert.deepEqual(parsePreviewArguments(['--dist', 'out', '--port', '8080']), { dist: 'out', port: 8080 });

  for (const [argv, code] of [
    [['--outdir', 'out'], 'unknown-option'],
    [['--dist'], 'missing-value'],
    [['--dist', '--port'], 'missing-value'],
    [['--port', '4321abc'], 'invalid-port'],
    [['--port', '70000'], 'invalid-port'],
    [['--port', '1.5'], 'invalid-port'],
    [['--port', '-1'], 'invalid-port'],
    // Every one of these is a number to `Number` and none is a port the user
    // typed. The empty string is the one that is not a curiosity: `--port
    // "$PORT"` with `PORT` unset arrives here as `''`, and `Number('')` is 0 —
    // a valid ephemeral-port request. Measured before the shape check went in:
    // it was accepted and the server bound a random port while the user
    // believed they had named one.
    [['--port', ''], 'invalid-port'],
    [['--port', '  '], 'invalid-port'],
    [['--port', '0x10'], 'invalid-port'],
    [['--port', '1e3'], 'invalid-port'],
    [['--port', ' 4321 '], 'invalid-port'],
  ] as const) {
    assert.throws(
      () => parsePreviewArguments([...argv]),
      (error: Error & { code?: string }) => error.code === code,
      `${argv.join(' ')} was not refused as ${code}`,
    );
  }
});

/**
 * A rejected preview flag is never echoed.
 *
 * The same rule `bin/anc.mjs` applies to `build`, and it is
 * here because a second parser is a second place to forget it: a withheld note's
 * stem wearing two dashes is still a disclosure.
 */
test('an unrecognised preview flag is not printed back', () => {
  let thrown: (Error & { detail?: string }) | undefined;
  try {
    parsePreviewArguments(['--zzqclientsacmerenewal', 'x']);
  } catch (error) {
    thrown = error as Error & { detail?: string };
  }

  assert.ok(thrown !== undefined, 'the flag was accepted');
  assert.doesNotMatch(thrown.message, /zzqclientsacmerenewal/, 'the refusal echoed the token the user typed');
  assert.equal(thrown.detail, '--zzqclientsacmerenewal', 'the token reached neither the stream nor the detail');
});

/**
 * A request carrying somebody else's hostname is refused.
 *
 * Vite's DNS-rebinding guard, and the reason this module did not hand-write a
 * `node:http` server: a page on a public site can point a name it controls at
 * 127.0.0.1 and read a preview through the browser of whoever is running it.
 * A hand-written server would have this protection only if someone remembered.
 *
 * `*.localhost` passing is asserted in the same breath because it is the half
 * that would break silently — a stricter upgrade that allowed only the literal
 * `localhost` would still pass a test that only checked the refusal.
 */
test('the preview refuses a foreign Host header and accepts loopback names', async () => {
  const port = sharedPort();

  const foreign = await rawRequest(port, '/', 'evil.example.com');
  assert.match(statusOf(foreign), /403/, 'a foreign Host header was served');

  // `notes.localhost` rather than the configured default origin's host. The
  // property under test is "any `*.localhost` subdomain is accepted", and
  // `tests/metadata.test.ts` fails if any file outside `astro.config.mjs`
  // spells that host — correctly, since a second copy of the origin is exactly
  // what that gate exists to prevent. Measured: this file named it and that
  // gate went red. An arbitrary subdomain tests the class better anyway.
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `notes.localhost:${port}`]) {
    const response = await rawRequest(port, '/', host);
    assert.match(statusOf(response), /200/, `a loopback name was refused: ${host}`);
  }
});

/**
 * The server binds loopback and nothing else.
 *
 * An unpublished-by-default site must not be reachable from the network the
 * user is on. Asserted by reading the bound address rather than by attempting a
 * remote connection, which would measure the host's firewall.
 */
test('the preview binds loopback only', async () => {
  const port = sharedPort();

  const response = await rawRequest(port, '/');
  assert.match(statusOf(response), /200/, 'the loopback bind is not serving');

  // A server bound to `0.0.0.0` or `::` answers on a non-loopback address of
  // this host. Every such address is tried; none may answer.
  //
  // Tried concurrently, because the *expected* result on each is a timeout and a
  // serial loop pays that in full per address — measured, 4 s for the two
  // addresses on this host. Concurrency does not weaken the assertion: a real
  // bind is a connect that succeeds, which the `0.0.0.0` mutation showed at
  // 66 ms, so the 2 s budget is generous either way.
  const { networkInterfaces } = await import('node:os');
  const external = Object.values(networkInterfaces())
    .flat()
    .flatMap((entry) => (entry !== undefined && !entry.internal && entry.family === 'IPv4' ? [entry.address] : []));

  const reachability = await Promise.all(
    external.map(
      (address) =>
        new Promise<{ address: string; reachable: boolean }>((resolve) => {
          const socket = connect({ port, host: address, timeout: 2000 });
          socket.on('connect', () => { socket.destroy(); resolve({ address, reachable: true }); });
          socket.on('timeout', () => { socket.destroy(); resolve({ address, reachable: false }); });
          socket.on('error', () => resolve({ address, reachable: false }));
        }),
    ),
  );

  for (const { address, reachable } of reachability) {
    assert.equal(reachable, false, `the preview answered on ${address}, which is not loopback`);
  }
});

/**
 * The server stops when it is told to, in this process.
 *
 * The `astro preview` CLI daemonizes — measured, it printed `Preview server
 * already running at http://localhost:4321 (pid 26248)` on a second invocation
 * and the first had outlived its parent shell. The API must not, or the
 * subcommand would leave a server the user cannot see holding a port, and this
 * suite would leak one per test.
 */
test('stopping the preview releases the port in this process', async () => {
  const server = await startPreview(served, 0, ROOT);
  const { port } = server;

  assert.match(statusOf(await rawRequest(port, '/')), /200/, 'the server never served, so stopping proves nothing');
  await server.stop();

  const afterStop = await new Promise<string>((resolve) => {
    const socket = connect({ port, host: '127.0.0.1', timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve('STILL LISTENING'); });
    socket.on('timeout', () => { socket.destroy(); resolve('TIMEOUT'); });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'ERROR'));
  });

  assert.equal(afterStop, 'ECONNREFUSED', 'the port still answers after stop(), so the server outlived the call');
});

/**
 * The binary dispatches `preview`, and its help names it.
 *
 * This is the gate for the failure mode the ticket names: three tickets in a row
 * shipped a unit nothing called from the shipped path. It runs the real binary
 * as a user would, from a directory that is not this repository.
 *
 * The refusal is what is measured rather than a served page, because a
 * successful preview does not exit — so a test that started one would have to
 * kill it, and killing a process is not evidence about which code path it took.
 * A `preview` that reached `parsePreviewArguments` and `resolveArtifactDirectory`
 * is a `preview` the dispatch found.
 */
test.concurrent('the binary has a preview command and its help says so', async () => {
  const elsewhere = temporary();
  const [help, unknown, noBuild] = await Promise.all(
    // Cold: the dispatch and the exit status of the real process are the subject.
    [['--help'], ['zzqnotacommand'], ['preview']].map((args) => runAncAsync(elsewhere, args, { cold: true })),
  );
  assert.equal(help!.status, 0, `--help failed:\n${help!.stderr}`);
  assert.match(help!.stdout, /\banc preview \[options\]/, 'the usage text does not name the preview command');
  assert.match(help!.stdout, /--dist/, 'the usage text does not name --dist');
  assert.match(help!.stdout, /--port/, 'the usage text does not name --port');

  // The control: an unrecognised command is refused with a usage dump.
  assert.equal(unknown!.status, 1, 'an unrecognised command did not fail');
  assert.match(unknown!.stderr, /unrecognised command/, 'the control did not take the unrecognised path');

  // `preview` with no build must fail as *preview*, naming the build.
  assert.equal(noBuild!.status, 1, 'preview without a build did not fail');
  assert.doesNotMatch(noBuild!.stderr, /unrecognised command/, 'preview was not dispatched');
  assert.match(noBuild!.stderr, /preview directory not found/, 'preview did not report a missing build');

  // And it opens no report, so nothing announces a corpus this run never read.
  //
  // Matched on `content:` and `report:`, which are the two line prefixes
  // `announce` prints, rather than on `discovered`. Measured: a mutation that
  // opened a report inside `preview` printed `content: discovery did not
  // finish` — the aborted-run literal, which contains no such word — so the
  // narrower assertion stayed green while a preview announced a build report
  // for a corpus it never read.
  assert.doesNotMatch(noBuild!.stdout, /^content:/m, 'preview announced a build report summary');
  assert.doesNotMatch(noBuild!.stdout, /^report:/m, 'preview pointed at a build report');
});

/**
 * A running preview prints two lines and nothing else.
 *
 * The stream a workflow log inherits, and the rule the whole binary is built
 * around: nothing on it may be a string this tool did not compose. Measured
 * before `vite: { logLevel: 'silent' }` went in — `preview --port <held>` printed
 * `Port <held> is in use, trying another one...` from Vite's own logger, ahead
 * of this module's line, echoing the argv token `parsePreviewArguments` refuses
 * to echo. `logLevel: 'silent'` silences Astro's logger, and the preview server
 * is a Vite server logging through a second one.
 *
 * Run on a *held* port deliberately: that is the branch the leak lives on, and a
 * free port never reaches it.
 */
test.concurrent('a running preview reports the port it bound and prints only the lines the binary composes', async () => {
  const blocker = createHttpServer((_request, response) => response.end('holding'));
  await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', () => done()));
  const taken = (blocker.address() as { port: number }).port;

  // An explicit `--dist`: the default is `<cwd>/dist`.
  const child = spawnAnc(temporary(), ['preview', '--dist', markedDirectory(), '--port', String(taken)]);
  const exited = new Promise((done) => child.once('close', done));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

  try {
    // Waited for, not slept through. A fixed 9 s sleep failed 2 runs in 6 —
    // spawning Node and paying Astro's cold start is not a bounded cost on a
    // machine running sixteen test workers, and the failure read as "the preview
    // never announced a URL", which blames the property for the clock. This
    // resolves the moment the second line lands and gives the whole budget to a
    // command that is genuinely stuck.
    //
    // Then one further beat, because the *leak* would arrive before the announce
    // — Vite logs the port-in-use line ahead of it — so waiting for the announce
    // is already sufficient to have captured it. The extra pause is only so a
    // late writer on either stream is not missed.
    await new Promise<void>((done, fail) => {
      // **25 s was the inner bound and it is what actually failed**, not the
      // outer one: run 2 of three full runs reported `the preview never
      // announced a URL in 25 s` with an empty stdout, on a gate that passed
      // alone at 23.8 s. That is the whole margin — the idle cost *is* the
      // budget, so any contention at all crosses it.
      //
      // Measured: 23.8 s alone, 19.7 s / 25.2 s / 21.3 s across three full runs.
      // The cost is spawning Node and paying Astro's cold start twice over —
      // once for the module graph, once for `preview()` — while fifteen other
      // workers compete, and `startPreview` in the shared `beforeAll` measures
      // the same thing at 35-86 s.
      //
      // 90 s is ~3.6x the observed maximum, under a 150 s outer that keeps the
      // inner bound the one that fires. This resolves the moment the second line
      // lands, so the budget is paid only by a command that is genuinely stuck.
      const budget = setTimeout(() => fail(new Error(`the preview never announced a URL in 90 s: ${stdout}`)), 90_000);
      const check = (): void => {
        if (!/press Ctrl-C to stop/.test(stdout)) return;
        clearTimeout(budget);
        setTimeout(done, 500);
      };
      child.stdout.on('data', check);
      check();
    });

    // The control: the command really got as far as serving, so the silence
    // below is a silent success rather than a command that died before logging.
    assert.match(stdout, /^preview: http:\/\/localhost:\d+\/$/m, 'the preview never announced a URL');

    // And the port it announced is not the held one, which is what puts this run
    // on the branch that used to leak.
    const announced = Number(/localhost:(\d+)/.exec(stdout)?.[1]);
    assert.notEqual(announced, taken, 'the port was not actually taken, so the leaking branch never ran');

    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.deepEqual(
      lines,
      [`preview: http://localhost:${announced}/`, 'press Ctrl-C to stop'],
      'the preview printed a line the binary did not compose',
    );
    assert.equal(stderr.trim(), '', 'the preview wrote to stderr');
    // `preview()` moves off a taken port: the printed one must be the serving one.
    assert.match(statusOf(await rawRequest(announced, '/')), /200/, 'the reported port is not the one serving');
  } finally {
    child.kill('SIGTERM');
    await exited;
    await new Promise<void>((done) => blocker.close(() => done()));
  }
  // 150 s, so the inner 90 s wait above is the bound that fires and reports what
  // was stuck. 40 s was below its own inner wait plus the 500 ms settle, which
  // is the shape `vitest.config.ts` and the across-processes gate in
  // `tests/math-and-diagrams.test.ts` both record: a gate whose outer clock can
  // beat its inner one cannot fail with its own message.
}, 150_000);

/**
 * The preview subcommand's own flags are refused by its own parser.
 *
 * `--content` belongs to `build`; a combined table would accept it here and
 * silently ignore it.
 */
test.concurrent('preview refuses build flags, through the binary', async () => {
  const probe = await runAncAsync(markedDirectory(), ['preview', '--content', 'notes']);
  assert.equal(probe.status, 1, '`preview --content` was accepted');
  assert.match(probe.stderr, /unrecognised option for preview/, 'the refusal did not come from the preview parser');
});
