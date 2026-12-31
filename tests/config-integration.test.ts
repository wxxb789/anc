/**
 * Configuration integration boundaries: handoff to `discover()`,
 * `astro.config.mjs` error handling, and build-time env variable propagation
 * (`language`, `theme`). Exclusion through the shipped build is in
 * `tests/adoption.test.ts`; the configured origin in `tests/site-identity.test.ts`.
 */

import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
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
import { ROOT } from './support/cli.ts';
import { withScratch, writeText, writeTree } from './support/scratch.ts';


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

const CROSSINGS = [
  {
    key: 'language',
    value: 'zh-CN',
    variable: SITE_LANGUAGE_VARIABLE,
    read: READ_LANGUAGE_VARIABLE,
    absent: undefined,
    consumer: undefined,
  },
  {
    key: 'theme',
    value: 'cyanotype',
    variable: SITE_THEME_VARIABLE,
    read: READ_THEME_VARIABLE,
    absent: DEFAULT_THEME_PRESET,
    consumer: siteTheme,
  },
] as const;

for (const { key, value, variable, read, absent, consumer } of CROSSINGS) {
  test(`the configured ${key} crosses to page modules on the variable they read`, async () => {
    assert.equal(variable, read);
    await withScratch(`site-${key}-env-`, async (directory) => {
      await withEnv(['PUBLISH_CONFIG_DIR', variable], () => {
        process.env['PUBLISH_CONFIG_DIR'] = directory;
        for (const [text, expected] of [[`${key}: ${value}\n`, value], ['title: Notes\n', absent]] as const) {
          writeText(directory, CONFIG_FILENAME, text);
          configForBuild();
          assert.equal(process.env[variable], expected);
          if (consumer !== undefined) assert.equal(consumer(), expected);
        }
      });
    });
  });
}
