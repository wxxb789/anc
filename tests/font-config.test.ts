/**
 * The font gate follows the *host's* font selection, not merely its `<dir>`
 * list: a fontconfig `<rejectfont>` that is not applied can turn a missing glyph
 * into a false coverage answer.
 *
 * This test builds a temporary HOME/XDG tree, gives fontconfig itself and this
 * module the same environment, and compares membership of the same font files
 * against fontconfig's accepted set. `fc-list` is deliberately not that set:
 * measured with fontconfig 2.15, `fc-list` lists a font rejected by
 * `<selectfont>` (it enumerates the configured directories and does not apply
 * filename selectors); `fc-match` applies the accept/reject rules. The module
 * follows the latter, which is what a font match can actually draw.
 *
 * The fixture exercises an XDG include of a `conf.d` directory, a `<dir>` inside
 * a user config, absolute file globs, an accept rule that overrides a broader
 * reject (fontconfig checks accepts first), a family-pattern reject, and a
 * legacy `~/.local/share/fonts` file that must not be admitted merely because it
 * is under HOME.
 *
 * `discoverFonts` consults fontconfig only on Linux (other platforms scan fixed
 * system directories), so the discovery cases are skipped elsewhere. The master
 * search order is a pure function and is checked on every platform.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { describe, test } from 'vitest';

import { resolveFontConfigMaster } from '../src/lib/font-coverage.ts';
import { ROOT } from './support/cli.ts';
import { useScratch, writeBytes, writeText } from './support/scratch.ts';

const MODULE = pathToFileURL(join(ROOT, 'src/lib/font-coverage.ts')).href;
const SANS = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const SERIF = '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf';
const MONO = '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf';
const SANS_LIBERATION = '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
const SERIF_LIBERATION = '/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf';
const SYSTEM_MASTER = '/etc/fonts/fonts.conf';

const scratch = useScratch('anc-font-config-');

const FIXTURE_CODE_POINT = 0xe000;

/**
 * A minimal sfnt carrying one format-12 `cmap` for a private-use code point.
 *
 * The new tests must not depend on which fonts this host has, so the font that
 * stands in for a "system-only" font is built here. Only the `cmap` table is
 * needed: discovery reads extensions and the coverage scan reads that table.
 */
function syntheticFont(codePoint: number): Buffer {
  const subtable = Buffer.alloc(28);
  subtable.writeUInt16BE(12, 0); // format 12
  subtable.writeUInt32BE(28, 4); // subtable length
  subtable.writeUInt32BE(1, 12); // one group
  subtable.writeUInt32BE(codePoint, 16); // startCharCode
  subtable.writeUInt32BE(codePoint, 20); // endCharCode
  subtable.writeUInt32BE(1, 24); // startGlyphID

  const cmap = Buffer.alloc(12 + subtable.length);
  cmap.writeUInt16BE(1, 2); // one encoding record
  cmap.writeUInt32BE(12, 8); // subtable offset
  subtable.copy(cmap, 12);

  const offset = 28;
  const file = Buffer.alloc(offset + cmap.length);
  file.writeUInt32BE(0x00010000, 0); // sfnt version
  file.writeUInt16BE(1, 4); // one table
  file.write('cmap', 12, 'latin1');
  file.writeUInt32BE(offset, 20);
  file.writeUInt32BE(cmap.length, 24);
  cmap.copy(file, offset);
  return file;
}

/** A fontconfig master naming exactly `directory`. */
const masterFor = (directory: string): string => `<?xml version="1.0"?><fontconfig><dir>${directory}</dir></fontconfig>`;

/** A HOME/XDG tree of its own, with both fontconfig path variables unset. */
function isolatedEnvironment(root: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'xdg-config'),
    XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    FONTCONFIG_FILE: undefined,
    FONTCONFIG_PATH: undefined,
    ...overrides,
  };
}

interface Discovery {
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly includes: number;
  readonly includeDirectories: number;
  readonly skippedIncludes: number;
  readonly missing: readonly number[];
  readonly master: string;
  readonly tried: readonly string[];
}

/** Run discovery in a child process, so each call starts with an empty cache. */
function discoveryWith(env: NodeJS.ProcessEnv): Discovery {
  const script =
    `import { discoverFonts, missingCodePoints, resolveFontConfigMaster } from ${JSON.stringify(MODULE)};\n` +
    `const resolution = resolveFontConfigMaster(process.env.FONTCONFIG_FILE || 'fonts.conf', process.env.FONTCONFIG_PATH);\n` +
    `process.stdout.write(JSON.stringify({ ...discoverFonts(), missing: missingCodePoints([${FIXTURE_CODE_POINT}]).missing, ...resolution }));\n`;
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `the module child failed: ${child.stderr}`);
  return JSON.parse(child.stdout) as Discovery;
}

