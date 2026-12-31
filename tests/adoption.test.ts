/**
 * Adoption gates for `anc init` and the GitHub composite Action (`action.yml`).
 * `action.yml` being absent from the tarball is in `tests/build-tarball.test.ts`.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { CONFIG_TEMPLATE, initialise, parseInitArguments } from '../scripts/init-repository.ts';
import { CONFIG_FILENAME, DEFAULTS, parseConfig } from '../scripts/load-config.ts';
import { SEEDED_ENTRIES, SEEDED_HEADER } from '../scripts/seed-gitignore.ts';
import { buildCached, buildOutput } from './support/build-cache.ts';
import { CONFIGURED_SITE, EXCLUDED_TOKEN } from './support/build-foreign.ts';
import { expectBuildFailure, ROOT, runAncAsync } from './support/cli.ts';
import { carries, filesUnder, readPublishedText } from './support/fs-tree.ts';
import { git, gitEnv, gitResult, initRepo } from './support/git.ts';
import { useScratch, writeText } from './support/scratch.ts';

const ACTION = readFileSync(join(ROOT, 'action.yml'), 'utf8');

// File scope: the spawning tests run concurrently, so none may clean up after another.
const scratch = useScratch('tk32-', 'all');

const cli = (cwd: string, ...args: string[]) => runAncAsync(cwd, args, { env: gitEnv() });

/** A fresh repository holding one note. */
function notesRepository(note = 'alpha.md'): string {
  const root = scratch();
  initRepo(root);
  writeText(root, note, '# Alpha\n\nProse.\n');
  return root;
}

const read = (root: string, file: string): string => readFileSync(join(root, file), 'utf8');

/** `bash` on Windows may resolve to WSL; take the one that ships with git. */
function bashExecutable(): string {
  if (process.platform !== 'win32') return 'bash';
  const execPath = git(ROOT, '--exec-path').trim();
  const bundled = join(execPath, '..', '..', '..', 'bin', 'bash.exe');
  return existsSync(bundled) ? bundled : 'bash';
}

function runBodies(): string[] {
  const doc = parseYaml(ACTION) as { runs?: { steps?: { run?: unknown }[] } };
  return (doc.runs?.steps ?? []).map((s) => s.run).filter((r): r is string => typeof r === 'string');
}

const packageManifest = (): { name: string; version: string; bin: Record<string, string> } =>
  JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    bin: Record<string, string>;
  };

// --- `init` --------------------------------------------------------------------

test.concurrent('init seeds the ignore rules and the config, through the shipped binary', async () => {
  const root = notesRepository();
  const run = await cli(root, 'init');
  assert.equal(run.status, 0, `init failed:\n${run.output}`);

  const ignore = read(root, '.gitignore');
  for (const entry of SEEDED_ENTRIES) assert.ok(ignore.includes(entry), `missing ${entry}`);
  assert.ok(existsSync(join(root, CONFIG_FILENAME)));

  writeText(root, 'dist/index.html', '<html></html>');
  assert.equal(gitResult(root, ['check-ignore', '-q', '--', 'dist/index.html']).status, 0);
});

test.concurrent('init is safe to run twice, and says what it left alone', async () => {
  const root = notesRepository();
  assert.equal((await cli(root, 'init')).status, 0);
  const before = [read(root, '.gitignore'), read(root, CONFIG_FILENAME)];

  const second = await cli(root, 'init');
  assert.equal(second.status, 0, second.output);
  assert.deepEqual([read(root, '.gitignore'), read(root, CONFIG_FILENAME)], before);
  assert.match(second.output, /already ignored/);
  assert.match(second.output, /already present/);
});

test('init is safe to run twice before git init', () => {
  const root = scratch();
  writeText(root, '.git', 'not a gitdir\n');

  initialise(root);
  const first = read(root, '.gitignore');
  for (const entry of SEEDED_ENTRIES) assert.ok(first.includes(entry));

  initialise(root);
  assert.equal(read(root, '.gitignore'), first);
  assert.equal(first.split(SEEDED_HEADER).length - 1, 1);
});

test('init never overwrites a config the user wrote', () => {
  const root = notesRepository();
  const mine = 'title: Field Notes\nexclude:\n  - "drafts/**"\n';
  writeText(root, CONFIG_FILENAME, mine);
  initialise(root);
  assert.equal(read(root, CONFIG_FILENAME), mine);
});

