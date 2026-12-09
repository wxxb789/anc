/**
 * A local S3/R2 protocol fake for the optional media publisher's failure gates.
 *
 * It speaks the three operations the design names — `HEAD`, `PUT`, `GET` — over
 * a real `node:http` server, so the publisher is exercised through its actual
 * request layer rather than a mocked `fetch`. Tests choose per-request
 * misbehaviour with the action callbacks; the default is a correct,
 * strongly-consistent bucket.
 *
 * The fake enforces the parts of the protocol the publisher relies on:
 * `If-None-Match: *` is required on `PUT`, the signature must name the expected
 * access key ID, `Content-MD5` must match the received bytes, and an existing
 * object answers `412` rather than being overwritten. Those checks are what let
 * a test distinguish "the publisher sent the right request" from "the test
 * believed it would".
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** What a `PUT` should do for one attempt. */
export type PutAction =
  | { readonly kind: 'store' }
  /** Commit, then destroy the connection before the response. */
  | { readonly kind: 'store-then-drop' }
  /** Destroy the connection without committing. */
  | { readonly kind: 'drop' }
  /** Commit, then leave the response open until the client times out. */
  | { readonly kind: 'store-then-hang' }
  /** Leave the response open without committing. */
  | { readonly kind: 'hang' }
  /** Read part of the body, then destroy the connection. */
  | { readonly kind: 'partial' }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'redirect'; readonly location: string }
  /** Store bytes other than the request body, under the requested key. */
  | { readonly kind: 'store-substitute'; readonly bytes: Buffer; readonly contentType: string };

/**
 * A body written in chunks with no `Content-Length`, as a chunked origin may.
 * `streamedBytes` records how much the fake managed to write before the client
 * went away.
 */
export interface StreamAction {
  readonly kind: 'stream';
  readonly body: Buffer;
  readonly chunkBytes?: number;
  readonly contentType?: string;
}

/** What an S3 `GET` should do for one attempt. */
export type S3GetAction =
  | { readonly kind: 'normal' }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'drop' }
  | { readonly kind: 'redirect'; readonly location: string }
  | StreamAction;

/** What a bucket listing `GET` should do. */
export type ListAction =
  | { readonly kind: 'normal' }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'redirect'; readonly location: string }
  | { readonly kind: 'body'; readonly body: string; readonly contentType: string };

/** What a public custom-domain `GET` should do for one attempt. */
export type PublicAction =
  | { readonly kind: 'normal' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'wrong-bytes'; readonly bytes: Buffer }
  | { readonly kind: 'wrong-type'; readonly contentType: string }
  | { readonly kind: 'redirect'; readonly location: string }
  | { readonly kind: 'drop' }
  | StreamAction;

/** One object as the fake holds it. */
export interface StoredObject {
  readonly bytes: Buffer;
  readonly contentType: string;
  readonly cacheControl: string;
}

/** One received request, reduced to what a test can assert without secrets. */
export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  /** The `Host` header, which decides path-style versus virtual-hosted routing. */
  readonly host: string;
  readonly authorization: string;
  readonly ifNoneMatch: string | undefined;
  readonly contentType: string | undefined;
  readonly cacheControl: string | undefined;
  readonly contentMd5: string | undefined;
  readonly bodyDigest: string | undefined;
}

/** A fake bucket with controllable failure points. */
export class R2Fake {
  readonly objects = new Map<string, StoredObject>();
  readonly requests: FakeRequest[] = [];
  readonly putBodies: string[] = [];
  /** Bytes a `stream` action wrote per request path before the client left. */
  readonly streamedBytes = new Map<string, number>();

  /** The bucket name the S3 routes are scoped to. */
  readonly bucket: string;
  /** The access key ID the `Authorization` header must name. */
  readonly accessKeyId: string;

  /** Choose the action for a `PUT`; the default is `store`. */
  putAction: (objectPath: string, attempt: number) => PutAction = () => ({ kind: 'store' });
  /** Choose the action for an S3 `GET`; the default is `normal`. */
  s3GetAction: (objectPath: string, attempt: number) => S3GetAction = () => ({ kind: 'normal' });
  /** Choose the action for a bucket listing; the default is `normal`. */
  listAction: () => ListAction = () => ({ kind: 'normal' });
  /** Choose the action for a public `GET`; the default is `normal`. */
  publicAction: (objectPath: string, attempt: number) => PublicAction = () => ({ kind: 'normal' });
  /** Answer every request with this status before routing, when set. */
  rejectStatus: number | undefined;

  private readonly attempts = new Map<string, number>();
  private readonly server: Server;
  private readonly hanging = new Set<ServerResponse>();
  private origin = '';