// --- Master resolution (every platform) --------------------------------------

test('an absolute master name is used as written', () => {
  const name = resolve('somewhere', 'custom.conf');
  assert.deepEqual(resolveFontConfigMaster(name, 'ignored'), { master: name, tried: [name] });
});

// Relative components: a drive-letter path cannot be a member of a colon-separated list.
test.each([
  {
    name: 'the first existing component wins, in order',
    file: 'scratch.ts',
    path: 'absent:tests/support:tests',
    tried: [join('absent', 'scratch.ts'), join('tests/support', 'scratch.ts')],
  },
  {
    name: 'a name found nowhere reports every candidate and ends at /etc/fonts',
    file: 'anc-no-such-master.conf',
    path: 'absent-a::absent-b',
    tried: ['absent-a', 'absent-b', '/etc/fonts'].map((root) => join(root, 'anc-no-such-master.conf')),
  },
])('a relative master searches FONTCONFIG_PATH: $name', ({ file, path, tried }) => {
  assert.deepEqual(resolveFontConfigMaster(file, path), { master: tried.at(-1), tried });
});

// --- Discovery under fontconfig (Linux) --------------------------------------

describe.runIf(process.platform === 'linux')('fontconfig discovery (Linux only)', () => {
test('font discovery applies the host fontconfig reject and accept rules', () => {
  for (const font of [SANS, SERIF, MONO, SANS_LIBERATION, SERIF_LIBERATION]) {
    if (!existsSync(font)) throw new Error(`the test font is not installed on this host: ${font}`);
  }

  const root = scratch();
    const home = join(root, 'home');
    const configHome = join(root, 'xdg-config');
    const dataHome = join(root, 'xdg-data');
    const cacheHome = join(root, 'xdg-cache');
    const hostFonts = join(root, 'host-fonts');
    const legacyFonts = join(home, '.local', 'share', 'fonts');
    mkdirSync(join(configHome, 'fontconfig', 'conf.d'), { recursive: true });
    mkdirSync(join(dataHome, 'fonts'), { recursive: true });
    mkdirSync(cacheHome, { recursive: true });
    mkdirSync(hostFonts, { recursive: true });
    mkdirSync(legacyFonts, { recursive: true });

    copyFileSync(SERIF, join(hostFonts, 'HostOnly.ttf'));
    copyFileSync(MONO, join(hostFonts, 'Rejected.ttf'));
    copyFileSync(SANS_LIBERATION, join(hostFonts, 'AcceptMe.ttf'));
    copyFileSync(SANS, join(hostFonts, 'FamilyRejected.ttf'));
    copyFileSync(SERIF_LIBERATION, join(legacyFonts, 'LegacyOnly.ttf'));

    writeFileSync(
      join(configHome, 'fontconfig', 'conf.d', '50-test.conf'),
      `<?xml version="1.0"?>
<fontconfig>
  <dir>${hostFonts}</dir>
  <selectfont><rejectfont><glob>${hostFonts}/Rejected.ttf</glob><glob>${hostFonts}/AcceptMe.ttf</glob></rejectfont></selectfont>
  <selectfont><acceptfont><glob>${hostFonts}/AcceptMe.ttf</glob></acceptfont></selectfont>
  <selectfont><rejectfont><pattern><patelt name="family"><string>DejaVu Sans</string></patelt></pattern></rejectfont></selectfont>
</fontconfig>
`,
      'utf8',
    );

    const environment = isolatedEnvironment(root);

    const cache = spawnSync('fc-cache', ['-f'], { env: environment, encoding: 'utf8' });
    assert.equal(cache.status, 0, `fc-cache failed: ${cache.stderr}`);

    const discovery = discoveryWith(environment);
    assert.ok(discovery.includeDirectories >= 1, 'the XDG include directory was not followed');
    assert.ok(discovery.includes >= 1, 'no config include file was counted');

    const accepted = (family: string): Set<string> => {
      const result = spawnSync('fc-match', ['-s', '--format', '%{file}\n', family], {
        env: environment,
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, `fc-match ${family} failed: ${result.stderr}`);
      return new Set(result.stdout.split('\n').filter((line) => line !== ''));
    };
    const serif = accepted('DejaVu Serif');
    const mono = accepted('Liberation Mono');
    const sans = accepted('DejaVu Sans');
    const liberationSans = accepted('Liberation Sans');
    const liberationSerif = accepted('Liberation Serif');
    const offered = new Set(discovery.files);

    const check = (path: string, fontconfigSet: Set<string>, expected: boolean): void => {
      assert.equal(offered.has(path), expected, `our discovery ${expected ? 'lost' : 'admitted'} ${path}`);
      assert.equal(fontconfigSet.has(path), expected, `fc-match ${expected ? 'does not offer' : 'offers'} ${path}`);
    };
    check(join(hostFonts, 'HostOnly.ttf'), serif, true);
    check(join(hostFonts, 'Rejected.ttf'), mono, false);
    check(join(hostFonts, 'AcceptMe.ttf'), liberationSans, true);
    check(join(hostFonts, 'FamilyRejected.ttf'), sans, false);
    check(join(legacyFonts, 'LegacyOnly.ttf'), liberationSerif, false);
});

  test('a malformed included config is a skipped include, not a followed one', () => {
    const root = scratch();
    writeText(root, 'xdg-config/fontconfig/conf.d/50-broken.conf', '<fontconfig><dir>');
    const discovery = discoveryWith(isolatedEnvironment(root));
    assert.ok(discovery.skippedIncludes >= 1, 'the malformed config was counted as followed');
  });

  // Each row: a tree holding one synthetic font in `fonts/`, plus how fontconfig is pointed at it.
  test.each([
    {
      name: 'FONTCONFIG_FILE replaces the master instead of adding to it',
      conf: 'fonts.conf',
      names: 'other-fonts',
      env: (root: string) => ({ FONTCONFIG_FILE: join(root, 'fonts.conf') }),
      credited: false,
    },
    {
      name: 'FONTCONFIG_FILE can add a directory the default configuration does not scan',
      conf: 'fonts.conf',
      names: 'fonts',
      env: (root: string) => ({ FONTCONFIG_FILE: join(root, 'fonts.conf') }),
      credited: true,
    },
    {
      name: 'a missing FONTCONFIG_FILE contributes no coverage',
      conf: 'fonts.conf',
      names: 'fonts',
      env: (root: string) => ({ FONTCONFIG_FILE: join(root, 'does-not-exist.conf') }),
      credited: false,
    },
    {
      // The first component does not exist, proving they are tried in order.
      name: 'a relative FONTCONFIG_FILE is found in a FONTCONFIG_PATH component',
      conf: 'config/anc-relative-master.conf',
      names: 'fonts',
      env: (root: string) => ({
        FONTCONFIG_FILE: 'anc-relative-master.conf',
        FONTCONFIG_PATH: `${join(root, 'absent')}:${join(root, 'config')}`,
      }),
      credited: true,
    },
    {
      name: 'the implicit master searches FONTCONFIG_PATH components in order',
      conf: 'config/fonts.conf',
      names: 'fonts',
      env: (root: string) => ({ FONTCONFIG_PATH: `${join(root, 'absent')}:${join(root, 'config')}` }),
      credited: true,
    },
  ])('$name', ({ conf, names, env, credited }) => {
    const root = scratch();
    const font = writeBytes(root, 'fonts/Fixture.ttf', syntheticFont(FIXTURE_CODE_POINT));
    mkdirSync(join(root, names), { recursive: true });
    writeText(root, conf, masterFor(join(root, names)));
    const discovery = discoveryWith(isolatedEnvironment(root, env(root)));
    assert.deepEqual(discovery.files, credited ? [font] : []);
    assert.equal(discovery.missing.includes(FIXTURE_CODE_POINT), !credited);
  });

  test('a relative FONTCONFIG_FILE that exists nowhere borrows no system directory', () => {
    const root = scratch();
    const discovery = discoveryWith(
      isolatedEnvironment(root, {
        FONTCONFIG_FILE: 'anc-no-such-master.conf',
        FONTCONFIG_PATH: `${join(root, 'absent-a')}:${join(root, 'absent-b')}`,
      }),
    );
    assert.deepEqual(discovery.directories, []);
    assert.deepEqual(discovery.files, []);
    assert.ok(discovery.missing.includes(FIXTURE_CODE_POINT), 'an unresolved master still credited coverage');
  });

  test('a colon-separated FONTCONFIG_PATH ending in /etc/fonts is the default configuration', (context) => {
    context.skip(!existsSync(SYSTEM_MASTER), `this host has no ${SYSTEM_MASTER}`);
    const root = scratch();
    const implicit = discoveryWith(isolatedEnvironment(root));
    const listed = discoveryWith(isolatedEnvironment(root, { FONTCONFIG_PATH: `${join(root, 'absent')}:/etc/fonts` }));
    assert.equal(listed.master, SYSTEM_MASTER, 'the master was joined as one directory name');
    assert.deepEqual(listed.tried, [join(root, 'absent', 'fonts.conf'), SYSTEM_MASTER]);
    assert.deepEqual(listed.directories, implicit.directories);
    assert.equal(listed.files.length, implicit.files.length);
    assert.ok(listed.files.length > 0, 'the search list discovered no fonts at all');
  });
});
