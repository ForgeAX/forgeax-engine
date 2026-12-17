// Player storage and installed-asset access over the narrow host SPI. The same
// Engine storage contracts the browser and desktop hosts implement; no paths or
// OS conventions here, because the Player owns the data and asset roots.
import {
  createFileStore,
  createRecordStore,
  type FileStore,
  type RecordStore,
  requireStorage,
  StorageError,
} from '@forgeax/engine-platform';
import {
  type PackageFetcher,
  type PackageRequest,
  type PackageResponse,
  sha256,
} from '@forgeax/engine-types';
import type { NativeHostSpi } from './spi.js';

type Bytes = Uint8Array<ArrayBuffer>;
export type NativeDataHost = Pick<NativeHostSpi, 'readData' | 'writeDataAtomic' | 'deleteData'>;
export type NativeAssetHost = Pick<NativeHostSpi, 'readAsset' | 'assetExists'>;

const owned = (bytes: Uint8Array): Bytes =>
  bytes.buffer instanceof ArrayBuffer ? (bytes as Bytes) : new Uint8Array(bytes);

function utf16le(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < value.length; index++)
    view.setUint16(index * 2, value.charCodeAt(index), true);
  return bytes;
}

export interface NativeRecordStoreOptions {
  /** Maps a key to a file name inside the directory. Defaults to a digest of the key. */
  readonly fileName?: (key: string) => string;
  readonly maxBytes?: number;
}

/** Whole-record storage in one directory of the Player data root. Replacement is atomic. */
export function createNativeRecordStore(
  host: NativeDataHost,
  directory: string,
  options: NativeRecordStoreOptions = {},
): RecordStore {
  const maxBytes = options.maxBytes ?? Number.MAX_SAFE_INTEGER;
  function location(key: string): string {
    const name = options.fileName?.(key) ?? `${sha256(utf16le(key))}.bin`;
    requireStorage(/^[a-z0-9_-]+\.[a-z0-9]+$/i.test(name));
    return `${directory}/${name}`;
  }
  return createRecordStore({
    async read(key) {
      const bytes = host.readData(location(key));
      return bytes === null || bytes.byteLength > maxBytes ? undefined : owned(bytes);
    },
    async replace(key, bytes) {
      requireStorage(bytes.byteLength <= maxBytes, 'quota');
      host.writeDataAtomic(location(key), bytes);
    },
    async remove(key) {
      host.deleteData(location(key));
    },
  });
}

/**
 * Sealed binary files in one directory of the Player data root. A writer holds
 * its bytes in memory until `commit`, because the host publishes whole files.
 */
export function createNativeFileStore(
  host: NativeDataHost & Pick<NativeHostSpi, 'getRandomValues'>,
  directory: string,
): FileStore {
  const path = (id: string) => `${directory}/${id}.bin`;
  return createFileStore({
    async open(ref) {
      const bytes = host.readData(path(ref.id));
      if (bytes === null) throw new StorageError('missing');
      requireStorage(bytes.byteLength === ref.byteLength, 'io');
      return {
        async read(offset, target) {
          const end = Math.min(bytes.byteLength, offset + target.byteLength);
          if (end <= offset) return 0;
          target.set(bytes.subarray(offset, end));
          return end - offset;
        },
        async close() {},
      };
    },
    async create(byteLength) {
      const id = Array.from(host.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      let pending: Bytes | undefined = new Uint8Array(byteLength);
      return {
        id,
        async append(offset, bytes) {
          if (pending === undefined) throw new StorageError('closed');
          requireStorage(offset + bytes.byteLength <= pending.byteLength, 'io');
          pending.set(bytes, offset);
        },
        async seal() {
          if (pending === undefined) throw new StorageError('closed');
          host.writeDataAtomic(path(id), pending);
          pending = undefined;
        },
        async discard() {
          pending = undefined;
        },
      };
    },
    async remove(ref) {
      host.deleteData(path(ref.id));
    },
  });
}

/** Complete preference text with atomic replacement; writes are applied in order. */
export function createNativePreferenceStorage(host: NativeDataHost, path: string) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let pending: Promise<void> = Promise.resolve();
  return {
    async read(): Promise<string | null> {
      await pending;
      const bytes = host.readData(path);
      return bytes === null ? null : decoder.decode(bytes);
    },
    write(text: string): Promise<void> {
      const write = pending.then(() => host.writeDataAtomic(path, encoder.encode(text)));
      pending = write.catch(() => {});
      return write;
    },
    flush: (): Promise<void> => pending,
  };
}

export const nativePackageUrl = 'https://forgeax.package/';

function response(status: number, body: Bytes | null, headers: Record<string, string>) {
  const lower = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const bytes = body ?? new Uint8Array(0);
  const text = () => new TextDecoder().decode(bytes);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    json: async () => JSON.parse(text()) as unknown,
    text: async () => text(),
  } satisfies PackageResponse;
}

/** Relative asset path of a package URL, or undefined when it leaves the package. */
function packagePath(input: string): string | undefined {
  const base = new URL(nativePackageUrl);
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    return undefined;
  }
  if (url.origin !== base.origin || url.username || url.password) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  const segments = decoded.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (
    segments.some((segment) => segment === '..' || segment.includes('\\') || segment.includes('\0'))
  )
    return undefined;
  return segments.join('/');
}

/** Serves Catalog, Pack and asset requests from the installed game through the Player asset root. */
export function createNativePackageFetcher(host: NativeAssetHost): PackageFetcher {
  return async (input: string, init?: PackageRequest) => {
    init?.signal?.throwIfAborted();
    const path = packagePath(input);
    if (path === undefined) return response(403, null, {});
    const method = init?.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return response(405, null, {});
    if (path === '' || !host.assetExists(path)) return response(404, null, {});
    const bytes = host.readAsset(path);
    const size = bytes.byteLength;
    const range = Object.entries(init?.headers ?? {}).find(
      ([name]) => name.toLowerCase() === 'range',
    )?.[1];
    const match = range === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = match === null ? 0 : Number(match[1]);
    const end = Math.min(size - 1, match?.[2] ? Number(match[2]) : size - 1);
    if (range !== undefined && (match === null || !Number.isSafeInteger(start) || start > end))
      return response(416, null, { 'Content-Range': `bytes */${size}` });
    const headers: Record<string, string> = {
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    };
    if (range !== undefined) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const status = range === undefined ? 200 : 206;
    if (method === 'HEAD') return response(status, null, headers);
    return response(status, owned(bytes.subarray(start, end + 1)), headers);
  };
}
