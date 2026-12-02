import { createPackageResponse } from '@forgeax/engine-pack/runtime';
import { platformError } from '@forgeax/engine-platform';
import { err, ok, type PackageFetcher, type PackageResponse } from '@forgeax/engine-types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import URL from 'core-js-pure/actual/url/index.js';

type Completion<T = unknown> = {
  readonly success: (value: T) => void;
  readonly fail: (cause: unknown) => void;
};

export interface WechatDownloadFiles {
  mkdir(options: { readonly dirPath: string; readonly recursive: true } & Completion): void;
  readdir(options: { readonly dirPath: string } & Completion<{ readonly files: string[] }>): void;
  readFile(
    options: { readonly filePath: string } & Completion<{ readonly data: ArrayBuffer }>,
  ): void;
  unlink(options: { readonly filePath: string } & Completion): void;
}

export interface WechatCacheFiles extends WechatDownloadFiles {
  stat(
    options: { readonly path: string } & Completion<{
      readonly stats: { readonly size: number; readonly lastModifiedTime: number };
    }>,
  ): void;
  writeFile(options: { readonly filePath: string; readonly data: ArrayBuffer } & Completion): void;
  rename(options: { readonly oldPath: string; readonly newPath: string } & Completion): void;
}

export interface WechatDownloadCacheOptions {
  readonly publicationDigest: string;
  readonly maxBytes: number;
}

const nativeFile = <T>(operation: (completion: Completion<T>) => void): Promise<T> =>
  new Promise((resolve, reject) => operation({ success: resolve, fail: reject }));
const cacheHash = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));
const isInvalidRelativePath = (relative: string): boolean =>
  !relative ||
  /[\\\0]/.test(relative) ||
  relative.split('/').some((part) => !part || part === '.' || part === '..');

