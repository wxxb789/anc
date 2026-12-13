/**
 * Corpus discovery, exclusion patterns, symlinks, cross-platform walk parity,
 * manifest import hygiene, artifact edge omission, and lazy codec loading.
 */

import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { exclusionOptions, loadConfig } from '../scripts/load-config.ts';
import { discover, resolveCorpusLinks, writeArtifact } from '../scripts/markdown-to-artifact.ts';
import { BuildFailure } from '../scripts/write-report.ts';
import { withScratch, writeText, writeTree } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const CORPUS: Readonly<Record<string, string>> = {
  'README.md': '# The repository\n\nBadge, install steps, and a workflow snippet.\n',
  LICENSE: 'MIT License\n\nCopyright.\n',
  'root.md': '# Root\n\nA [markdown link](notes/alpha.md) and an ![image](notes/diagram.png).\n',
  'notes/alpha.md': '# Notes alpha\n\nprose\n',
  'projects/alpha.md': '# Projects alpha\n\nprose\n',
  'projects/deep/buried.md': '# Buried\n\nprose\n',
  'notes/README.md': '# Notes index\n\nprose\n',
  'notes/diagram.png': 'not really a png\n',
  Makefile: 'all:\n\techo hi\n',
  '.obsidian/workspace.json': '{"main":{}}\n',
  '.obsidian/plugins/x/data.json': '{}\n',
  '.github/workflows/publish.yml': 'name: publish\n',
  'node_modules/pkg/index.js': 'module.exports = 1\n',
  '.gitignore': 'dist/\n',
};

async function expectBuildFailure(run: () => Promise<unknown>): Promise<BuildFailure> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof BuildFailure, `expected BuildFailure, got ${String(error)}`);
    return error;
  }
  return assert.fail('expected BuildFailure');
}

function linuxRunner(): ((script: string, corpus: string) => string) | undefined {
  if (process.platform !== 'win32') return undefined;
  const probe = spawnSync('wsl.exe', ['--', 'bash', '-lc', 'node --version'], { encoding: 'utf8' });
  if (probe.status !== 0 || !/^v\d/.test(probe.stdout.replace(/\0/g, '').trim())) return undefined;
  return (script, corpus) => {
    const result = spawnSync('wsl.exe', ['--', 'bash', '-lc', 'node -e "$TK26_SCRIPT"'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TK26_SCRIPT: script,
        WSLENV: 'TK26_SCRIPT:TK26_ROOT/p:TK26_CORPUS/p',
        TK26_ROOT: ROOT,
        TK26_CORPUS: corpus,
      },
    });
    return `${result.stdout}${result.stderr}`.replace(/\0/g, '');
  };
}

// --- Discovery & exclusion patterns -------------------------------------------

test('the repository example remains a valid two-note publication', async () => {
  const root = join(ROOT, 'example');
  const found = await discover(root, exclusionOptions(loadConfig(root)));
  const findings = await resolveCorpusLinks(found);

  assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['feature-showcase', 'start-here']);
  assert.deepEqual(found.counts, { discovered: 6, published: 2, dropped: 4 });
  assert.deepEqual(
    [...found.dropped].sort((a, b) => (a.path < b.path ? -1 : 1)),
    [
      { path: 'README.md', reason: 'repository-readme' },
      { path: 'drafts/glob-excluded.md', reason: 'excluded-by-pattern' },
      { path: 'publish.config.yaml', reason: 'not-markdown' },
      { path: 'withheld/frontmatter-note.md', reason: 'excluded-by-frontmatter' },
    ],
  );

  const bySlug = new Map(found.entries.map((e) => [e.slug, e]));
  assert.deepEqual(bySlug.get('start-here')?.outgoing, ['feature-showcase']);
  assert.deepEqual(bySlug.get('start-here')?.backlinks, ['feature-showcase']);
  assert.deepEqual(bySlug.get('feature-showcase')?.outgoing, ['start-here']);
  assert.deepEqual(bySlug.get('feature-showcase')?.backlinks, ['start-here']);
  assert.equal(findings.filter((f) => f.outcome === 'unpublished').length, 2);

  const published = found.entries.map((e) => e.markdown).join('\n');
  assert.match(published, /\[withheld\/frontmatter-note\]\(\/private\/\)/);
  assert.match(published, /\[drafts\/glob-excluded\]\(\/private\/\)/);
  assert.ok(!published.includes('frontmatter-withheld-body-sentinel-7421'));
  assert.ok(!published.includes('glob-excluded-body-sentinel-9137'));
});

