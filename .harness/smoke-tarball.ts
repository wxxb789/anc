/**
 * Release smoke: install the packed product into a foreign notes repository,
 * run its public init/build path, and inspect what a stranger receives.
 *
 * This is intentionally not part of verify. npm installs the full production
 * dependency tree and may need the registry cache/network; that is a release
 * qualification cost, not a source gate. The fixture is synthetic, so failure
 * diagnostics may print it without disclosing anybody's notes.
 *
 * The browser phase is the goal's Real browser row: the built foreign output is
 * served under its own generated `dist/_headers` — the host configuration the
 * build wrote, which is what a deployment applies — and driven through its own
 * Worker, WASM, and snapshot. A missing Chromium throws rather than skipping,
 * because a green smoke without a browser run would report unexecuted evidence
 * as a pass.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { openSnapshot, snapshotMembers } from '../tests/support/snapshot.ts';
import { R2Fake } from '../tests/support/r2-fake.ts';
import { productNode, runCommand } from './lib/process.ts';
import {
  assertSmoke as assert,
  checkShippedPreview,
  seedForeignCorpus,
  verifyR2BrowserPhase,
  verifySameOriginBrowserPhase,
} from './smoke-tarball-browser.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * The packaged product runs on Node, not on the interpreter running this file:
 * under `bun run .harness/smoke-tarball.ts`, `process.execPath` is Bun, and a
 * smoke that measured Bun would not be measuring the runtime `engines` names.
 */
const NODE = productNode();
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
};
const TARBALL = join(
  ROOT,
  MANIFEST.name.replace(/^@/, '').replace('/', '-') + '-' + MANIFEST.version + '.tgz',
);
const SMOKE_TIMEOUT_MS = 300_000;

async function run(command: string, args: string[], cwd: string): Promise<string> {
  const result = await runCommand({ command: [command, ...args], cwd, timeoutMs: SMOKE_TIMEOUT_MS });
  if (result.timedOut || result.status !== 0) {
    throw new Error(
      command + ' ' + args.join(' ') + (result.timedOut ? ' timed out' : ' failed with status ' + String(result.status)) + '\n' +
      result.output,
    );
  }
  return result.output;
}

async function runNpm(args: string[], cwd: string): Promise<string> {
  return run('npm', args, cwd);
}

/**
 * Run a child while this process's event loop stays free.
 *
 * The R2 phase below hosts a local protocol fake in *this* process; `run()` is
 * synchronous and would block the fake from answering the child it just
 * spawned. Everything else in this script may stay synchronous.
 */
