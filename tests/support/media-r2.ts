/** Shared fixtures for the media publisher gates: test credentials, the fake, and child-process traces. */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import type { MediaConfig } from '../../scripts/load-config.ts';
import type { MediaPublishLimits } from '../../scripts/media-client.ts';
import { R2Fake } from './r2-fake.ts';

export const BUCKET = 'my-images';
export const ACCESS_KEY_ID = 'AKIDEXAMPLE';
export const SECRET_ACCESS_KEY = 'not-a-real-secret-value';

/** A publisher budget small enough for fault injection to finish quickly. */
export const FAST: MediaPublishLimits = {
  concurrency: 2,
  attempts: 3,
  requestTimeoutMs: 1_000,
  retryDelayMs: 1,
  maxObjectBytes: 4 * 1024 * 1024,
};

/** A config pointing straight at the fake over HTTP, which the loader itself would refuse. */
export function fakeConfig(origin: string, overrides: Partial<MediaConfig> = {}): MediaConfig {
  return {
    provider: 's3',
    region: 'us-east-1',
    addressing: 'path',
    bucket: BUCKET,
    endpoint: origin,
    publicBaseUrl: origin,
    accessKeyIdEnv: 'MEDIA_ACCESS_KEY_ID',
    secretAccessKeyEnv: 'MEDIA_SECRET_ACCESS_KEY',
    ...overrides,
  };
}

/** The HTTPS-valid `publish.config.yaml` text whose two hosts are mapped to the fake. */
export function mediaYaml(provider: 'r2' | 's3', extra = ''): string {
  return `title: Notes
origin: https://notes.example.org/
media:
  provider: ${provider}
${provider === 's3' ? '  region: us-east-1\n' : ''}  bucket: ${BUCKET}
  endpoint: https://r2.invalid
  public_base_url: https://media.invalid
  access_key_id_env: MEDIA_ACCESS_KEY_ID
  secret_access_key_env: MEDIA_SECRET_ACCESS_KEY
${extra}`;
}

export const CREDENTIAL_ENV = {
  MEDIA_ACCESS_KEY_ID: ACCESS_KEY_ID,
  MEDIA_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
} as const;

/** Run `body` against a started fake, closing it however the body returns. */
export async function withFake(body: (fake: R2Fake, origin: string) => Promise<void>): Promise<void> {
  const fake = new R2Fake({ bucket: BUCKET, accessKeyId: ACCESS_KEY_ID });
  const origin = await fake.start();
  try {
    await body(fake, origin);
  } finally {
    await fake.close();
  }
}

/** Every line `network-trace.mjs` recorded, or none. */
export function traceLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