  constructor(options: { bucket: string; accessKeyId: string }) {
    this.bucket = options.bucket;
    this.accessKeyId = options.accessKeyId;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        // The client saw a dropped connection; the test's assertion is about
        // the publisher's behaviour, not this fake's error handling.
        if (!response.headersSent) response.statusCode = 500;
        response.end();
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('the fake did not bind a TCP port');
    this.origin = `http://127.0.0.1:${address.port}`;
    return this.origin;
  }

  get base(): string {
    return this.origin;
  }

  async close(): Promise<void> {
    for (const response of this.hanging) response.destroy();
    this.hanging.clear();
    // Fetch keeps idle sockets alive; `close()` alone would wait for the
    // keep-alive timeout after every test.
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Every object path the fake was asked to store or replace. */
  putPaths(): string[] {
    return this.requests.filter((request) => request.method === 'PUT').map((request) => request.path);
  }

  /** The number of `PUT` requests for one object path. */
  putsFor(objectPath: string): number {
    return this.requests.filter(
      (request) => request.method === 'PUT' && this.objectPathOf(request) === objectPath,
    ).length;
  }

  private objectPathOf(request: FakeRequest): string | undefined {
    const pathname = request.path.split('?', 1)[0]!;
    if (request.host.startsWith(`${this.bucket}.`)) return decodeVirtualPath(pathname);
    return decodePath(pathname, this.bucket);
  }

  private attempt(key: string): number {
    const count = (this.attempts.get(key) ?? 0) + 1;
    this.attempts.set(key, count);
    return count;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.origin);
    const pathname = url.pathname;
    const host = String(request.headers.host ?? '');
    const virtual = host.startsWith(`${this.bucket}.`);

    if (this.rejectStatus !== undefined) {
      this.record(request, pathname, undefined);
      await drain(request);
      response.statusCode = this.rejectStatus;
      response.end();
      return;
    }

    const listRoot = virtual
      ? pathname === '/'
      : pathname === `/${this.bucket}` || pathname === `/${this.bucket}/`;
    if (
      listRoot &&
      request.method === 'GET' &&
      url.searchParams.get('list-type') === '2'
    ) {
      await this.handleList(request, response, url);
      return;
    }

    if (virtual) {
      const objectPath = decodeVirtualPath(pathname);
      if (objectPath === undefined) {
        await drain(request);
        response.statusCode = 400;
        response.end();
        return;
      }
      if (request.method === 'PUT') await this.handlePut(request, response, objectPath);
      else if (request.method === 'GET') {
        await this.handleS3Get(request, response, objectPath, pathname);
      } else if (request.method === 'HEAD') {
        await this.handleHead(request, response, objectPath, pathname);
      } else {
        this.record(request, pathname, undefined);
        await drain(request);
        response.statusCode = 405;
        response.end();
      }
      return;
    }

    const bucketPrefix = `/${this.bucket}/`;
    if (pathname.startsWith(bucketPrefix)) {
      const objectPath = decodePath(pathname, this.bucket);
      if (objectPath === undefined) {
        await drain(request);
        response.statusCode = 400;
        response.end();
        return;
      }
      if (request.method === 'PUT') await this.handlePut(request, response, objectPath);
      else if (request.method === 'GET') await this.handleS3Get(request, response, objectPath, pathname);
      else if (request.method === 'HEAD') await this.handleHead(request, response, objectPath, pathname);
      else {
        this.record(request, pathname, undefined);
        await drain(request);
        response.statusCode = 405;
        response.end();
      }
      return;
    }

    const publicPath = decodeURIComponent(pathname);
    if (request.method === 'GET' || request.method === 'HEAD') {
      await this.handlePublic(request, response, publicPath, pathname);
      return;
    }

    this.record(request, pathname, undefined);
    await drain(request);
    response.statusCode = 405;
    response.end();
  }