test('a repository never written for this tool is discovered whole', async () => {
  await withScratch('tk26-real-', async (root) => {
    writeTree(root, CORPUS);
    const found = await discover(root);
    assert.deepEqual(
      found.entries.map((e) => e.slug).sort(),
      ['notes-alpha', 'notes-readme', 'projects-alpha', 'projects-deep-buried', 'root'],
    );
    assert.equal(found.counts.discovered, found.counts.published + found.counts.dropped);
    assert.deepEqual(found.counts, { discovered: 9, published: 5, dropped: 4 });
    assert.deepEqual(
      [...found.dropped].sort((a, b) => (a.path < b.path ? -1 : 1)),
      [
        { path: 'LICENSE', reason: 'not-markdown' },
        { path: 'Makefile', reason: 'not-markdown' },
        { path: 'README.md', reason: 'repository-readme' },
        { path: 'notes/diagram.png', reason: 'not-markdown' },
      ],
    );
    const mentioned = found.dropped.map((r) => r.path).join('\n');
    for (const ignored of ['.obsidian', '.github', 'node_modules', '.gitignore']) {
      assert.ok(!mentioned.includes(ignored), `${ignored} reached dropped list`);
    }
  });
});

test('a nested README is prose and the root README is not', async () => {
  await withScratch('tk26-readme-', async (root) => {
    writeTree(root, {
      'README.md': '# Repo\n\nbadge\n',
      'guides/README.md': '# Guides\n\nindex prose\n',
      'note.md': '# Note\n\nprose\n',
    });
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['guides-readme', 'note']);
    assert.deepEqual(found.dropped, [{ path: 'README.md', reason: 'repository-readme' }]);
  });
});

test('the root README is re-includable, as the plan says it is', async () => {
  await withScratch('tk26-reinclude-', async (root) => {
    writeTree(root, { 'README.md': '# The repository\n\nbadge\n', 'note.md': '# Note\n\nprose\n' });
    const found = await discover(root, { exclude: ['!README.md'], excludeSource: 'publish.config.ts' });
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['note', 'readme']);
    assert.deepEqual(found.dropped, []);
  });
});

test('reserved route slugs fail together with source paths only in private detail', async () => {
  await withScratch('reserved-slug-', async (root) => {
    writeTree(root, {
      'about.md': '# Reserved\n',
      'renamed.md': '---\nslug: search\n---\n\n# Reserved\n',
    });
    const failure = await expectBuildFailure(() => discover(root));
    assert.equal(failure.code, 'reserved-slug');
    assert.equal(failure.message, '2 published notes use reserved route slugs');
    for (const [path, slug] of [['about.md', 'about'], ['renamed.md', 'search']] as const) {
      assert.ok(failure.detail.includes(path) && failure.detail.includes(`slug "${slug}" is reserved`));
    }
  });
});

test('a user pattern matching nothing fails the build and names where it came from', async () => {
  await withScratch('tk26-zero-', async (root) => {
    writeTree(root, { 'drafts/one.md': '# One\n\nprose\n', 'keep.md': '# Keep\n\nprose\n' });
    const matched = await discover(root, { exclude: ['drafts/**'], excludeSource: 'publish.config.ts' });
    assert.deepEqual(matched.entries.map((e) => e.slug), ['keep']);
    assert.deepEqual(matched.dropped, [{ path: 'drafts/one.md', reason: 'excluded-by-pattern' }]);

    const failure = await expectBuildFailure(() =>
      discover(root, { exclude: ['draft/**'], excludeSource: 'publish.config.ts' }),
    );
    assert.equal(failure.code, 'exclusion-pattern-matched-nothing');
    assert.match(failure.message, /publish\.config\.ts/);
    assert.match(failure.message, /exclude\[0\]/);
    assert.ok(!failure.message.includes('draft/**'));
    assert.match(failure.detail, /draft\/\*\*/);

    await withScratch('tk26-structural-', async (bare) => {
      writeTree(bare, {
        'note.md': '# Note\n\nprose\n',
        '.obsidian/workspace.json': '{}\n',
        'node_modules/pkg/index.js': '1\n',
      });
      const quiet = await discover(bare, { exclude: ['*.md'], excludeSource: 'publish.config.ts' });
      assert.equal(quiet.counts.discovered, 1);
      assert.deepEqual(quiet.dropped, [{ path: 'note.md', reason: 'excluded-by-pattern' }]);
    });
  });
});

