/**
 * The `anc media` command surface: upload, preflight check, and reversible pull.
 *
 * Upload and build publication share `media-preparation.ts` and `media-client.ts`;
 * this module owns argument parsing and the human/JSON output shapes only.
 */

import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { loadConfig, type MediaConfig } from './load-config.ts';
import {
  preflightMedia,
  publishObjects,
  resolveMediaCredentials,
  type StorageObject,
} from './media-client.ts';
import { MEDIA_SOURCE_BYTE_LIMIT, prepareLocalMedia } from './media-preparation.ts';
import { pullMedia, type MediaPullSummary } from './media-pull.ts';
import { BuildFailure } from './write-report.ts';

const MEDIA_USAGE = `anc media — host and archive referenced images

Usage
  anc media upload <file...> [--content <dir>] [--json] [--markdown]
  anc media check [--content <dir>] [--json]
  anc media pull [--content <dir>] [--assets-dir <dir>] [--dry-run] [--json]

Options
  --content <dir>     directory holding publish.config.yaml (default: the working directory)
  --assets-dir <dir>  pull destination under the content directory (default: _assets)
  --dry-run           report planned pull work without writing any file
  --json              structured JSON output
  --markdown          print Markdown image syntax instead of bare URLs (upload only)
  --help, -h          show this message
`;

interface ParsedMedia {
  readonly command: 'upload' | 'check' | 'pull';
  readonly files: readonly string[];
  readonly content: string | undefined;
  readonly assetsDir: string | undefined;
  readonly json: boolean;
  readonly markdown: boolean;
  readonly dryRun: boolean;
}

export interface MediaCliContext {
  readonly cwd?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly write?: (line: string) => void;
}

function parseSubcommand(
  command: ParsedMedia['command'],
  argv: readonly string[],
): ParsedMedia | 'help' {
  const files: string[] = [];
  let content: string | undefined;
  let assetsDir: string | undefined;
  let json = false;
  let markdown = false;
  let dryRun = false;
  let index = 0;
  const takesValue = (flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new BuildFailure('missing-value', `${flag} needs a value\n\n${MEDIA_USAGE}`);
    }
    index += 1;
    return value;
  };
  while (index < argv.length) {
    const argument = argv[index]!;
    if (argument === '--help' || argument === '-h') return 'help';
    if (argument === '--') {
      if (command !== 'upload' && index + 1 < argv.length) {
        throw new BuildFailure(
          'unknown-option',
          `media ${command} does not accept positional arguments\n\n${MEDIA_USAGE}`,
        );
      }
      for (const rest of argv.slice(index + 1)) files.push(rest);
      break;
    }
    if (argument === '--json') {
      json = true;
    } else if (argument === '--markdown' && command === 'upload') {
      markdown = true;
    } else if (argument === '--dry-run' && command === 'pull') {
      dryRun = true;
    } else if (argument === '--content') {
      content = takesValue('--content');
    } else if (argument === '--assets-dir' && command === 'pull') {
      assetsDir = takesValue('--assets-dir');
    } else if (argument.startsWith('-')) {
      throw new BuildFailure('unknown-option', `unrecognised option\n\n${MEDIA_USAGE}`, argument);
    } else if (command === 'upload') {
      files.push(argument);
    } else {
      throw new BuildFailure(
        'unknown-option',
        `media ${command} does not accept positional arguments\n\n${MEDIA_USAGE}`,
      );
    }
    index += 1;
  }

  if (json && markdown) {
    throw new BuildFailure('media-output-mode', '--json and --markdown cannot be combined');
  }
  if (command === 'upload' && files.length === 0) {
    throw new BuildFailure('media-upload-input', 'media upload needs at least one local image path');
  }
  return { command, files, content, assetsDir, json, markdown, dryRun };
}

function parseMediaArguments(argv: readonly string[]): ParsedMedia | 'help' {
  const command = argv[0];
  if (command === undefined || command === '--help' || command === '-h') return 'help';
  if (command !== 'upload' && command !== 'check' && command !== 'pull') {
    throw new BuildFailure('unknown-command', `unrecognised media command\n\n${MEDIA_USAGE}`);
  }
  return parseSubcommand(command, argv.slice(1));
}

function markdownAlt(sourceName: string): string {
  const dot = sourceName.lastIndexOf('.');
  const stem = (dot > 0 ? sourceName.slice(0, dot) : sourceName).trim();
  return (stem === '' ? 'image' : stem).replace(/[\r\n]+/g, ' ').replace(/[\\[\]]/g, '\\$&');
}

interface UploadItem {
  readonly object: StorageObject;
  readonly width: number | null;
  readonly height: number | null;
  readonly sourceName: string;
}

type ResolvedContext = Required<MediaCliContext>;