async function runAsync(
  command: string,
  args: string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<{ status: number | null; output: string }> {
  const outcome = await runCommand({
    command: [command, ...args],
    cwd,
    timeoutMs: SMOKE_TIMEOUT_MS,
    env: { ...process.env, ...environment },
  });
  if (outcome.timedOut) {
    throw new Error(command + ' ' + args.join(' ') + ' timed out\n' + outcome.output);
  }
  return { status: outcome.status, output: outcome.output };
}

function filesUnder(root: string): string[] {
  return [...new Bun.Glob('**/*').scanSync({ cwd: root, dot: true, onlyFiles: true })].map((rel) => join(root, rel));
}

function artifactText(path: string): { text: string; inflated: boolean } {
  const bytes = readFileSync(path);
  const inflated = bytes[0] === 0x1f && bytes[1] === 0x8b;
  return {
    text: inflated ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'),
    inflated,
  };
}

/** Verify the built `dist/` HTML, content-addressed images, disclosure scan, SQLite snapshot, and private report. */
function verifyBuiltArtifact(
  scratch: string,
  dist: string,
): {
  welcome: string;
  assetFiles: string[];
  publicNotes: { slug: string; title: string }[];
  secondTitle: string;
  reportPath: string;
} {
  const welcome = readFileSync(join(dist, 'notes', 'welcome', 'index.html'), 'utf8');
  assert(welcome.includes('Welcome · Foreign Garden'), 'configured title did not reach the note page');
  assert(welcome.includes('href="/private/"'), 'the withheld-note link is not live');
  assert(welcome.includes('href="/notes/second/"'), 'the public link to the second note is absent');
  assert(welcome.includes('<math'), 'build-time MathML did not ship');
  assert(!welcome.includes('language-math'), 'the TeX source shipped instead of MathML');
  assert(
    /<figure class="diagram" data-diagram="mermaid">[\s\S]*?<svg\b/.test(welcome),
    'the diagram did not ship as a build-time SVG',
  );
  assert(!welcome.includes('PRIVATE-BODY-MUST-NOT-SHIP'), 'withheld body reached its linking page');

  const assetFiles = readdirSync(join(dist, '_assets')).sort();
  assert(assetFiles.length === 8, 'the foreign output carries ' + assetFiles.length + ' image assets: ' + assetFiles.join(', '));
  for (const file of assetFiles) {
    const bytes = readFileSync(join(dist, '_assets', file));
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert(digest === file.slice(0, 64), file + ' does not hash to the digest its URL names');
  }
  const webpAssets = assetFiles.filter((file) => file.endsWith('.webp'));
  assert(webpAssets.length === 7, 'the packaged build published ' + webpAssets.length + ' WebP assets, not seven: ' + assetFiles.join(', '));
  assert(assetFiles.some((file) => file.endsWith('-anim.gif')), 'the animated GIF was re-encoded or lost: ' + assetFiles.join(', '));
  assert(
    assetFiles.some((file) => file.includes('图 表 one.webp')),
    'the Unicode-named image did not publish under its own WebP name: ' + assetFiles.join(', '),
  );
  const welcomeImages = [...welcome.matchAll(/<img src="(\/_assets\/[^"]+)"/g)].map((match) => match[1]!);
  assert(welcomeImages.length === 10, 'the foreign page points at ' + welcomeImages.length + ' asset URLs');
  assert(
    /<figure class="image-figure"><img [^>]*alt="a narrow portrait gradient"[^>]*width="24" height="72"[^>]*\/><figcaption>A packaged portrait caption<\/figcaption><\/figure>/.test(
      welcome,
    ),
    'the packaged build did not render a captioned figure with its dimensions: ' + welcome,
  );
  assert(
    /<li><figure class="image-figure"><img [^>]*alt="a tight-list portrait"[^>]*\/><figcaption>A tight-list caption<\/figcaption><\/figure><\/li>/.test(
      welcome,
    ),
    'the packaged build did not promote a tight-list item to one figure: ' + welcome,
  );
  assert(
    /<img [^>]*alt="a wide screenshot"[^>]*width="480" height="120"[^>]*loading="lazy"/.test(welcome),
    'the packaged build did not reserve the wide screenshot with lazy loading: ' + welcome,
  );
  assert(
    /<img [^>]*alt=""[^>]*width="96" height="96"[^>]*loading="lazy"/.test(welcome),
    'the decorative image lost its empty alt or dimensions: ' + welcome,
  );
  assert(
    /<img [^>]*loading="eager"[^>]*>/.test(welcome),
    'the packaged page has no eager lead image: ' + welcome,
  );
  const secondHtml = readFileSync(join(dist, 'notes', 'second', 'index.html'), 'utf8');
  const shared = welcomeImages.filter((url) => secondHtml.includes(url));
  assert(shared.length === 1, 'the two foreign notes share ' + shared.length + ' image URLs, not one');

  // The control marker is projected as plain text into the `<head>` description
  // metadata, so only the delivered body can prove the rendered markup splits it.
  const bodyStart = welcome.indexOf('<body');
  assert(bodyStart >= 0, 'the packaged note page carries no body element');
  assert(
    !welcome.slice(bodyStart).includes('INDEX-CONTROL-JOINED-TEXT'),
    'the Pagefind control degraded into a raw HTML substring',
  );
  // Independent disclosure scan (parity counterpart to `.github/scripts/assert-action-artifact.ts`).
  let inflatedText = '';
  const outputText = filesUnder(dist)
    .filter((file) => !/\.(?:avif|gif|ico|jpe?g|png|webp|woff2?)$/i.test(file))
    .map((file) => {
      const artifact = artifactText(file);
      if (artifact.inflated) inflatedText += artifact.text + '\n';
      return artifact.text;
    })
    .join('\n');
  assert(
    inflatedText.includes('INDEX-CONTROL-JOINED-TEXT'),
    'no inflated Pagefind member carried its joined-text positive control',
  );
  for (const forbidden of ['PRIVATE-BODY-MUST-NOT-SHIP', 'DRAFT-BODY-MUST-NOT-SHIP']) {
    assert(!outputText.includes(forbidden), 'foreign artifact contains forbidden marker ' + forbidden);
  }

  // --- Opt-in agent output (`llms: true` in the installed repository) ---
  const index = readFileSync(join(dist, 'llms.txt'), 'utf8');
  assert(index.startsWith('# Foreign Garden\n'), 'the packaged agent index does not open with the configured title');
  assert(
    index.includes('](https://notes.example.org/notes/welcome.md)') &&
      index.includes('](https://notes.example.org/notes/second.md)'),
    'the packaged agent index does not link both published notes',
  );
  for (const withheld of ['notes/private.md', 'notes/roadmap.md', 'PRIVATE-BODY-MUST-NOT-SHIP', 'DRAFT-BODY-MUST-NOT-SHIP']) {
    assert(!index.includes(withheld), 'a withheld note reached the packaged agent index: ' + withheld);
  }

  const welcomeCopy = readFileSync(join(dist, 'notes', 'welcome.md'), 'utf8');
  assert(welcomeCopy.startsWith('# Welcome\n'), 'the packaged note copy does not open with its title');
  assert(
    welcomeCopy.includes('- Canonical: https://notes.example.org/notes/welcome/'),
    'the packaged note copy has no canonical URL',
  );
  assert(
    welcomeCopy.includes('[private](https://notes.example.org/private/)'),
    'the packaged note copy did not keep the withheld link route',
  );
  assert(
    /!\[[^\]]*\]\(https:\/\/notes\.example\.org\/_assets\/[0-9a-f]{64}-/.test(welcomeCopy),
    'the packaged note copy does not name a delivered asset URL',
  );
  assert(!welcomeCopy.includes('tags:'), 'frontmatter reached the packaged note copy');
  assert(!welcomeCopy.includes('PRIVATE-BODY-MUST-NOT-SHIP'), 'withheld content reached a published copy');
  for (const absent of ['notes/private.md', 'notes/roadmap.md']) {
    assert(!existsSync(join(dist, ...absent.split('/'))), 'a withheld note got a copy: ' + absent);
  }

  // The schema ships in the installed package, exported by name.
  const installedSchema = join(scratch, 'node_modules', ...MANIFEST.name.split('/'), 'schema', 'publish-config.schema.json');
  assert(existsSync(installedSchema), 'the tarball does not ship the configuration schema');
  const schema = JSON.parse(readFileSync(installedSchema, 'utf8')) as {
    $schema?: string;
    properties?: Record<string, { type?: string }>;
  };
  assert(schema.$schema?.includes('2020-12'), 'the shipped schema is not the published draft');
  assert(schema.properties?.['llms']?.type === 'boolean', 'the shipped schema does not describe the agent-output switch');

  const snapshots = snapshotMembers(dist);
  assert(snapshots.length === 1, 'foreign artifact does not carry exactly one snapshot');
  const database = openSnapshot(dist);
  let publicNotes: { slug: string; title: string }[];
  try {
    publicNotes = database
      .prepare('SELECT slug, title FROM nodes ORDER BY slug')
      .all() as unknown as { slug: string; title: string }[];
  } finally {
    database.close();
  }
  assert(
    publicNotes.length === 2 && publicNotes[0]!.slug === 'second' && publicNotes[1]!.slug === 'welcome',
    'snapshot is not the reviewed public set: ' + publicNotes.map((note) => note.slug).join(', '),
  );
  const secondTitle = publicNotes.find((note) => note.slug === 'second')!.title;

  const reportPath = join(scratch, '.git', 'publish-report', 'content-report.json');
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
    status: string;
    dropped: { path: string; reason: string }[];
  };
  assert(report.status === 'complete', 'publication report did not complete');
  assert(
    report.dropped.some((item) => item.path === 'private.md' && item.reason === 'excluded-by-frontmatter'),
    'frontmatter exclusion is absent from the private report',
  );
  assert(
    report.dropped.some((item) => item.path === 'drafts/roadmap.md' && item.reason === 'excluded-by-pattern'),
    'pattern exclusion is absent from the private report',
  );

  return { welcome, assetFiles, publicNotes, secondTitle, reportPath };
}

