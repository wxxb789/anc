/**
 * Configuration integration boundaries: handoff to `discover()`, end-to-end
 * exclusion withholding through `bin/anc.mjs`, `astro.config.mjs` origin/error
 * handling, and build-time env variable propagation (`language`, `theme`).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  CONFIG_FILENAME,
  SITE_LANGUAGE_VARIABLE,
  SITE_THEME_VARIABLE,
  configForBuild,
  exclusionOptions,
  loadConfig,
} from '../scripts/load-config.ts';
import { SITE_LANGUAGE_VARIABLE as READ_LANGUAGE_VARIABLE } from '../src/lib/translations.ts';
import {
  DEFAULT_THEME_PRESET,
  SITE_THEME_VARIABLE as READ_THEME_VARIABLE,
  siteTheme,
} from '../src/lib/themes.ts';
import { discover } from '../scripts/markdown-to-artifact.ts';
import { withScratch, writeText, writeTree } from './support/scratch.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function filesUnder(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(root, entry.name)) : [join(root, entry.name)],
  );
}

/** Temporarily override env keys, restoring their exact prior presence/value on exit. */
async function withEnv(
  keys: readonly string[],
  body: () => void | Promise<void>,
): Promise<void> {
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('the loaded configuration is accepted by discover() without adaptation', async () => {
  await withScratch('tk30-handoff-', async (directory) => {
    writeTree(directory, {
      [CONFIG_FILENAME]: '# what I do not publish yet\nexclude:\n  - "drafts/**"\n  - "*.tmp.md"\n',
      'alpha.md': '# Alpha\n',
      'scratch.tmp.md': '# Scratch\n',
      'beta.md': '# Beta\n',
      'drafts/wip.md': '# Work in progress\n',
    });

    const discovery = await discover(directory, exclusionOptions(loadConfig(directory)));
    assert.deepEqual(discovery.entries.map((e) => e.slug).sort(), ['alpha', 'beta']);
    assert.deepEqual(
      discovery.dropped.filter((f) => f.reason === 'excluded-by-pattern').map((f) => f.path).sort(),
      ['drafts/wip.md', 'scratch.tmp.md'],
    );
    assert.ok(discovery.dropped.some((f) => f.path === CONFIG_FILENAME && f.reason === 'not-markdown'));
  });
});

test('a configured pattern matching nothing fails, naming the configuration file', async () => {
  await withScratch('tk30-zeromatch-', async (directory) => {
    writeTree(directory, {
      [CONFIG_FILENAME]: 'exclude:\n  - "draft/**"\n',
      'alpha.md': '# Alpha\n',
    });
    const config = loadConfig(directory);
    await assert.rejects(
      () => discover(directory, exclusionOptions(config)),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(CONFIG_FILENAME), error.message);
        assert.ok(error.message.includes('exclude[0]'), error.message);
        assert.ok(!error.message.includes('draft/**'), error.message);
        return true;
      },
    );
  });
});