function createWechatDownloadCache(
  files: WechatCacheFiles,
  directory: string,
  options: WechatDownloadCacheOptions,
  onError: (cause: unknown) => void,
) {
  if (
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes < 33 ||
    !options.publicationDigest.trim()
  )
    throw new TypeError('cache requires a publication digest and a positive byte budget');
  const entries = new Map<string, { size: number; touched: number }>();
  let initialized = false;
  let queue = Promise.resolve();
  const path = (name: string) => `${directory}/${name}`;
  const listDir = () =>
    nativeFile<{ files: string[] }>((done) => files.readdir({ dirPath: directory, ...done }));
  const remove = async (name: string) => {
    await nativeFile((done) => files.unlink({ filePath: path(name), ...done }));
    entries.delete(name);
  };
  const trim = async (reserved: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const budget = options.maxBytes - reserved;
    let bytes = 0;
    for (const entry of entries.values()) {
      bytes += entry.size;
      if (bytes > budget) break;
    }
    if (bytes <= budget) return;
    const oldest = [...entries].sort(
      (a, b) => a[1].touched - b[1].touched || a[0].localeCompare(b[0]),
    );
    let remaining = budget;
    while (oldest.length && (oldest[oldest.length - 1]?.[1].size ?? Infinity) <= remaining)
      remaining -= (oldest.pop() as [string, { size: number }])[1].size;
    for (const [name] of oldest) {
      signal.throwIfAborted();
      await remove(name);
    }
  };
  const initialize = async (signal: AbortSignal) => {
    if (initialized) return;
    signal.throwIfAborted();
    const listing = await listDir();
    signal.throwIfAborted();
    entries.clear();
    for (const name of listing.files) {
      signal.throwIfAborted();
      if (/^[0-9a-f]{64}\.part$/.test(name)) await remove(name);
      else if (/^[0-9a-f]{64}\.bin$/.test(name)) {
        const { stats } = await nativeFile<{ stats: { size: number; lastModifiedTime: number } }>(
          (done) => files.stat({ path: path(name), ...done }),
        );
        signal.throwIfAborted();
        if (
          !Number.isSafeInteger(stats.size) ||
          stats.size < 32 ||
          !Number.isFinite(stats.lastModifiedTime)
        )
          await remove(name);
        else entries.set(name, { size: stats.size, touched: stats.lastModifiedTime });
      }
    }
    await trim(0, signal);
    signal.throwIfAborted();
    initialized = true;
  };
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  return {
    key: (url: string) =>
      cacheHash(new TextEncoder().encode(`${options.publicationDigest}\n${url}`)),
    read: (key: string, signal: AbortSignal) =>
      serial(async (): Promise<Uint8Array | undefined> => {
        signal.throwIfAborted();
        await initialize(signal);
        signal.throwIfAborted();
        const name = `${key}.bin`;
        const entry = entries.get(name);
        if (!entry) return undefined;
        try {
          const { data } = await nativeFile<{ data: ArrayBuffer }>((done) =>
            files.readFile({ filePath: path(name), ...done }),
          );
          signal.throwIfAborted();
          if (
            !(data instanceof ArrayBuffer) ||
            data.byteLength !== entry.size ||
            data.byteLength < 32
          )
            throw new Error('cached download is incomplete');
          const stored = new Uint8Array(data);
          const body = stored.subarray(32);
          if (!sha256(body).every((byte, index) => byte === stored[index]))
            throw new Error('cached download checksum mismatch');
          entry.touched = Date.now();
          return body.slice();
        } catch (cause) {
          if (signal.aborted) throw signal.reason;
          onError(cause);
          await remove(name);
          return undefined;
        }
      }),
    write: (key: string, bytes: Uint8Array, signal: AbortSignal) =>
      serial(async () => {
        signal.throwIfAborted();
        if (bytes.byteLength + 32 > options.maxBytes) return;
        await initialize(signal);
        signal.throwIfAborted();
        const name = `${key}.bin`;
        const staging = `${key}.part`;
        if (entries.has(name)) await remove(name);
        signal.throwIfAborted();
        await trim(bytes.byteLength + 32, signal);
        signal.throwIfAborted();
        const stored = new Uint8Array(bytes.byteLength + 32);
        stored.set(sha256(bytes));
        stored.set(bytes, 32);
        try {
          await nativeFile((done) =>
            files.writeFile({ filePath: path(staging), data: stored.buffer, ...done }),
          );
          signal.throwIfAborted();
          await nativeFile((done) =>
            files.rename({ oldPath: path(staging), newPath: path(name), ...done }),
          );
          entries.set(name, { size: stored.byteLength, touched: Date.now() });
          signal.throwIfAborted();
        } catch (cause) {
          try {
            if ((await listDir()).files.includes(staging)) await remove(staging);
          } catch (cleanup) {
            throw new AggregateError([cause, cleanup], 'download cache write and cleanup failed');
          }
          throw cause;
        }
      }),
  };
}

export interface WechatPackageSource {
  getFileSystemManager(): {
    readFile(options: {
      readonly filePath: string;
      readonly success: (result: { readonly data: ArrayBuffer }) => void;
      readonly fail: (cause: unknown) => void;
    }): void;
    readCompressedFile?(options: {
      readonly filePath: string;
      readonly compressionAlgorithm: 'br';
      readonly success: (result: { readonly data: ArrayBuffer }) => void;
      readonly fail: (cause: unknown) => void;
    }): void;
  };
}