test('every discovered path is offered to every pattern, not only the Markdown', async () => {
  await withScratch('tk26-assets-', async (root) => {
    writeTree(root, { 'note.md': '# Note\n\nprose\n', 'assets/logo.png': 'x\n', 'assets/photo.jpg': 'y\n' });
    for (const pattern of ['assets/**', '**/*.png']) {
      const found = await discover(root, { exclude: [pattern], excludeSource: 'publish.config.ts' });
      assert.deepEqual(found.entries.map((e) => e.slug), ['note']);
      assert.deepEqual(
        [...found.dropped].sort((a, b) => (a.path < b.path ? -1 : 1)),
        [
          { path: 'assets/logo.png', reason: 'not-markdown' },
          { path: 'assets/photo.jpg', reason: 'not-markdown' },
        ],
      );
      assert.equal(found.counts.discovered, found.counts.published + found.counts.dropped);
    }
  });
});

test('an origin that is not a config filename never reaches the message', async () => {
  await withScratch('tk26-origin-', async (root) => {
    writeText(root, 'note.md', '# Note\n\nprose\n');
    for (const origin of [
      'zzq2026-layoffs', 'zzqsecret-client.md', 'zzqclients/acme/2026-renewal.md',
      'C:\\vault\\zzqsecret.md', 'the zzq list',
    ]) {
      const failure = await expectBuildFailure(() => discover(root, { exclude: ['draft/**'], excludeSource: origin }));
      assert.ok(!failure.message.includes('zzq'), failure.message);
    }
    const named = await expectBuildFailure(() =>
      discover(root, { exclude: ['draft/**'], excludeSource: 'publish.config.ts' }),
    );
    assert.match(named.message, /publish\.config\.ts/);
  });
});

test('a pattern shadowed by a later rule still counts as matched', async () => {
  await withScratch('tk26-shadow-', async (root) => {
    writeTree(root, { 'drafts/one.md': '# One\n\nprose\n', 'keep.md': '# Keep\n\nprose\n' });
    const found = await discover(root, {
      exclude: ['drafts/**', '!drafts/one.md'],
      excludeSource: 'publish.config.ts',
    });
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['drafts-one', 'keep']);
    assert.equal(found.counts.dropped, 0);
  });
});

test('a symlinked note is discovered rather than vanishing from both columns', async (context) => {
  await withScratch('tk26-symlink-', async (root) => {
    writeText(root, 'real.md', '# Real\n\nprose\n');
    try {
      symlinkSync('real.md', join(root, 'link.md'), 'file');
    } catch {
      context.skip(true, 'this host cannot create a symlink');
      return;
    }
    const found = await discover(root);
    assert.equal(found.counts.discovered, found.counts.published + found.counts.dropped);
    assert.equal(found.counts.discovered, 2);
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['link', 'real']);
  });
});

test('a symlink whose target leaves the content root is dropped unread', async (context) => {
  await withScratch('producer-symlink-escape-', async (workspace) => {
    const root = join(workspace, 'notes');
    writeTree(workspace, {
      'outside/secret.md': '# Secret\n\nCANARY-OUTSIDE\n',
      'notes/inside.md': '# Inside\n\nprose\n',
      'notes/real.md': '# Real\n\nprose\n',
    });
    try {
      symlinkSync(join(workspace, 'outside', 'secret.md'), join(root, 'escape.md'), 'file');
      symlinkSync('real.md', join(root, 'kept.md'), 'file');
    } catch {
      context.skip(true, 'this host cannot create a symlink');
      return;
    }
    const found = await discover(root);
    assert.deepEqual(found.entries.map((e) => e.slug).sort(), ['inside', 'kept', 'real']);
    assert.deepEqual(found.dropped, [{ path: 'escape.md', reason: 'link-outside-content' }]);
    assert.equal(found.counts.discovered, found.counts.published + found.counts.dropped);
    assert.ok(!JSON.stringify(found.entries).includes('CANARY-OUTSIDE'));
  });
});

// --- Cross-platform, ordering, & module hygiene -------------------------------

test('the same repository publishes the same set on Windows and Linux', async (context) => {
  const linux = linuxRunner();
  if (linux === undefined) {
    context.skip(true, 'no second platform to compare against on this host');
    return;
  }
  await withScratch('tk26-platform-', async (root) => {
    writeTree(root, {
      ...CORPUS,
      'guides/CaseNote.md': '# Case\n\nprose\n',
      'guides/upper.MD': '# Upper extension\n\nprose\n',
    });
    const here = await discover(root);
    const mine = {
      published: here.entries.map((e) => e.slug).sort(),
      dropped: here.dropped.map((r) => `${r.path}:${r.reason}`).sort(),
      counts: here.counts,
    };

    const script =
      `const {pathToFileURL}=require('node:url');const {join}=require('node:path');` +
      `import(pathToFileURL(join(process.env.TK26_ROOT,'scripts','markdown-to-artifact.ts')).href)` +
      `.then(async (m) => {const d = await m.discover(process.env.TK26_CORPUS);` +
      `console.log(JSON.stringify({published: d.entries.map((e) => e.slug).sort(),` +
      `dropped: d.dropped.map((r) => r.path + ':' + r.reason).sort(), counts: d.counts}));})` +
      `.catch((e) => { console.log(JSON.stringify({error: String((e && e.message) || e)})); });`;

    const output = linux(script, root);
    const lastLine = output.trim().split('\n').at(-1) ?? '';
    let theirs: typeof mine & { error?: string };
    try {
      theirs = JSON.parse(lastLine) as typeof mine & { error?: string };
    } catch {
      assert.fail(`the Linux run produced no result:\n${output}`);
    }
    assert.ok(!theirs.error, `the Linux run failed: ${theirs.error}`);
    assert.deepEqual(theirs.published, mine.published);
    assert.deepEqual(theirs.dropped, mine.dropped);
    assert.deepEqual(theirs.counts, mine.counts);
    assert.ok(mine.published.length >= 5);
  });
}, 300_000);