/** Verify opt-in R2 media publishing, conditional reuse, and absolute HTTPS image rendering via R2Fake. */
async function verifyPackagedR2Phase(binary: string, scratch: string): Promise<void> {
  const installedSigner = [
    join(scratch, 'node_modules', 'aws4fetch', 'package.json'),
    join(scratch, 'node_modules', ...MANIFEST.name.split('/'), 'node_modules', 'aws4fetch', 'package.json'),
  ].find((candidate) => existsSync(candidate));
  assert(installedSigner !== undefined, 'npm did not install the R2 signer with the package');
  const signerManifest = JSON.parse(readFileSync(installedSigner, 'utf8')) as { version?: string };
  assert(signerManifest.version === '1.0.20', 'the tarball installed aws4fetch ' + String(signerManifest.version));

  writeFileSync(
    join(scratch, 'publish.config.yaml'),
    [
      'title: Foreign Garden',
      'origin: https://notes.example.org/',
      'exclude:',
      '  - "drafts/**"',
      'media:',
      '  provider: r2',
      '  bucket: foreign-images',
      '  endpoint: https://r2.invalid',
      '  public_base_url: https://media.invalid',
      '  access_key_id_env: R2_ACCESS_KEY_ID',
      '  secret_access_key_env: R2_SECRET_ACCESS_KEY',
      '',
    ].join('\n'),
    'utf8',
  );

  const mediaFake = new R2Fake({ bucket: 'foreign-images', accessKeyId: 'AKIDSMOKE' });
  const mediaOrigin = await mediaFake.start();
  const mediaTrace = join(scratch, 'media.trace');
  const mediaEnvironment = {
    R2_ACCESS_KEY_ID: 'AKIDSMOKE',
    R2_SECRET_ACCESS_KEY: 'smoke-secret-value',
    ANC_FAKE_ORIGIN: mediaOrigin,
    ANC_NETWORK_TRACE: mediaTrace,
  };
  try {
    const mediaArgs = [
      '--import',
      join(ROOT, 'tests', 'support', 'network-trace.mjs'),
      binary,
      'build',
      '--release',
      '--media',
      'r2',
      '--out',
      'dist-r2',
    ];
    const mediaBuild = await runAsync(NODE, mediaArgs, scratch, mediaEnvironment);
    assert(mediaBuild.status === 0, 'the packaged R2 build failed:\n' + mediaBuild.output);
    assert(!mediaBuild.output.includes('smoke-secret-value'), 'the R2 build printed a credential value');
    const mediaLines = mediaBuild.output.trim().split(/\r?\n/);
    assert(mediaLines.length === 6, 'the packaged R2 build wrote more or fewer than six lines: ' + mediaBuild.output);
    assert(mediaLines[0]?.startsWith('secret scan ok:'), 'the R2 build skipped the secret scan');
    assert(mediaLines[1]?.startsWith('residue scan ok:'), 'the R2 build skipped the residue scan');
    assert(
      mediaLines[2] === 'media: 8 referenced, 8 uploaded, 0 already present, 8 verified',
      'the packaged R2 build published a different object set: ' + mediaLines[2],
    );
    assert(mediaLines[3] === 'site written', 'the R2 build did not report a written site');

    const r2Dist = join(scratch, 'dist-r2');
    const r2Welcome = readFileSync(join(r2Dist, 'notes', 'welcome', 'index.html'), 'utf8');
    const mediaImages = [...r2Welcome.matchAll(/<img src="(https:\/\/media\.invalid\/_assets\/[^"]+)"/g)].map(
      (match) => match[1]!,
    );
    assert(mediaImages.length === 10, 'the packaged R2 page points at ' + mediaImages.length + ' absolute media URLs');
    assert(!r2Welcome.includes('src="/_assets/'), 'the packaged R2 page kept a same-origin image path');
    assert(!r2Welcome.includes('r2.dev'), 'the packaged R2 page used the development-only hostname');
    assert(
      /img-src 'self' data: https:/.test(readFileSync(join(r2Dist, '_headers'), 'utf8')),
      'the packaged R2 output changed the image CSP',
    );

    assert(mediaFake.objects.size === 8, 'the packaged R2 build stored ' + mediaFake.objects.size + ' objects');
    for (const [key, object] of mediaFake.objects) {
      assert(key.startsWith('/_assets/'), 'an object key was not the published asset path: ' + key);
      const name = key.slice('/_assets/'.length);
      const local = readFileSync(join(r2Dist, '_assets', name));
      const digest = createHash('sha256').update(local).digest('hex');
      assert(digest === name.slice(0, 64), 'a local R2 asset does not hash to its content address: ' + name);
      assert(Buffer.compare(Buffer.from(object.bytes), local) === 0, 'a remote object differs from its local asset: ' + name);
    }

    const mediaTraceLines = readFileSync(mediaTrace, 'utf8');
    assert(mediaTraceLines.includes('module:aws4fetch'), 'the packaged R2 build never loaded the shipped signer');
    assert(
      mediaTraceLines.includes('fetch:PUT:https://r2.invalid/foreign-images/_assets/'),
      'the packaged R2 build issued no signed upload',
    );
    assert(
      mediaTraceLines.includes('fetch:GET:https://media.invalid/_assets/'),
      'the packaged R2 build did not verify the public custom domain',
    );

    const repeated = await runAsync(NODE, mediaArgs, scratch, mediaEnvironment);
    assert(repeated.status === 0, 'the repeated packaged R2 build failed:\n' + repeated.output);
    assert(
      repeated.output.includes('media: 8 referenced, 0 uploaded, 8 already present, 8 verified'),
      'the repeated packaged R2 build did not reuse the objects:\n' + repeated.output,
    );
    assert(mediaFake.objects.size === 8, 'the repeated build created another object');

    await verifyR2BrowserPhase(r2Dist, mediaFake.objects);
  } finally {
    await mediaFake.close();
  }
}

