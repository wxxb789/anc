/**
 * Minimal ambient types for the Bun APIs `.harness/` uses, so `astro check`
 * and `tsc --noEmit` stay pinned to `@types/node` without adding `@types/bun`.
 */

interface BunFileLike {
  readonly size: number;
  slice(begin?: number, end?: number): BunFileLike;
  text(): Promise<string>;
}

interface BunSubprocessLike {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdout: ReadableStream<Uint8Array> | number | null;
  readonly stderr: ReadableStream<Uint8Array> | number | null;
  kill(signal?: number | NodeJS.Signals): void;
}

interface BunSpawnOptionsLike {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: 'ignore' | 'inherit' | 'pipe';
  stdout?: 'ignore' | 'inherit' | 'pipe' | number | BunFileLike;
  stderr?: 'ignore' | 'inherit' | 'pipe' | number | BunFileLike;
  windowsHide?: boolean;
  windowsVerbatimArguments?: boolean;
  detached?: boolean;
  timeout?: number;
}

interface BunSpawnSyncResultLike {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

interface BunGlobLike {
  match(path: string): boolean;
  scanSync(options?: { cwd?: string; dot?: boolean; onlyFiles?: boolean }): IterableIterator<string>;
}

interface BunTranspilerLike {
  transformSync(source: string): string;
  scanImports(source: string): { readonly path: string; readonly kind: string }[];
}

declare const Bun: {
  readonly version: string;
  Transpiler: new (options: { loader: 'ts' | 'js' }) => BunTranspilerLike;
  which(command: string, options?: { PATH?: string; cwd?: string }): string | null;
  file(path: string): BunFileLike;
  spawn(cmd: readonly string[], options?: BunSpawnOptionsLike): BunSubprocessLike;
  spawnSync(cmd: readonly string[], options?: BunSpawnOptionsLike): BunSpawnSyncResultLike;
  Glob: new (pattern: string) => BunGlobLike;
  YAML: { parse(text: string): unknown };
};

/** The runner's concurrent tests, which its `node:test` shim does not offer. */
declare module 'bun:test' {
  type Body = () => void | Promise<void>;
  export const test: {
    (name: string, body: Body, timeoutMs?: number): void;
    concurrent(name: string, body: Body, timeoutMs?: number): void;
  };
  export function beforeAll(body: Body): void;
  export function afterAll(body: Body): void;
}