test('init refuses a config path that is not a file', () => {
  const root = notesRepository();
  mkdirSync(join(root, CONFIG_FILENAME), { recursive: true });
  assert.match(expectBuildFailure(() => initialise(root)).message, /is not a file/);
});

test.concurrent('init refuses a content directory that does not exist, and writes nothing', async () => {
  const root = notesRepository();
  const run = await cli(root, 'init', '--content', 'notes-that-are-not-here');
  assert.equal(run.status, 1);
  assert.match(run.output, /content directory not found/);
  for (const name of ['notes-that-are-not-here', '.gitignore', CONFIG_FILENAME]) {
    assert.ok(!existsSync(join(root, name)), `${name} was created`);
  }
});

test('the config init writes changes nothing about the build, and takes an exclusion', () => {
  const parsed = parseConfig(CONFIG_TEMPLATE);
  assert.deepEqual(parsed, {
    title: DEFAULTS.title,
    origin: DEFAULTS.origin,
    exclude: [],
    language: DEFAULTS.language,
    theme: DEFAULTS.theme,
    media: DEFAULTS.media,
    map: DEFAULTS.map,
    llms: DEFAULTS.llms,
  });
  assert.deepEqual(parsed, parseConfig(''));
  assert.deepEqual([...parseConfig(`${CONFIG_TEMPLATE}\nexclude:\n  - "drafts/**"\n`).exclude], ['drafts/**']);
});

test('the seeded template names every key the loader accepts', () => {
  const { message } = expectBuildFailure(() => parseConfig('definitely-not-a-key: 1\n'), 'accepted unknown key');
  const listed = (/The keys are (.+)$/m.exec(message)?.[1] ?? '').split(', ').filter(Boolean);
  assert.ok(listed.length > 0);
  for (const key of listed) {
    assert.match(CONFIG_TEMPLATE, new RegExp(`^# ${key}:`, 'm'), `template omits "${key}"`);
  }
});

test.concurrent('init writes into the --content directory and ignores the build output there', async () => {
  const root = notesRepository('notes/alpha.md');
  assert.equal((await cli(root, 'init', '--content', 'notes')).status, 0);
  assert.ok(existsSync(join(root, 'notes', CONFIG_FILENAME)));

  for (const output of ['notes/dist/index.html', 'dist/index.html']) writeText(root, output, '<html></html>');
  git(root, 'add', '-A');
  assert.deepEqual(
    git(root, 'ls-files').split('\n').filter(Boolean).sort(),
    ['.gitignore', 'notes/alpha.md', `notes/${CONFIG_FILENAME}`].sort(),
  );
});

/** The end of the chain `init` starts: `<content>/publish.config.yaml` is what the build reads. */
test('a configured exclusion withholds the file from the built site, end to end', async () => {
  const dist = await buildCached(CONFIGURED_SITE);
  assert.match(buildOutput(dist), /content: 4 discovered, 2 published, 2 dropped/);
  assert.deepEqual(readdirSync(join(dist, 'notes')).sort(), ['alpha', 'beta']);

  const files = filesUnder(dist).map((name) => join(dist, name));
  assert.deepEqual(
    files.filter((file) => carries(file, EXCLUDED_TOKEN)),
    [],
    'the excluded note reached the published site',
  );
  // The control: the same read reaches text that exists only once inflated.
  const published = 'The second note';
  assert.ok(
    files.some((file) => !readFileSync(file, 'utf8').includes(published) && readPublishedText(file).includes(published)),
    'decompression did not reach the search index',
  );
}, 300_000);

test.concurrent("init prints no path and no filename from the user's repository", async () => {
  const output = async (note: string): Promise<string> => {
    const root = notesRepository(note);
    const result = await cli(root, 'init');
    assert.equal(result.status, 0, result.output);
    assert.ok(!result.output.includes(root), 'init printed cwd path');
    return result.output;
  };
  const [plain, named] = await Promise.all(['alpha.md', 'clients-acme-2026-renewal.md'].map(output));
  assert.equal(plain, named);
});

test.concurrent('--help names init; --version and -v print the manifest version', async () => {
  const { version } = packageManifest();
  assert.match(version, /^\d+\.\d+\.\d+/);
  for (const flag of ['--version', '-v']) {
    const run = await cli(ROOT, flag);
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), version);
  }
  const help = await cli(ROOT, '--help');
  assert.equal(help.status, 0);
  assert.match(help.output, /\banc init \[options\]/);
  assert.match(help.output, /--version, -v/);
});