test('a configured exclusion withholds the file from dist/, end to end', async () => {
  await withScratch('tk30-e2e-', async (directory) => {
    const notes = join(directory, 'notes');
    const out = join(directory, 'out');
    writeTree(notes, {
      [CONFIG_FILENAME]: 'exclude:\n  - "drafts/**"\n',
      'public.md': '# Public\n\nAn ordinary note.\n',
      'drafts/secret.md': '# Secret\n\nzzqexcludedleak here.\n',
    });

    const probe = spawnSync(
      process.execPath,
      [join(ROOT, 'bin/anc.mjs'), 'build', '--content', notes, '--out', out],
      { cwd: directory, encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, `the build failed:\n${probe.stdout}\n${probe.stderr}`);

    assert.equal(
      filesUnder(notes).filter((f) => readFileSync(f, 'utf8').includes('zzqexcludedleak')).length,
      1,
      'fixture missing needle',
    );

    const searchable = (file: string): string => {
      const raw = readFileSync(file);
      try {
        return `${raw.toString('utf8')}\n${gunzipSync(raw).toString('utf8')}`;
      } catch {
        return raw.toString('utf8');
      }
    };
    const outFiles = filesUnder(out);
    const leaked = outFiles.filter((file) => {
      try {
        return searchable(file).includes('zzqexcludedleak');
      } catch {
        return false;
      }
    });
    assert.deepEqual(
      leaked.map((f) => f.slice(out.length + 1).replaceAll('\\', '/')),
      [],
      'the excluded note reached the published site',
    );

    const gzipped = outFiles.filter((file) => {
      const bytes = readFileSync(file);
      return bytes[0] === 0x1f && bytes[1] === 0x8b;
    });
    assert.ok(gzipped.length > 0, 'the build produced no gzipped file');
    assert.ok(
      gzipped.some(
        (file) => !readFileSync(file, 'utf8').includes('An ordinary note') && searchable(file).includes('An ordinary note'),
      ),
      'decompression did not reach the search index',
    );
    assert.match(probe.stdout, /content: 3 discovered, 1 published, 2 dropped/, probe.stdout);
    assert.deepEqual(readdirSync(join(out, 'notes')), ['public']);
  });
}, 300_000);

test('a configured origin reaches astro.config.mjs, and an absent one does not', async () => {
  await withScratch('tk30-origin-', async (directory) => {
    const read = (): string => {
      const probe = spawnSync(
        process.execPath,
        ['--experimental-strip-types', '-e', "import('./astro.config.mjs').then((m) => console.log(m.default.site));"],
        { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PUBLISH_CONFIG_DIR: directory } },
      );
      assert.equal(probe.status, 0, `loading astro.config.mjs failed: ${probe.stderr}`);
      return probe.stdout.trim();
    };

    const fallback = read();
    assert.ok(fallback.length > 0, 'astro.config.mjs exported no site');
    writeText(directory, CONFIG_FILENAME, 'origin: "https://notes.example.test/"\n');
    const configured = read();
    assert.equal(configured, 'https://notes.example.test/');
    assert.notEqual(configured, fallback);
  });
});

test('a malformed config fails a raw astro build with no host path on the stream', async () => {
  await withScratch('tk30-astrofail-', async (directory) => {
    writeText(directory, CONFIG_FILENAME, 'siteTitle: Notes\n');
    const astro = join(ROOT, 'node_modules/astro/bin/astro.mjs');
    assert.ok(existsSync(astro), `astro is not installed at ${astro}`);

    const probe = spawnSync(process.execPath, [astro, 'build'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PUBLISH_CONFIG_DIR: directory },
    });
    const streams = `${probe.stdout}${probe.stderr}`;
    assert.notEqual(probe.status, 0, 'a malformed configuration did not fail the build');
    assert.ok(streams.includes(CONFIG_FILENAME) && streams.includes('unknown key'), streams);
    for (const leak of [ROOT, ROOT.replaceAll('\\', '/'), 'node_modules', '    at ']) {
      assert.ok(!streams.includes(leak), `failure carries ${JSON.stringify(leak)}:\n${streams}`);
    }
  });
});

test('the configured language crosses to the page modules on the variable they read', async () => {
  assert.equal(SITE_LANGUAGE_VARIABLE, READ_LANGUAGE_VARIABLE);
  await withScratch('site-language-env-', async (directory) => {
    await withEnv(['PUBLISH_CONFIG_DIR', SITE_LANGUAGE_VARIABLE], () => {
      process.env['PUBLISH_CONFIG_DIR'] = directory;
      writeText(directory, CONFIG_FILENAME, 'language: zh-CN\n');
      configForBuild();
      assert.equal(process.env[SITE_LANGUAGE_VARIABLE], 'zh-CN');
      writeText(directory, CONFIG_FILENAME, 'title: Notes\n');
      configForBuild();
      assert.equal(process.env[SITE_LANGUAGE_VARIABLE], undefined);
    });
  });
});

test('the configured theme crosses to page modules on the variable they read', async () => {
  assert.equal(SITE_THEME_VARIABLE, READ_THEME_VARIABLE);
  await withScratch('site-theme-env-', async (directory) => {
    await withEnv(['PUBLISH_CONFIG_DIR', SITE_THEME_VARIABLE], () => {
      process.env['PUBLISH_CONFIG_DIR'] = directory;
      writeText(directory, CONFIG_FILENAME, 'theme: cyanotype\n');
      configForBuild();
      assert.equal(process.env[SITE_THEME_VARIABLE], 'cyanotype');
      assert.equal(siteTheme(), 'cyanotype');
      writeText(directory, CONFIG_FILENAME, 'title: Notes\n');
      configForBuild();
      assert.equal(process.env[SITE_THEME_VARIABLE], DEFAULT_THEME_PRESET);
      assert.equal(siteTheme(), DEFAULT_THEME_PRESET);
    });
  });
});
