/**
 * Adoption gates for `anc init` and the GitHub composite Action (`action.yml`).
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { CONFIG_TEMPLATE, parseInitArguments } from '../scripts/init-repository.ts';
import { CONFIG_FILENAME, DEFAULTS, parseConfig } from '../scripts/load-config.ts';
import { SEEDED_ENTRIES, SEEDED_HEADER } from '../scripts/seed-gitignore.ts';
import { compilePackage } from '../scripts/compile-package.ts';
import { withScratchSync, writeText } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BINARY = join(ROOT, 'bin', 'anc.mjs');
const ACTION = readFileSync(join(ROOT, 'action.yml'), 'utf8');

function cli(cwd: string, ...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [BINARY, ...args], { cwd, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function git(cwd: string, ...args: string[]): { status: number; stdout: string } {
  const result = spawnSync('git', ['-c', 'core.excludesFile=', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  return { status: result.status ?? 1, stdout: result.stdout };
}

function filesUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(root, entry.name)) : [join(root, entry.name)],
  );
}

function notesRepository(directory: string): void {
  git(directory, 'init', '-q', '.');
  writeText(directory, 'alpha.md', '# Alpha\n\nProse.\n');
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

// --- `init`, through the binary -----------------------------------------------

test('init seeds the ignore rules and the config, through the shipped binary', () => {
  withScratchSync('tk32-init-', (root) => {
    notesRepository(root);
    const run = cli(root, 'init');
    assert.equal(run.status, 0, `init failed:\n${run.output}`);

    const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
    for (const entry of SEEDED_ENTRIES) assert.ok(ignore.includes(entry), `missing ${entry}`);
    assert.ok(existsSync(join(root, CONFIG_FILENAME)));

    writeText(root, 'dist/index.html', '<html></html>');
    assert.equal(git(root, 'check-ignore', '-q', '--', 'dist/index.html').status, 0);
  });
});

test('init is safe to run twice', () => {
  withScratchSync('tk32-twice-', (root) => {
    notesRepository(root);
    assert.equal(cli(root, 'init').status, 0);
    const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
    const config = readFileSync(join(root, CONFIG_FILENAME), 'utf8');

    const second = cli(root, 'init');
    assert.equal(second.status, 0, second.output);
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), ignore);
    assert.equal(readFileSync(join(root, CONFIG_FILENAME), 'utf8'), config);
    assert.match(second.output, /already ignored/);
    assert.match(second.output, /already present/);
  });
});

test('init is safe to run twice before git init', () => {
  withScratchSync('tk32-norepo-', (root) => {
    writeText(root, '.git', 'not a gitdir\n');
    writeText(root, 'alpha.md', '# Alpha\n\nProse.\n');

    assert.equal(cli(root, 'init').status, 0);
    const first = readFileSync(join(root, '.gitignore'), 'utf8');
    for (const entry of SEEDED_ENTRIES) assert.ok(first.includes(entry));

    assert.equal(cli(root, 'init').status, 0);
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), first);
    assert.equal(first.split(SEEDED_HEADER).length - 1, 1);
  });
});

test('init never overwrites a config the user wrote', () => {
  withScratchSync('tk32-keep-', (root) => {
    notesRepository(root);
    const mine = 'title: Field Notes\nexclude:\n  - "drafts/**"\n';
    writeText(root, CONFIG_FILENAME, mine);
    assert.equal(cli(root, 'init').status, 0);
    assert.equal(readFileSync(join(root, CONFIG_FILENAME), 'utf8'), mine);
  });
});

test('init refuses a config path that is not a file', () => {
  withScratchSync('tk32-notafile-', (root) => {
    notesRepository(root);
    mkdirSync(join(root, CONFIG_FILENAME), { recursive: true });
    const run = cli(root, 'init');
    assert.equal(run.status, 1);
    assert.match(run.output, /is not a file/);
  });
});

test('the config init writes changes nothing about the build', () => {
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
});

test('the seeded template names every key the loader accepts', () => {
  let listed: string[] = [];
  try {
    parseConfig('definitely-not-a-key: 1\n');
    assert.fail('accepted unknown key');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    listed = (/The keys are (.+)$/m.exec(message)?.[1] ?? '').split(', ').filter(Boolean);
  }
  assert.ok(listed.length > 0);
  for (const key of listed) {
    assert.match(CONFIG_TEMPLATE, new RegExp(`^# ${key}:`, 'm'), `template omits "${key}"`);
  }
});

test('init refuses a content directory that does not exist, and says which', () => {
  withScratchSync('tk32-missing-', (root) => {
    notesRepository(root);
    const run = cli(root, 'init', '--content', 'notes-that-are-not-here');
    assert.equal(run.status, 1);
    assert.match(run.output, /content directory not found/);
    assert.ok(!existsSync(join(root, 'notes-that-are-not-here')));
    assert.ok(!existsSync(join(root, '.gitignore')));
    assert.ok(!existsSync(join(root, CONFIG_FILENAME)));
  });
});

test('init writes the config where a build with the same flags will read it', () => {
  withScratchSync('tk32-where-', (root) => {
    git(root, 'init', '-q', '.');
    writeText(root, 'notes/alpha.md', '# Alpha\n\nProse.\n');
    assert.equal(cli(root, 'init', '--content', 'notes').status, 0);
    assert.ok(existsSync(join(root, 'notes', CONFIG_FILENAME)));

    writeText(root, 'notes/drafts/secret.md', '# Secret\n\nzqxwithheld\n');
    writeFileSync(
      join(root, 'notes', CONFIG_FILENAME),
      `${readFileSync(join(root, 'notes', CONFIG_FILENAME), 'utf8')}\nexclude:\n  - "drafts/**"\n`,
      'utf8',
    );
    const build = cli(root, 'build', '--content', 'notes', '--out', 'dist');
    assert.equal(build.status, 0, build.output);
    assert.ok(readFileSync(join(root, 'notes', 'drafts', 'secret.md'), 'utf8').includes('zqxwithheld'));
    const leaked = filesUnder(join(root, 'dist')).filter((f) => readFileSync(f, 'utf8').includes('zqxwithheld'));
    assert.deepEqual(leaked, []);
  });
}, 120_000);

test('init covers the build output of a --content subdirectory', () => {
  withScratchSync('tk32-nested-', (root) => {
    git(root, 'init', '-q', '.');
    writeText(root, 'notes/alpha.md', '# Alpha\n\nProse.\n');
    assert.equal(cli(root, 'init', '--content', 'notes').status, 0);
    const build = cli(root, 'build', '--content', 'notes', '--out', 'notes/dist');
    assert.equal(build.status, 0, build.output);
    assert.ok(filesUnder(join(root, 'notes', 'dist')).length > 10);

    git(root, 'add', '-A');
    assert.deepEqual(
      git(root, 'ls-files').stdout.split('\n').filter(Boolean).sort(),
      ['.gitignore', 'notes/alpha.md', `notes/${CONFIG_FILENAME}`].sort(),
    );
  });
}, 120_000);

test("init prints no path and no filename from the user's repository", () => {
  const run = (label: string, note: string): string =>
    withScratchSync(`tk32-say-${label}-`, (root) => {
      git(root, 'init', '-q', '.');
      writeText(root, note, '# A\n\nProse.\n');
      const result = cli(root, 'init');
      assert.equal(result.status, 0, result.output);
      assert.ok(!result.output.includes(root), 'init printed cwd path');
      return result.output;
    });
  assert.equal(run('one', 'alpha.md'), run('two', 'clients-acme-2026-renewal.md'));
});

test('init is named by the usage text', () => {
  const help = cli(ROOT, '--help');
  assert.equal(help.status, 0);
  assert.match(help.output, /\banc init \[options\]/);
});

test('--version and -v print the manifest version and succeed', () => {
  const { version } = packageManifest();
  assert.match(version, /^\d+\.\d+\.\d+/);
  for (const flag of ['--version', '-v']) {
    const run = cli(ROOT, flag);
    assert.equal(run.status, 0);
    assert.equal(run.output.trim(), version);
  }
  assert.match(cli(ROOT, '--help').output, /--version, -v/);
});

test('init refuses an unrecognised option without echoing it', () => {
  withScratchSync('tk32-argv-', (root) => {
    notesRepository(root);
    const run = cli(root, 'init', '--clients-acme-2026-renewal');
    assert.equal(run.status, 1);
    assert.ok(!run.output.includes('clients-acme-2026-renewal'));
  });
  assert.throws(
    () => parseInitArguments(['--clients-acme-2026-renewal']),
    (error: unknown) => error instanceof Error && !error.message.includes('clients-acme'),
  );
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

  const run = (value: string) =>
    spawnSync(
      'bash',
      ['-c', `${validation}\nprintf 'count=%s\\n' "\${#media_args[@]}"\nprintf 'args=%s\\n' "\${media_args[*]}"`],
      { encoding: 'utf8', env: { ...process.env, PUBLISH_MEDIA_PROVIDER: value } },
    );

  const absent = run('');
  assert.equal(absent.status, 0, `an empty media-provider failed:\n${absent.stderr}`);
  assert.match(absent.stdout, /count=0/, 'an empty media-provider still passed --media');
  for (const provider of ['r2', 's3']) {
    const accepted = run(provider);
    assert.equal(accepted.status, 0, `media-provider ${provider} failed:\n${accepted.stderr}`);
    assert.match(accepted.stdout, /count=2/, `media-provider ${provider} did not pass --media and its value`);
    assert.ok(accepted.stdout.includes(`args=--media ${provider}`), `media-provider ${provider} passed the wrong arguments`);
  }
  const invalid = run('s3; echo do-not-print');
  assert.equal(invalid.status, 1, 'an unsupported media-provider did not fail the step');
  assert.match(invalid.stderr, /media-provider must be empty, r2, or s3/);
  assert.ok(!`${invalid.stdout}${invalid.stderr}`.includes('do-not-print'), 'the refusal echoed the invalid value');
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

test('action.yml is in no tarball this package produces', () => {
  withScratchSync('tk32-pack-', (staged) => {
    compilePackage(staged);
    const packed = filesUnder(staged).map((file) => file.slice(staged.length + 1).replaceAll('\\', '/'));
    assert.ok(packed.length > 0 && packed.includes('package.json'));
    assert.deepEqual(packed.filter((file) => file.endsWith('action.yml')), []);
  });
});