/** Verify the packaged `anc media upload`, `check`, and `pull` commands and the offline round trip. */
async function verifyPackagedMediaCli(binary: string, source: string): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'publish-media-cli-'));
  const help = await runAsync(NODE, [binary, 'media', '--help'], scratch, {});
  assert(help.status === 0, 'the packaged media help failed:\n' + help.output);
  for (const command of ['anc media upload', 'anc media check', 'anc media pull']) {
    assert(help.output.includes(command), 'the packaged media help omits ' + command);
  }
  writeFileSync(join(scratch, 'photo.jpg'), readFileSync(join(source, 'media', 'photo-large.jpg')));
  writeFileSync(
    join(scratch, 'publish.config.yaml'),
    [
      'title: Media CLI',
      'media:',
      '  provider: r2',
      '  bucket: foreign-images',
      '  endpoint: https://r2.invalid',
      '  public_base_url: https://media.invalid',
      '  access_key_id_env: R2_ACCESS_KEY_ID',
      '  secret_access_key_env: R2_SECRET_ACCESS_KEY',
      '',
    ].join('\n'),
    'utf8',
  );

  const fake = new R2Fake({ bucket: 'foreign-images', accessKeyId: 'AKIDSMOKE' });
  const origin = await fake.start();
  const trace = join(scratch, 'media-cli.trace');
  const env = {
    R2_ACCESS_KEY_ID: 'AKIDSMOKE',
    R2_SECRET_ACCESS_KEY: 'smoke-secret-value',
    ANC_FAKE_ORIGIN: origin,
    ANC_NETWORK_TRACE: trace,
  };
  const mediaArgs = ['--import', join(ROOT, 'tests', 'support', 'network-trace.mjs'), binary, 'media'];
  try {
    const uploaded = await runAsync(
      NODE,
      [...mediaArgs, 'upload', 'photo.jpg', '--json'],
      scratch,
      env,
    );
    assert(uploaded.status === 0, 'the packaged media upload failed:\n' + uploaded.output);
    assert(!uploaded.output.includes('smoke-secret-value'), 'the packaged media upload printed a credential');
    const item = (JSON.parse(uploaded.output) as { items: { url: string; path: string; mime: string; status: string }[] }).items[0];
    assert(item !== undefined, 'the packaged media upload returned no item');
    assert(item.mime === 'image/webp', 'the packaged media upload did not use the shared WebP pipeline: ' + item.mime);
    assert(item.status === 'uploaded', 'the packaged media upload did not report an upload');
    assert(item.url.startsWith('https://media.invalid/_assets/'), 'the packaged media upload returned a wrong URL: ' + item.url);
    assert(fake.objects.size === 1, 'the packaged media upload stored a different object count');

    const checked = await runAsync(NODE, [...mediaArgs, 'check', '--json'], scratch, env);
    assert(checked.status === 0, 'the packaged media check failed:\n' + checked.output);
    const status = JSON.parse(checked.output) as {
      ok: boolean;
      provider: string;
      region: string;
      addressing: string;
      credentialsValid: boolean;
      existingAssetsChecked: number;
    };
    assert(status.ok && status.credentialsValid, 'the packaged media check did not validate credentials');
    assert(status.provider === 'r2' && status.region === 'auto' && status.addressing === 'path', 'the packaged media check reported the wrong provider, region, or addressing');
    assert(status.existingAssetsChecked === 1, 'the packaged media check did not verify the existing asset');
    assert(!checked.output.includes('smoke-secret-value'), 'the packaged media check printed a credential');

    const note = [
      '# Archived note',
      '',
      'This note is long enough to publish and carries a hosted image.',
      '',
      `![hosted photo](${item.url} "Hosted photo caption")`,
      '',
    ].join('\n');
    writeFileSync(join(scratch, 'archived.md'), note, 'utf8');

    const dry = await runAsync(NODE, [...mediaArgs, 'pull', '--dry-run', '--json'], scratch, env);
    assert(dry.status === 0, 'the packaged media pull dry run failed:\n' + dry.output);
    assert(!existsSync(join(scratch, '_assets')), 'the packaged media pull dry run wrote an asset');
    assert(readFileSync(join(scratch, 'archived.md'), 'utf8') === note, 'the packaged media pull dry run rewrote the note');

    const pulled = await runAsync(NODE, [...mediaArgs, 'pull', '--json'], scratch, env);
    assert(pulled.status === 0, 'the packaged media pull failed:\n' + pulled.output);
    const summary = JSON.parse(pulled.output) as {
      assetsPulled: number;
      referencesRewritten: number;
      dryRun: boolean;
    };
    assert(
      summary.assetsPulled === 1 && summary.referencesRewritten === 1 && summary.dryRun === false,
      'the packaged media pull reported the wrong summary',
    );
    assert(!pulled.output.includes('smoke-secret-value'), 'the packaged media pull printed a credential');
    const rewritten = readFileSync(join(scratch, 'archived.md'), 'utf8');
    assert(/!\[hosted photo\]\(_assets\/[0-9a-f]{64}-photo\.webp "Hosted photo caption"\)/.test(rewritten), rewritten);

    const offlineTrace = join(scratch, 'media-cli-offline.trace');
    const offline = await runAsync(
      NODE,
      ['--import', join(ROOT, 'tests', 'support', 'network-trace.mjs'), binary, 'build', '--content', '.', '--out', 'dist-cli'],
      scratch,
      { ANC_NETWORK_TRACE: offlineTrace },
    );
    assert(offline.status === 0, 'the packaged offline build after pull failed:\n' + offline.output);
    const offlineTraceLines = existsSync(offlineTrace)
      ? readFileSync(offlineTrace, 'utf8').split('\n').filter(Boolean)
      : [];
    assert(!offlineTraceLines.some((line) => line.startsWith('fetch:')), 'the offline build after pull reached the network');
    assert(!offlineTraceLines.includes('module:aws4fetch'), 'the offline build after pull loaded the signer');
    const archivedHtml = readFileSync(join(scratch, 'dist-cli', 'notes', 'archived', 'index.html'), 'utf8');
    assert(archivedHtml.includes('src="/_assets/'), 'the offline build did not publish the pulled asset locally');
  } finally {
    await fake.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** Verify secret-scan and missing-image build failures keep output redacted and preserve the last good `dist/`. */
async function verifyFailurePreservation(
  binary: string,
  scratch: string,
  dist: string,
  welcome: string,
  reportPath: string,
): Promise<void> {
  const planted = 'ghp_4fJ9xQ2mN7vL5sT8yR1cW6kP3dH0bA9eZ7uC';
  const sourcePath = join(scratch, 'welcome.md');
  writeFileSync(sourcePath, readFileSync(sourcePath, 'utf8') + `\ntoken=${planted}\n`, 'utf8');
  const rejected = await runCommand({
    command: [NODE, binary, 'build', '--release'],
    cwd: scratch,
    timeoutMs: SMOKE_TIMEOUT_MS,
  });
  assert(!rejected.timedOut && rejected.status !== 0, 'a release carrying a credential passed the scan');
  const rejectedStreams = rejected.output;
  assert(
    /secret scan found [1-9]\d* findings?/.test(rejectedStreams),
    'release failure did not report a finding count: ' + rejectedStreams.replaceAll(planted, '<REDACTED>'),
  );
  assert(!rejectedStreams.includes(planted), 'release failure printed the matched credential');
  assert(!rejectedStreams.includes('welcome.md'), 'release failure printed the source filename');
  const failedReport = readFileSync(reportPath, 'utf8');
  assert(!failedReport.includes(planted), 'private report preserved the matched credential');
  assert(failedReport.includes('github-pat'), 'private report omitted the sanitized rule id');
  assert(readFileSync(join(dist, 'notes', 'welcome', 'index.html'), 'utf8') === welcome, 'failed release replaced the last good output');

  writeFileSync(sourcePath, readFileSync(sourcePath, 'utf8').replace(/\ntoken=\S+\n?$/, '\n'), 'utf8');
  writeFileSync(
    join(scratch, 'second.md'),
    readFileSync(join(scratch, 'second.md'), 'utf8') + '\n![a file that is not there](media/zzqmissing.png)\n',
    'utf8',
  );
  const imageRejected = await runCommand({
    command: [NODE, binary, 'build', '--release'],
    cwd: scratch,
    timeoutMs: SMOKE_TIMEOUT_MS,
  });
  assert(!imageRejected.timedOut && imageRejected.status !== 0, 'a build whose note embeds a missing image succeeded');
  const imageStreams = imageRejected.output;
  assert(/image reference/.test(imageStreams), 'the failure did not say an image could not be published: ' + imageStreams);
  assert(!imageStreams.includes('zzqmissing'), 'the failure printed the private image path: ' + imageStreams);
  assert(!imageStreams.includes('second.md'), 'the failure printed the note filename: ' + imageStreams);
  assert(
    readFileSync(join(dist, 'notes', 'welcome', 'index.html'), 'utf8') === welcome,
    'a failed build replaced the last good output',
  );
}

async function main(): Promise<number> {
  const packOutput = await run(NODE, [join(ROOT, 'scripts', 'compile-package.ts')], ROOT);
  assert(
    packOutput.includes('tarball: ' + TARBALL),
    'packing current sources did not produce the expected tarball',
  );
  assert(existsSync(TARBALL), 'packing current sources wrote no tarball');
  const scratch = mkdtempSync(join(tmpdir(), 'publish-adoption-'));
  try {
    await seedForeignCorpus(scratch);

    await run('git', ['init', '--quiet'], scratch);
    await run('git', ['config', 'user.name', 'Release Smoke'], scratch);
    await run('git', ['config', 'user.email', 'release-smoke@example.invalid'], scratch);
    await runNpm(['install', TARBALL, '--no-audit', '--no-fund'], scratch);

    const binary = join(scratch, 'node_modules', ...MANIFEST.name.split('/'), 'bin', 'anc.mjs');
    assert(existsSync(binary), 'npm did not install the shipped binary');
    const initOutput = await run(NODE, [binary, 'init'], scratch);
    assert(initOutput.includes('publish.config.yaml: written'), 'init did not create its configuration template');
    assert(readFileSync(join(scratch, '.gitignore'), 'utf8').includes('/dist/'), 'init did not ignore the build output');

    writeFileSync(
      join(scratch, 'publish.config.yaml'),
      'title: Foreign Garden\norigin: https://notes.example.org/\nexclude:\n  - "drafts/**"\nllms: true\n',
      'utf8',
    );
    const reviewOutput = await run(NODE, [binary, 'review'], scratch);
    assert(reviewOutput.includes('publish set review written: 2 notes'), 'review did not record the public set');
    await run('git', ['add', '--', '.publish-set.json'], scratch);
    await run('git', ['commit', '--quiet', '-m', 'review publish set'], scratch);
    const buildOutput = await run(NODE, [binary, 'build', '--release'], scratch);
    const lines = buildOutput.trim().split(/\r?\n/);
    assert(lines.length === 5, 'release build wrote more or fewer than its five documented lines: ' + buildOutput);
    assert(lines[0]?.startsWith('secret scan ok:'), 'release build did not finish its secret scan');
    assert(lines[1]?.startsWith('residue scan ok:'), 'build did not finish its residue scan');
    assert(lines[2] === 'site written', 'build did not report a written site');
    assert(lines[3]?.includes('2 published'), 'build did not publish exactly the public fixture notes');
    assert(lines[4]?.startsWith('report:'), 'build did not point to its private report');

    const dist = join(scratch, 'dist');
    const { welcome, assetFiles, publicNotes, secondTitle, reportPath } = verifyBuiltArtifact(scratch, dist);

    // --- Real browser: the foreign artifact's own Worker, WASM, and snapshot ---
    await verifySameOriginBrowserPhase({ dist, assetFiles, publicNotes, secondTitle });

    // --- The shipped preview accepts this exact output, and only on loopback ---
    await checkShippedPreview(binary, scratch);

    // --- Optional R2 media: the packaged signer, conditional uploads, and
    // absolute custom-domain HTML, over a local protocol fake ---
    await verifyPackagedR2Phase(binary, scratch);

    // --- Secret scan and missing-image failures keep output redacted and preserve `dist/` ---
    await verifyFailurePreservation(binary, scratch, dist, welcome, reportPath);

    // --- Packaged media CLI: upload, check, pull, and the offline round trip ---
    await verifyPackagedMediaCli(binary, scratch);

    console.log('tarball adoption smoke ok: 2 published notes, 2 withheld notes, 8 images');
    console.log('tarball: ' + basename(TARBALL));
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return realpathSync.native(invoked) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isDirectRun()) process.exitCode = await main();