test.concurrent('init refuses an unrecognised option without echoing it', async () => {
  const run = await cli(notesRepository(), 'init', '--clients-acme-2026-renewal');
  assert.equal(run.status, 1);
  assert.ok(!run.output.includes('clients-acme-2026-renewal'));
  const { message } = expectBuildFailure(() => parseInitArguments(['--clients-acme-2026-renewal']));
  assert.ok(!message.includes('clients-acme'));
});

test("nothing init writes into a user's repository names this project", () => {
  const manifest = packageManifest();
  const own = manifest.name.replace(/^@[^/]+\//, '');
  const ownPattern = new RegExp(own, 'i');
  assert.match(`a line mentioning ${own} here`, ownPattern);
  for (const [what, text] of [['.gitignore header', SEEDED_HEADER], ['config template', CONFIG_TEMPLATE]] as const) {
    assert.ok(!text.includes(manifest.name), `${what} carries package name`);
    assert.doesNotMatch(text, ownPattern, `${what} carries project name`);
  }
});

// --- `action.yml`, read as data -----------------------------------------------

test('every run step in the action is readable by these gates', () => {
  const mentions = ACTION.split('\n').filter(
    (line) => !line.trimStart().startsWith('#') && /(?:^|[\s{,])run:/.test(line),
  ).length;
  assert.ok(mentions > 0);
  assert.equal(runBodies().length, mentions);
});

test('the action is a composite action with no triggers of its own', () => {
  assert.match(ACTION, /^runs:$/m);
  assert.match(ACTION, /^\s+using: composite$/m);
  assert.doesNotMatch(ACTION, /^on:/m);
  assert.match(ACTION, /^name: \S/m);
  assert.match(ACTION, /^description: /m);
  assert.doesNotMatch(ACTION, /\r/);
  assert.doesNotMatch(ACTION, /^[ ]*\t/m);
});

test('the action deploys nothing and commits nothing', () => {
  const body = runBodies().join('\n');
  for (const pattern of [/git\s+push/, /git\s+commit/, /git\s+add/, /deploy-pages/, /upload-pages-artifact/, /wrangler/]) {
    assert.doesNotMatch(body, pattern);
  }
  assert.doesNotMatch(ACTION, /^\s+-\s+uses:/m);
});

test('the action passes user input as data, never interpolated into a script', () => {
  for (const body of runBodies()) {
    assert.equal(/\$\{\{\s*(?:inputs|github\.event|env)\./.exec(body), null);
  }
  assert.ok(runBodies().some((body) => body.includes('build --content')));
  assert.match(ACTION, /env:\n(\s+)\w[\w-]*: \$\{\{ inputs\.content-dir \}\}/);
});

test('the action declares an input for every argument it passes', () => {
  const block = /^inputs:\n((?:[ \t].*\n|\n)*)/m.exec(ACTION)?.[1] ?? '';
  const declared = [...block.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map(([, name]) => name!);
  assert.ok(declared.length > 0);
  const env = new Map(
    [...ACTION.matchAll(/(\w[\w-]*): \$\{\{ inputs\.([a-z-]+) \}\}/g)].map(([, v, input]) => [input!, v!]),
  );
  const body = runBodies().join('\n');
  for (const input of declared) {
    const variable = env.get(input);
    assert.ok(variable && body.includes(`$${variable}`), `unused input "${input}"`);
  }
});

test('the action always qualifies a reviewed release and exposes no bypass input', () => {
  const build = runBodies().find((body) => body.includes('build --content'));
  assert.ok(build);
  assert.match(build, /(?:^|\s)--release(?:\s|$)/);
  const doc = parseYaml(ACTION) as { inputs?: Record<string, unknown> };
  assert.deepEqual(Object.keys(doc.inputs ?? {}).sort(), ['content-dir', 'media-provider', 'out-dir']);
});

test('the media-provider input is a closed set that fails invalid values loudly', () => {
  const doc = parseYaml(ACTION) as { inputs?: Record<string, { default?: unknown }> };
  assert.equal(doc.inputs?.['media-provider']?.default, '');
  assert.match(ACTION, /PUBLISH_MEDIA_PROVIDER: \$\{\{ inputs\.media-provider \}\}/);

  const build = runBodies().find((body) => body.includes('build --content'));
  assert.ok(build);
  const start = build.indexOf('case "$PUBLISH_MEDIA_PROVIDER"');
  const end = build.indexOf('esac', start);
  assert.ok(start >= 0 && end > start);
  const validation = build.slice(start, end + 'esac'.length);
  assert.match(validation, /r2\|s3\)/);
  assert.match(validation, /exit 1/);
  assert.doesNotMatch(validation.slice(validation.indexOf('*)')), /\$\{?PUBLISH_MEDIA_PROVIDER/);

  // One shell, one subshell per value: the validation block `exit`s.
  const values = ['', 'r2', 's3', 's3; echo do-not-print'];
  const probe = spawnSync(
    bashExecutable(),
    [
      '-c',
      `for PUBLISH_MEDIA_PROVIDER in "$@"; do ( ${validation}\n` +
        `printf 'count=%s args=%s\\n' "\${#media_args[@]}" "\${media_args[*]}" ) 2>&1; echo "status=$?"; echo ===; done`,
      'probe',
      ...values,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const [absent, r2, s3, invalid] = probe.stdout.split('===\n');

  assert.match(absent!, /status=0/, `an empty media-provider failed:\n${absent}`);
  assert.match(absent!, /count=0/, 'an empty media-provider still passed --media');
  for (const [provider, output] of [['r2', r2!], ['s3', s3!]] as const) {
    assert.match(output, /status=0/, `media-provider ${provider} failed:\n${output}`);
    assert.ok(output.includes(`count=2 args=--media ${provider}`), `media-provider ${provider}: ${output}`);
  }
  assert.match(invalid!, /status=1/, 'an unsupported media-provider did not fail the step');
  assert.match(invalid!, /media-provider must be empty, r2, or s3/);
  assert.ok(!invalid!.includes('do-not-print'), 'the refusal echoed the invalid value');
});

test('the action refuses a shallow clone', () => {
  const bodies = runBodies();
  const guard = bodies.find((body) => body.includes('is-shallow-repository'));
  assert.ok(guard);
  assert.match(guard, /exit 1/);
  assert.match(guard, /fetch-depth: 0/);
  assert.equal(bodies[0], guard);
});

test("the action prints nothing derived from the user's repository", () => {
  const allowed = [
    '$PUBLISH_CONTENT_DIR', '$PUBLISH_OUT_DIR', '$PUBLISH_MEDIA_PROVIDER',
    '${media_args}', '$GITHUB_ACTION_PATH', '$PNPM_SPEC', '$entry',
    '$(git rev-parse --is-shallow-repository)',
    "$(node -p 'const m=require(process.env.GITHUB_ACTION_PATH+\"/package.json\"); Object.values(m.bin)[0]')",
  ];
  for (const body of runBodies()) {
    for (const line of body.split('\n')) {
      if (line.trimStart().startsWith('#')) continue;
      for (const [expansion] of line.matchAll(/\$\((?:[^)]*)\)|`[^`]*`|\$\{?\w+\}?/g)) {
        assert.ok(allowed.some((p) => p.startsWith(expansion)), `disallowed expansion ${expansion} in "${line.trim()}"`);
      }
    }
  }
  assert.ok([...runBodies().join('\n').matchAll(/\$\((?:[^)]*)\)|`[^`]*`|\$\{?\w+\}?/g)].length > 0);
  const version = runBodies().find((body) => body.includes('engines.node'));
  assert.ok(version);
  assert.doesNotMatch(version, /console\.error\([^)]*(?:GITHUB_WORKSPACE|process\.cwd|__dirname|GITHUB_ACTION_PATH)/);
});

test('the action resolves the generator from its own checkout', () => {
  const build = runBodies().find((body) => body.includes('build --content'));
  assert.ok(build);
  assert.match(build, /\$GITHUB_ACTION_PATH/);
  assert.match(build, /package\.json/);
  const entry = Object.values(packageManifest().bin)[0];
  assert.ok(entry && existsSync(join(ROOT, entry)));
});

test('the action names the package nowhere, so a rename is one edit', () => {
  const manifest = packageManifest();
  const own = manifest.name.replace(/^@[^/]+\//, '');
  assert.ok(manifest.name.length > 0 && !ACTION.includes(manifest.name));
  assert.match(`a line mentioning ${own}`, new RegExp(own, 'i'));
  assert.doesNotMatch(ACTION, new RegExp(own, 'i'));
});