test('the walk is ordered, so a slug collision has a predictable winner', async () => {
  await withScratch('tk26-order-', async (root) => {
    writeTree(root, { 'Zeta note.md': '# Zeta\n\nprose\n', 'zeta-note.md': '# Lowercase\n\nprose\n' });
    const found = await discover(root);
    assert.equal(found.entries.length, 1);
    assert.deepEqual(found.dropped, [{ path: 'zeta-note.md', reason: 'slug-collision', collidedWith: 'Zeta note.md' }]);
    assert.match(found.entries[0]!.markdown, /# Zeta/);
  });
});

test('the producer imports no package absent from the manifest', () => {
  const source = ['markdown-to-artifact.ts', 'markdown-frontmatter.ts', 'markdown-plain.ts', 'artifact-media.ts']
    .map((f) => readFileSync(join(ROOT, 'scripts', f), 'utf8'))
    .join('\n');
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  const imports = [...source.matchAll(/from '([^']+)'/g)]
    .map((m) => m[1]!)
    .filter((specifier) => !specifier.startsWith('.') && !specifier.startsWith('node:'));
  assert.ok(imports.includes('yaml'));
  for (const specifier of imports) assert.ok(specifier in manifest.dependencies, `${specifier} not in dependencies`);
});

test('the packaged artifact omits producer-resolved edges', async () => {
  await withScratch('artifact-edges-', async (root) => {
    writeTree(root, { 'one.md': '# One\n\nSee [[two]].\n', 'two.md': '# Two\n' });
    const discovery = await discover(root);
    await resolveCorpusLinks(discovery);
    const target = join(root, 'content.json');

    await writeArtifact(discovery, target, { includeEdges: false });
    const stripped = JSON.parse(readFileSync(target, 'utf8')) as { entries: Record<string, unknown>[] };
    assert.ok(stripped.entries.length > 0);
    for (const entry of stripped.entries) {
      assert.ok(!('outgoing' in entry) && !('backlinks' in entry));
    }

    await writeArtifact(discovery, target);
    const kept = JSON.parse(readFileSync(target, 'utf8')) as { entries: Record<string, unknown>[] };
    assert.ok(kept.entries.some((e) => Array.isArray(e['outgoing']) && (e['outgoing'] as string[]).includes('two')));
  });
});

test('the no-image discovery path never evaluates the native image codec', async () => {
  await withScratch('no-codec-', async (root) => {
    writeText(root, 'note.md', '# Plain note\n\nNo local image is referenced here.\n');
    const out = join(root, 'out');
    mkdirSync(out);
    const script =
      `import { registerHooks } from 'node:module';` +
      `let codecLoaded = false;` +
      `registerHooks({ load(url, context, nextLoad) {` +
      `  if (url.endsWith('/src/lib/media-codec.ts')) codecLoaded = true;` +
      `  return nextLoad(url, context);` +
      `} });` +
      `const producer = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'scripts/markdown-to-artifact.ts')).href)});` +
      `const found = await producer.discover(${JSON.stringify(root)});` +
      `await producer.resolveCorpusLinks(found);` +
      `await producer.writeArtifact(found, ${JSON.stringify(join(out, 'content.json'))}, { includeEdges: false });` +
      `const duringDiscovery = codecLoaded;` +
      `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'src/lib/media-codec.ts')).href)});` +
      `console.log(JSON.stringify({ duringDiscovery, hookWorks: codecLoaded, entries: found.entries.length }));`;

    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const observed = JSON.parse(result.stdout.trim().split('\n').at(-1)!) as {
      duringDiscovery: boolean;
      hookWorks: boolean;
      entries: number;
    };
    assert.deepEqual(observed, { duringDiscovery: false, hookWorks: true, entries: 1 });
  });
});