/** Read the producer's package namespace. Downloads and caches keep their own owners. */
export function createWechatPackageFetcher(
  source: WechatPackageSource,
  options: { readonly root: string; readonly baseUrl: string; readonly encoding?: 'br' },
): PackageFetcher {
  const base = new URL(options.baseUrl);
  if (
    !base.pathname.endsWith('/') ||
    base.search ||
    base.hash ||
    !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(options.root)
  )
    throw new TypeError('package root and URL base must name one package directory');
  const root = options.root.replace(/\/$/, '');
  return async (url, init) => {
    init?.signal?.throwIfAborted();
    if (init?.method !== undefined && init.method !== 'GET')
      throw new Error('package files are read-only GET resources');
    const resolved = new URL(url, base);
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname))
      throw new Error(`package URL is outside its published namespace: ${url}`);
    const relative = decodeURIComponent(resolved.pathname.slice(base.pathname.length));
    if (isInvalidRelativePath(relative)) throw new Error(`invalid published package path: ${url}`);
    const logicalPath = root ? `${root}/${relative}` : relative;
    const filePath = options.encoding === 'br' ? `${logicalPath}.br` : logicalPath;
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      let settled = false;
      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        init?.signal?.removeEventListener('abort', abort);
        complete();
      };
      const abort = (): void => finish(() => reject(init?.signal?.reason));
      init?.signal?.addEventListener('abort', abort, { once: true });
      if (init?.signal?.aborted) return abort();
      try {
        const request = {
          filePath,
          success: ({ data }: { readonly data: ArrayBuffer }) =>
            finish(() =>
              data instanceof ArrayBuffer
                ? resolve(data)
                : reject(new Error(`native package read returned non-binary data: ${filePath}`)),
            ),
          fail: (cause: unknown) =>
            finish(() => reject(new Error(`native package read failed: ${filePath}`, { cause }))),
        };
        const files = source.getFileSystemManager();
        if (options.encoding === 'br') {
          if (typeof files.readCompressedFile !== 'function')
            throw new Error('WeChat readCompressedFile is unavailable');
          files.readCompressedFile({ ...request, compressionAlgorithm: 'br' });
        } else files.readFile(request);
      } catch (cause) {
        finish(() => reject(cause));
      }
    });
    init?.signal?.throwIfAborted();
    return createPackageResponse(new Uint8Array(bytes));
  };
}

interface BrotliDownload {
  readonly packedBytes: number;
  readonly decodedBytes: number;
}

interface WechatRemoteFiles extends WechatDownloadFiles {
  stat?: WechatCacheFiles['stat'];
  readCompressedFile?: ReturnType<
    WechatPackageSource['getFileSystemManager']
  >['readCompressedFile'];
}

export interface WechatDownloadSource {
  readonly env: { readonly USER_DATA_PATH: string };
  getFileSystemManager(): WechatRemoteFiles;
  downloadFile(options: {
    readonly url: string;
    readonly filePath: string;
    readonly timeout: number;
    readonly success: (result: { readonly filePath: string; readonly statusCode: number }) => void;
    readonly fail: (cause: unknown) => void;
  }): { abort(): void };
}

export interface WechatRemotePackageOptions {
  readonly baseUrl: string;
  /** Dedicated Host-owned child of wx.env.USER_DATA_PATH for staging and cache files. */
  readonly directory: string;
  readonly timeoutMs?: number;
  readonly cache?: WechatDownloadCacheOptions;
  /** Published sizes for logical files hosted with a .br suffix. Other files use their original URL. */
  readonly brotli?: (relativePath: string) => BrotliDownload | undefined;
  /** Report recoverable filesystem failures and native cleanup that arrives after cancellation. */
  readonly onError: (cause: unknown) => void;
}

const directoryOwners = new WeakMap<WechatDownloadFiles, Set<string>>();

function resolvePublishedDownload(
  base: URL,
  url: string,
  publishedBrotli: WechatRemotePackageOptions['brotli'],
) {
  const resolved = new URL(url, base);
  const relative = decodeURIComponent(resolved.pathname.slice(base.pathname.length));
  if (
    resolved.origin !== base.origin ||
    !resolved.pathname.startsWith(base.pathname) ||
    resolved.username ||
    resolved.password ||
    resolved.search ||
    resolved.hash ||
    isInvalidRelativePath(relative)
  )
    throw new TypeError(`remote package URL is outside its published namespace: ${url}`);
  const brotli = publishedBrotli?.(relative);
  if (brotli) {
    if (
      !Number.isSafeInteger(brotli.packedBytes) ||
      brotli.packedBytes <= 0 ||
      !Number.isSafeInteger(brotli.decodedBytes) ||
      brotli.decodedBytes < 0
    )
      throw new TypeError('invalid published Brotli sizes');
    resolved.pathname += '.br';
  }
  return { url: resolved.href, brotli };
}