  private async handleList(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    this.record(request, `${url.pathname}${url.search}`, undefined);
    const authorization = String(request.headers['authorization'] ?? '');
    if (!authorization.includes(`Credential=${this.accessKeyId}/`)) {
      response.statusCode = authorization === '' ? 401 : 403;
      response.end();
      return;
    }
    const action = this.listAction();
    if (action.kind === 'status') {
      response.statusCode = action.status;
      response.end();
      return;
    }
    if (action.kind === 'redirect') {
      response.statusCode = 307;
      response.setHeader('Location', action.location);
      response.end();
      return;
    }
    if (action.kind === 'body') {
      response.statusCode = 200;
      response.setHeader('Content-Type', action.contentType);
      response.end(action.body);
      return;
    }
    const prefix = url.searchParams.get('prefix') ?? '';
    const maxKeys = Math.max(0, Number(url.searchParams.get('max-keys') ?? '1000'));
    const keys = [...this.objects.keys()]
      .map((key) => key.replace(/^\//, ''))
      .filter((key) => key.startsWith(prefix))
      .sort()
      .slice(0, maxKeys);
    const contents = keys
      .map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`)
      .join('');
    response.statusCode = 200;
    response.setHeader('Content-Type', 'application/xml');
    response.end(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Name>${escapeXml(this.bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
        `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
    );
  }

  private record(request: IncomingMessage, path: string, bodyDigest: string | undefined): void {
    this.requests.push({
      method: request.method ?? '',
      path,
      host: String(request.headers.host ?? ''),
      authorization: String(request.headers['authorization'] ?? ''),
      ifNoneMatch:
        typeof request.headers['if-none-match'] === 'string' ? request.headers['if-none-match'] : undefined,
      contentType:
        typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined,
      cacheControl:
        typeof request.headers['cache-control'] === 'string' ? request.headers['cache-control'] : undefined,
      contentMd5:
        typeof request.headers['content-md5'] === 'string' ? request.headers['content-md5'] : undefined,
      bodyDigest,
    });
  }

  private async handlePut(
    request: IncomingMessage,
    response: ServerResponse,
    objectPath: string,
  ): Promise<void> {
    const attempt = this.attempt(objectPath);
    const action = this.putAction(objectPath, attempt);

    // A partial upload is the one action that must interrupt the body, so it
    // decides before the fake waits for a complete request.
    if (action.kind === 'partial') {
      this.record(request, request.url ?? objectPath, undefined);
      request.once('data', () => request.socket.destroy());
      request.resume();
      return;
    }

    const body = await readBody(request);
    const digest = createHash('sha256').update(body).digest('hex');
    this.record(request, request.url ?? objectPath, digest);
    this.putBodies.push(digest);

    // The three request properties the publisher is required to send. The fake
    // answers as a real bucket would rather than accepting a request that would
    // not have worked against R2.
    if (!String(request.headers['authorization'] ?? '').includes(`Credential=${this.accessKeyId}/`)) {
      response.statusCode = request.headers['authorization'] === undefined ? 401 : 403;
      response.end();
      return;
    }
    if (request.headers['if-none-match'] !== '*') {
      response.statusCode = 428;
      response.end();
      return;
    }
    const declared = request.headers['content-md5'];
    const expected = createHash('md5').update(body).digest('base64');
    if (typeof declared !== 'string' || declared !== expected) {
      response.statusCode = 400;
      response.end();
      return;
    }

    switch (action.kind) {
      case 'status':
        response.statusCode = action.status;
        response.end();
        return;
      case 'redirect':
        response.statusCode = 307;
        response.setHeader('Location', action.location);
        response.end();
        return;
      case 'drop':
        request.socket.destroy();
        return;
      case 'hang':
        this.hang(response);
        return;
      case 'store-then-drop':
        this.store(objectPath, body, request);
        request.socket.destroy();
        return;
      case 'store-then-hang':
        this.store(objectPath, body, request);
        this.hang(response);
        return;
      case 'store-substitute':
        this.objects.set(objectPath, {
          bytes: action.bytes,
          contentType: action.contentType,
          cacheControl: String(request.headers['cache-control'] ?? ''),
        });
        response.statusCode = 200;
        response.end();
        return;
      case 'store':
        if (this.objects.has(objectPath)) {
          response.statusCode = 412;
          response.end();
          return;
        }
        this.store(objectPath, body, request);
        response.statusCode = 200;
        response.end();
        return;
    }
  }

  private store(objectPath: string, body: Buffer, request: IncomingMessage): void {
    this.objects.set(objectPath, {
      bytes: Buffer.from(body),
      contentType: String(request.headers['content-type'] ?? 'application/octet-stream'),
      cacheControl: String(request.headers['cache-control'] ?? ''),
    });
  }

  private hang(response: ServerResponse): void {
    this.hanging.add(response);
    response.once('close', () => this.hanging.delete(response));
  }

  private async handleS3Get(
    request: IncomingMessage,
    response: ServerResponse,
    objectPath: string,
    path: string,
  ): Promise<void> {
    this.record(request, path, undefined);
    const attempt = this.attempt(`get:${objectPath}`);
    const action = this.s3GetAction(objectPath, attempt);
    if (action.kind === 'status') {
      response.statusCode = action.status;
      response.end();
      return;
    }
    if (action.kind === 'drop') {
      request.socket.destroy();
      return;
    }
    if (action.kind === 'redirect') {
      response.statusCode = 307;
      response.setHeader('Location', action.location);
      response.end();
      return;
    }
    if (action.kind === 'stream') {
      await this.streamWithoutLength(response, path, action);
      return;
    }
    this.sendStored(response, objectPath);
  }

  private async handleHead(
    request: IncomingMessage,
    response: ServerResponse,
    objectPath: string,
    path: string,
  ): Promise<void> {
    this.record(request, path, undefined);
    const object = this.objects.get(objectPath);
    if (object === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.statusCode = 200;
    response.setHeader('Content-Type', object.contentType);
    response.setHeader('Cache-Control', object.cacheControl);
    response.setHeader('Content-Length', String(object.bytes.length));
    response.end();
  }

  private async handlePublic(
    request: IncomingMessage,
    response: ServerResponse,
    objectPath: string,
    path: string,
  ): Promise<void> {
    this.record(request, path, undefined);
    const attempt = this.attempt(`public:${objectPath}`);
    const action = this.publicAction(objectPath, attempt);
    switch (action.kind) {
      case 'not-found':
        response.statusCode = 404;
        response.end();
        return;
      case 'status':
        response.statusCode = action.status;
        response.end();
        return;
      case 'drop':
        request.socket.destroy();
        return;
      case 'redirect':
        response.statusCode = 302;
        response.setHeader('Location', action.location);
        response.end();
        return;
      case 'wrong-bytes': {
        const object = this.objects.get(objectPath);
        response.statusCode = 200;
        response.setHeader('Content-Type', object?.contentType ?? 'application/octet-stream');
        response.setHeader('Content-Length', String(action.bytes.length));
        response.end(request.method === 'HEAD' ? undefined : action.bytes);
        return;
      }
      case 'wrong-type': {
        const object = this.objects.get(objectPath);
        response.statusCode = object === undefined ? 404 : 200;
        response.setHeader('Content-Type', action.contentType);
        if (object !== undefined) {
          response.setHeader('Content-Length', String(object.bytes.length));
          response.end(request.method === 'HEAD' ? undefined : object.bytes);
        } else {
          response.end();
        }
        return;
      }
      case 'stream':
        await this.streamWithoutLength(response, path, action);
        return;
      case 'normal':
        this.sendStored(response, objectPath, request.method === 'HEAD');
        return;
    }
  }

  /**
   * Write a body with no `Content-Length`, in chunks and under backpressure.
   * Queueing the whole buffer would let the fake itself mask a client that
   * never cancelled; respecting `drain` makes the recorded byte count evidence
   * that the client stopped reading.
   */
  private streamWithoutLength(response: ServerResponse, path: string, action: StreamAction): Promise<void> {
    response.statusCode = 200;
    response.setHeader('Content-Type', action.contentType ?? 'application/octet-stream');
    // Deliberately no `Content-Length`: the client cannot size it in advance.
    const chunkBytes = Math.max(1, action.chunkBytes ?? 64 * 1024);
    const streamed = Promise.withResolvers<void>();
    let offset = 0;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      streamed.resolve();
    };
    response.once('close', finish);
    const writeNext = (): void => {
      while (!finished && offset < action.body.length) {
        const chunk = action.body.subarray(offset, Math.min(offset + chunkBytes, action.body.length));
        offset += chunk.length;
        this.streamedBytes.set(path, (this.streamedBytes.get(path) ?? 0) + chunk.length);
        if (!response.write(chunk)) {
          response.once('drain', writeNext);
          return;
        }
      }
      if (!finished) {
        response.end();
        finish();
      }
    };
    writeNext();
    return streamed.promise;
  }

  private sendStored(response: ServerResponse, objectPath: string, head = false): void {
    const object = this.objects.get(objectPath);
    if (object === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.statusCode = 200;
    response.setHeader('Content-Type', object.contentType);
    response.setHeader('Cache-Control', object.cacheControl);
    response.setHeader('Content-Length', String(object.bytes.length));
    response.end(head ? undefined : object.bytes);
  }
}

/** Escape one XML text node. */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Read a request body completely. */
async function readBody(request: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('the fake received a body over its test bound');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Drain a request body without keeping it. */
async function drain(request: IncomingMessage): Promise<void> {
  for await (const _chunk of request) {
    // Discard: this request is being refused.
  }
}

/** The S3 object path from a bucket-scoped URL path, decoded once. */
function decodePath(pathname: string, bucket: string): string | undefined {
  const prefix = `/${bucket}/`;
  if (!pathname.startsWith(prefix)) return undefined;
  try {
    return `/${decodeURIComponent(pathname.slice(prefix.length))}`;
  } catch {
    return undefined;
  }
}

/** The object path of a virtual-hosted request, whose path is always bucket-relative. */
function decodeVirtualPath(pathname: string): string | undefined {
  try {
    return `/${decodeURIComponent(pathname.replace(/^\//, ''))}`;
  } catch {
    return undefined;
  }
}