async function runUpload(
  parsed: ParsedMedia,
  mediaConfig: MediaConfig,
  { cwd, environment, write }: ResolvedContext,
): Promise<number> {
  const credentials = resolveMediaCredentials(mediaConfig, environment);
  const items: UploadItem[] = [];
  const unique = new Map<string, StorageObject>();
  for (const [position, file] of parsed.files.entries()) {
    const absolute = resolve(cwd, file);
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      throw new BuildFailure(
        'media-upload-input',
        `image ${position + 1} could not be read as a regular file`,
        'the input path did not exist',
      );
    }
    if (!info.isFile()) {
      throw new BuildFailure(
        'media-upload-input',
        `image ${position + 1} is not a regular file`,
        'the input path was a symlink, directory, or other non-regular entry',
      );
    }
    if (info.size > MEDIA_SOURCE_BYTE_LIMIT) {
      throw new BuildFailure(
        'media-upload-input',
        `image ${position + 1} exceeds the validated image size budget`,
        `${info.size} bytes, budget ${MEDIA_SOURCE_BYTE_LIMIT}`,
      );
    }
    const bytes = await readFile(absolute);
    const prepared = await prepareLocalMedia(bytes, basename(absolute));
    if (!prepared.ok) {
      throw new BuildFailure(
        'media-image-refused',
        `image ${position + 1} cannot be published (${prepared.reason})`,
        `${prepared.reason}${prepared.detail === undefined ? '' : `: ${prepared.detail}`}`,
      );
    }
    const media = prepared.media;
    const object: StorageObject = {
      path: media.url,
      publicUrl: `${mediaConfig.publicBaseUrl}${media.url}`,
      digest: media.digest,
      mime: media.mime,
      bytes: media.bytes as Buffer<ArrayBuffer>,
    };
    items.push({
      object,
      width: media.displayDimensions?.width ?? media.dimensions?.width ?? null,
      height: media.displayDimensions?.height ?? media.dimensions?.height ?? null,
      sourceName: basename(absolute),
    });
    unique.set(object.path, object);
  }

  const published = await publishObjects(mediaConfig, credentials, [...unique.values()]);
  const status = new Map(published.map((result) => [result.object.path, result.status]));

  if (parsed.json) {
    write(
      JSON.stringify(
        {
          items: items.map((item) => ({
            url: item.object.publicUrl,
            path: item.object.path,
            sha256: item.object.digest,
            bytes: item.object.bytes.length,
            mime: item.object.mime,
            width: item.width,
            height: item.height,
            status: status.get(item.object.path)!,
          })),
        },
        null,
        2,
      ),
    );
  } else if (parsed.markdown) {
    for (const item of items) write(`![${markdownAlt(item.sourceName)}](${item.object.publicUrl})`);
  } else {
    for (const item of items) write(item.object.publicUrl);
  }
  return 0;
}

async function runCheck(
  parsed: ParsedMedia,
  mediaConfig: MediaConfig,
  { environment, write }: ResolvedContext,
): Promise<number> {
  const credentials = resolveMediaCredentials(mediaConfig, environment);
  const result = await preflightMedia(mediaConfig, credentials);
  if (parsed.json) {
    write(JSON.stringify(result, null, 2));
  } else {
    write(
      `media check: ${result.provider} (region ${result.region}, addressing ${result.addressing}), ` +
        `bucket ${result.bucket}`,
    );
    write(`storage endpoint: ${result.endpointReachable ? 'reachable' : 'unreachable'}`);
    write(`credentials: ${result.credentialsValid ? 'valid' : 'rejected'}`);
    write(
      `public base url: ${result.publicBaseUrl} — ${
        result.existingAssetsChecked === 0
          ? 'no existing asset to verify'
          : `${result.existingAssetsChecked} existing asset verified`
      }`,
    );
  }
  return result.ok ? 0 : 1;
}

async function runPull(
  parsed: ParsedMedia,
  mediaConfig: MediaConfig,
  contentDirectory: string,
  { write }: ResolvedContext,
): Promise<number> {
  const summary: MediaPullSummary = await pullMedia(
    {
      contentDirectory,
      assetsDirectory: parsed.assetsDir ?? '_assets',
      dryRun: parsed.dryRun,
    },
    mediaConfig,
  );
  if (parsed.json) {
    write(JSON.stringify(summary, null, 2));
  } else {
    const prefix = summary.dryRun ? 'media pull (dry run)' : 'media pull';
    write(
      `${prefix}: ${summary.filesScanned} files scanned, ${summary.filesRewritten} files rewritten, ` +
        `${summary.assetsPulled} assets ${summary.dryRun ? 'to pull' : 'pulled'}, ` +
        `${summary.assetsReused} already local, ${summary.referencesRewritten} references rewritten`,
    );
  }
  return 0;
}

export async function runMediaCommand(argv: readonly string[], context: MediaCliContext = {}): Promise<number> {
  const resolved: ResolvedContext = {
    write: context.write ?? ((line: string) => console.log(line)),
    cwd: context.cwd ?? process.cwd(),
    environment: context.environment ?? process.env,
  };
  const parsed = parseMediaArguments(argv);
  if (parsed === 'help') {
    resolved.write(MEDIA_USAGE);
    return argv.length === 0 ? 1 : 0;
  }

  const contentDirectory = resolve(resolved.cwd, parsed.content ?? '.');
  if (!existsSync(contentDirectory)) {
    throw new BuildFailure(
      'content-directory-not-found',
      'content directory not found: the directory named by --content does not exist',
      contentDirectory,
    );
  }
  const mediaConfig = loadConfig(contentDirectory).media;
  if (mediaConfig === undefined) {
    throw new BuildFailure(
      'media-config-missing',
      'anc media requires a `media:` table in publish.config.yaml',
    );
  }

  if (parsed.command === 'upload') return runUpload(parsed, mediaConfig, resolved);
  if (parsed.command === 'check') return runCheck(parsed, mediaConfig, resolved);
  return runPull(parsed, mediaConfig, contentDirectory, resolved);
}