type PublishedDownload = ReturnType<typeof resolvePublishedDownload>;
type BinaryRead = { readonly data: ArrayBuffer };

class NativeDownloadReadError extends Error {
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(operation, { cause });
  }
}

function readNativeFile<T>(operation: string, start: Parameters<typeof nativeFile<T>>[0]) {
  return nativeFile<T>(start).catch((cause) => {
    throw new NativeDownloadReadError(operation, cause);
  });
}

async function readDownload(
  files: WechatRemoteFiles,
  filePath: string,
  signal: AbortSignal,
  brotli: BrotliDownload | undefined,
): Promise<Uint8Array> {
  const read = () =>
    readNativeFile<BinaryRead>('FileSystemManager.readFile', (done) =>
      files.readFile({ filePath, ...done }),
    );
  const { data } = brotli
    ? await readBrotliDownload(files, filePath, signal, brotli, read)
    : await read();
  signal.throwIfAborted();
  if (!(data instanceof ArrayBuffer)) throw new TypeError('expected binary file bytes');
  if (brotli && data.byteLength !== brotli.decodedBytes)
    throw new Error('decoded Brotli download size does not match the publication');
  return new Uint8Array(data);
}

async function readBrotliDownload(
  files: WechatRemoteFiles,
  filePath: string,
  signal: AbortSignal,
  brotli: BrotliDownload,
  read: () => Promise<BinaryRead>,
): Promise<BinaryRead> {
  const { stat, readCompressedFile } = files;
  if (typeof stat !== 'function') throw new Error('native Brotli downloads require stat');
  const { stats } = await readNativeFile<{ readonly stats: { readonly size: number } }>(
    'FileSystemManager.stat',
    (done) => stat.call(files, { path: filePath, ...done }),
  );
  signal.throwIfAborted();
  // wx.downloadFile can write decoded HTTP bodies. A distinct decoded size needs no decompressor.
  if (stats.size !== brotli.packedBytes) {
    if (stats.size === brotli.decodedBytes) return read();
    throw new Error('download size does not match the published Brotli or decoded size');
  }
  if (typeof readCompressedFile !== 'function')
    throw new Error('native packed Brotli downloads require readCompressedFile');
  try {
    return await readNativeFile<BinaryRead>('FileSystemManager.readCompressedFile', (done) =>
      readCompressedFile.call(files, { filePath, compressionAlgorithm: 'br', ...done }),
    );
  } catch (cause) {
    signal.throwIfAborted();
    // The sizes can coincide. Only then may a failed decompression be a decoded body.
    if (stats.size !== brotli.decodedBytes) throw cause;
    return read().catch((rawCause) => {
      throw new NativeDownloadReadError(
        'read equal-size Brotli download',
        new AggregateError([cause, rawCause]),
      );
    });
  }
}

/** Read one remote publication namespace through the existing Catalog/Pack contract. */
export function createWechatRemotePackageFetcher(
  source: WechatDownloadSource,
  options: WechatRemotePackageOptions,
): {
  readonly fetch: PackageFetcher;
  dispose(): Promise<void>;
} {
  const base = new URL(options.baseUrl);
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !base.pathname.endsWith('/')
  )
    throw new TypeError(
      'remote package base must be an HTTPS directory without credentials, query or fragment',
    );
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0)
    throw new TypeError('download timeout must be a positive integer');
  const files = source.getFileSystemManager();
  const requiredOps = [
    'mkdir',
    'readdir',
    'readFile',
    'unlink',
    ...(options.cache ? (['stat', 'writeFile', 'rename'] as const) : []),
  ] as const;
  for (const operation of requiredOps) {
    if (typeof (files as WechatCacheFiles)[operation] !== 'function')
      throw platformError('platform-unavailable', { operation: `FileSystemManager.${operation}` })
        .error;
  }
  if (typeof source.downloadFile !== 'function')
    throw platformError('platform-unavailable', { operation: 'wx.downloadFile' }).error;
  const root = `${source.env.USER_DATA_PATH.replace(/\/$/, '')}/`;
  const directory = options.directory.replace(/\/$/, '');
  if (
    !directory.startsWith(root) ||
    !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(directory.slice(root.length))
  )
    throw new TypeError('download directory must be a dedicated child of wx.env.USER_DATA_PATH');
  const directories = directoryOwners.get(files) ?? new Set<string>();
  if (directories.has(directory))
    throw new Error('download directory already has a live Host owner');
  const cache =
    options.cache &&
    createWechatDownloadCache(files as WechatCacheFiles, directory, options.cache, options.onError);
  directories.add(directory);
  directoryOwners.set(files, directories);
  const pending = new Map<AbortController, Promise<PackageResponse>>();
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let preparation: Promise<void> | undefined;
  let nextDownload = 0;
  const nativeFailure = (operation: string, cause: unknown) =>
    platformError('platform-operation-failed', { operation, cause }).error;
  const listDir = () =>
    nativeFile<{ files: string[] }>((done) => files.readdir({ dirPath: directory, ...done }));
  async function discard(path: string): Promise<void> {
    const { files: names } = await listDir();
    if (names.includes(path.slice(directory.length + 1)))
      await nativeFile((done) => files.unlink({ filePath: path, ...done }));
  }
  function prepareDirectory(): Promise<void> {
    if (preparation) return preparation;
    preparation = (async () => {
      const { files: names } = await listDir().catch(async (readCause) => {
        try {
          await nativeFile((done) => files.mkdir({ dirPath: directory, recursive: true, ...done }));
          return await listDir();
        } catch (cause) {
          throw new AggregateError([readCause, cause], 'cannot open or create download directory');
        }
      });
      for (const name of names) {
        if (/^[0-9a-f]{64}-[0-9]+\.download$/.test(name))
          await nativeFile((done) => files.unlink({ filePath: `${directory}/${name}`, ...done }));
      }
    })().catch((cause) => {
      preparation = undefined;
      throw nativeFailure('prepare download directory', cause);
    });
    return preparation;
  }
  async function download(
    publication: PublishedDownload,
    signal: AbortSignal,
    persist: boolean,
    refresh = true,
  ): Promise<PackageResponse> {
    signal.throwIfAborted();
    const { url, brotli } = publication;
    const filePath = `${directory}/${cacheHash(new TextEncoder().encode(url))}-${++nextDownload}.download`;
    let aborted = false;
    let task: { abort(): void } | undefined;
    const downloaded = await new Promise<{ filePath: string; statusCode: number }>(
      (resolve, reject) => {
        let settled = false;
        const finish = (operation: () => void) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', abort);
          operation();
        };
        const abort = () => {
          aborted = true;
          try {
            task?.abort();
          } catch (cause) {
            options.onError(nativeFailure('abort download', cause));
          }
          // The caller rejects immediately at the fetch boundary. Keep the
          // directory lease until the native terminal callback drains its file.
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          finish(() => reject(signal.reason));
          return;
        }
        try {
          task = source.downloadFile({
            url,
            filePath,
            timeout,
            success(result) {
              if (settled) {
                void discard(filePath).catch((cause) =>
                  options.onError(nativeFailure('unlink late download', cause)),
                );
                return;
              }
              finish(() => resolve(result));
            },
            fail: (cause) => finish(() => reject(nativeFailure('wx.downloadFile', cause))),
          });
          if (aborted) abort();
        } catch (cause) {
          finish(() => reject(nativeFailure('wx.downloadFile', cause)));
        }
      },
    ).then(ok, err);
    const outcome = await (async () => {
      signal.throwIfAborted();
      if (!downloaded.ok) throw downloaded.error;
      const result = downloaded.value;
      if (
        !Number.isInteger(result.statusCode) ||
        result.statusCode < 100 ||
        result.statusCode > 599
      )
        throw nativeFailure('wx.downloadFile status', result);
      if (result.filePath !== filePath) throw nativeFailure('wx.downloadFile destination', result);
      if (result.statusCode < 200 || result.statusCode >= 300)
        return createPackageResponse(new Uint8Array(), { status: result.statusCode });
      const bytes = await readDownload(files, filePath, signal, brotli).catch((cause) => {
        if (signal.aborted) throw signal.reason;
        if (cause instanceof NativeDownloadReadError) throw cause;
        throw nativeFailure('read download', cause);
      });
      if (cache && persist) {
        try {
          await cache.write(cache.key(url), bytes, signal);
        } catch (cause) {
          if (signal.aborted) throw signal.reason;
          options.onError(nativeFailure('cache write', cause));
        }
      }
      signal.throwIfAborted();
      return createPackageResponse(bytes);
    })().then(ok, err);
    try {
      await discard(filePath);
    } catch (cause) {
      throw nativeFailure(
        'unlink download',
        outcome.ok
          ? cause
          : new AggregateError(
              [outcome.error, cause],
              'download and temporary file cleanup failed',
            ),
      );
    }
    if (outcome.ok) return outcome.value;
    if (!(outcome.error instanceof NativeDownloadReadError)) throw outcome.error;
    const failure = nativeFailure(outcome.error.operation, outcome.error.cause);
    if (!refresh) throw failure;
    options.onError(failure);
    return download(publication, signal, persist, false);
  }
  const fetch: PackageFetcher = (url, init) => {
    if (disposed)
      return Promise.reject(
        platformError('platform-disposed', { operation: 'remote package read' }).error,
      );
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(init?.signal?.reason);
    init?.signal?.addEventListener('abort', forwardAbort, { once: true });
    if (init?.signal?.aborted) forwardAbort();
    const operation = (async () => {
      controller.signal.throwIfAborted();
      if (init?.method !== undefined && init.method !== 'GET')
        throw new TypeError('remote packages are read-only GET resources');
      if (init && Object.keys(init).some((key) => !['method', 'signal', 'cache'].includes(key)))
        throw new TypeError('remote packages accept only GET and cancellation options');
      if (init?.cache !== undefined && !['default', 'reload', 'no-store'].includes(init.cache))
        throw new TypeError('remote packages support default, reload or no-store cache policy');
      const publication = resolvePublishedDownload(base, url, options.brotli);
      await prepareDirectory();
      controller.signal.throwIfAborted();
      if (cache && init?.cache !== 'reload' && init?.cache !== 'no-store') {
        try {
          const bytes = await cache.read(cache.key(publication.url), controller.signal);
          controller.signal.throwIfAborted();
          if (
            bytes &&
            (!publication.brotli || bytes.byteLength === publication.brotli.decodedBytes)
          )
            return createPackageResponse(bytes);
        } catch (cause) {
          if (controller.signal.aborted) throw controller.signal.reason;
          options.onError(nativeFailure('cache read', cause));
        }
      }
      return download(publication, controller.signal, init?.cache !== 'no-store');
    })();
    pending.set(controller, operation);
    void operation.catch((cause) => {
      if (controller.signal.aborted && cause !== controller.signal.reason) options.onError(cause);
    });
    void operation
      .finally(() => {
        init?.signal?.removeEventListener('abort', forwardAbort);
        pending.delete(controller);
      })
      .catch(() => {});
    // Caller cancellation is immediate; the Host still drains physical file work
    // before retiring its cache lease. A late native read cannot adopt a response.
    return new Promise<PackageResponse>((resolve, reject) => {
      const abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
      if (controller.signal.aborted) abort();
      void operation
        .then(resolve, reject)
        .finally(() => controller.signal.removeEventListener('abort', abort));
    });
  };
  return {
    fetch,
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      const operations = [...pending.values()];
      for (const controller of pending.keys())
        controller.abort(
          platformError('platform-disposed', { operation: 'remote package read' }).error,
        );
      disposal = Promise.allSettled(operations).then(() => {
        directories.delete(directory);
      });
      return disposal;
    },
  };
}
