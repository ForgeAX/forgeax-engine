// Installs the minimal standard Web Platform globals onto `globalThis` using ONLY `NativeHostSpi`.
// Zero `node:*` imports; runs identically on Phase 1 NodeHostSpi and Phase 2 V8HostSpi.
import { NativeBridge } from './native-bridge.js';
import type { NativeHostSpi } from './spi.js';
import { createNativeIndexedDB, NativeLocalStorage } from './storage-idb.js';
import { createNativeOpfsStorage } from './storage-opfs.js';
import { readVfsAssetWithFallback } from './web-host/media.js';
import { NativeCSS, patchAbortSignalStatics } from './web-host/web-globals.js';
import { NativeWorkerPool } from './worker-pool.js';

export interface InstallNativeGlobalsOptions {
  readonly spi: NativeHostSpi;
  readonly maxWorkers?: number;
  readonly target?: Record<string, unknown>;
}

export interface InstalledNativeGlobals {
  readonly bridge: NativeBridge;
  readonly localStorage: NativeLocalStorage;
  readonly workerPool: NativeWorkerPool;
  dispose(): void;
}

function createGzipTransformStream(transform: (bytes: Uint8Array) => Uint8Array): {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
} {
  const chunks: Uint8Array[] = [];
  let resolveReadable!: (bytes: Uint8Array) => void;
  let rejectReadable!: (reason: unknown) => void;
  const done = new Promise<Uint8Array>((resolve, reject) => {
    resolveReadable = resolve;
    rejectReadable = reject;
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
    },
    close() {
      try {
        const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        resolveReadable(transform(merged));
      } catch (e) {
        rejectReadable(e);
      }
    },
    abort(reason) {
      rejectReadable(reason);
    },
  });

  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const out = await done;
        if (out.byteLength > 0) controller.enqueue(out);
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
  });

  return { readable, writable };
}

export function installNativeGlobals(options: InstallNativeGlobalsOptions): InstalledNativeGlobals {
  const { spi } = options;
  const g = options.target ?? (globalThis as unknown as Record<string, unknown>);
  const bridge = new NativeBridge(spi.bridge);
  const localStorage = new NativeLocalStorage(spi);
  const indexedDB = createNativeIndexedDB(spi);
  const opfs = createNativeOpfsStorage(spi);
  const workerPool = new NativeWorkerPool(spi, {
    ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
  });

  const define = (key: string, value: unknown) => {
    Object.defineProperty(g, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  };

  define('nativeBridge', bridge);
  define('localStorage', localStorage);
  define('indexedDB', indexedDB);
  define('__FORGEAX_TSL_TEMPLATE_STORE__', {
    loadReadOnlySeed(): string | null {
      try {
        if (!spi.assetExists('shaders/tsl-plan-templates-v1.json')) return null;
        const raw = spi.readAsset('shaders/tsl-plan-templates-v1.json');
        if (!raw || raw.byteLength === 0) return null;
        return new TextDecoder().decode(raw);
      } catch {
        return null;
      }
    },
    load(): string | null {
      try {
        const raw = spi.readData('cache/tsl-plan-templates-v1.json');
        if (!raw || raw.byteLength === 0) return null;
        return new TextDecoder().decode(raw);
      } catch {
        return null;
      }
    },
    save(payload: string): void {
      spi.writeDataAtomic('cache/tsl-plan-templates-v1.json', new TextEncoder().encode(payload));
    },
  });

  // structuredClone backed by lossless V8 serializer/deserializer
  define('structuredClone', (value: unknown) => spi.deserialize(spi.serialize(value)));

  // Standard W3C CSSOM CSS namespace (CSS.escape / CSS.supports) & AbortSignal.timeout/any
  if (typeof g.CSS === 'undefined') {
    define('CSS', NativeCSS);
  }
  patchAbortSignalStatics(g);

  // CompressionStream / DecompressionStream ("gzip") backed by Layer 1 flate2 / SPI
  if (typeof ReadableStream !== 'undefined' && typeof WritableStream !== 'undefined') {
    define(
      'DecompressionStream',
      class NativeDecompressionStream {
        readonly readable: ReadableStream<Uint8Array>;
        readonly writable: WritableStream<Uint8Array>;
        constructor(format: string) {
          if (format !== 'gzip') {
            throw new Error(`Unsupported DecompressionStream format: ${format}`);
          }
          const pair = createGzipTransformStream((bytes) => spi.gzipDecompress(bytes));
          this.readable = pair.readable;
          this.writable = pair.writable;
        }
      },
    );
    define(
      'CompressionStream',
      class NativeCompressionStream {
        readonly readable: ReadableStream<Uint8Array>;
        readonly writable: WritableStream<Uint8Array>;
        constructor(format: string) {
          if (format !== 'gzip') {
            throw new Error(`Unsupported CompressionStream format: ${format}`);
          }
          const pair = createGzipTransformStream((bytes) => spi.gzipCompress(bytes));
          this.readable = pair.readable;
          this.writable = pair.writable;
        }
      },
    );
  }

  // Bounded Web Worker constructor
  class NativeWebWorker {
    private readonly handle;
    onmessage: ((ev: { data?: unknown }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;

    constructor(scriptUrl: string | URL, opts?: { name?: string; type?: 'classic' | 'module' }) {
      const urlStr = typeof scriptUrl === 'string' ? scriptUrl : scriptUrl.toString();
      this.handle = workerPool.spawn(urlStr, opts);
      this.handle.addEventListener('message', (ev) => this.onmessage?.(ev));
      this.handle.addEventListener('error', (ev) => this.onerror?.(ev));
    }

    postMessage(message: unknown, transfer?: Transferable[]): void {
      this.handle.postMessage(message, transfer);
    }

    addEventListener(
      type: 'message' | 'error',
      listener: (ev: { data?: unknown; message?: string }) => void,
    ): void {
      this.handle.addEventListener(type, listener);
    }

    removeEventListener(
      type: 'message' | 'error',
      listener: (ev: { data?: unknown; message?: string }) => void,
    ): void {
      this.handle.removeEventListener(type, listener);
    }

    terminate(): void {
      this.handle.terminate();
    }
  }
  define('Worker', NativeWebWorker);

  // Navigator storage (OPFS) + hardwareConcurrency
  const existingNav = (g.navigator as Record<string, unknown> | undefined) ?? {};
  define('navigator', {
    ...existingNav,
    hardwareConcurrency: spi.hardwareConcurrency,
    storage: opfs,
  });

  // Asset-aware fetch helper (serves local bundle paths from SPI VFS; remote URLs via OS httpRequest or upstream fetch)
  const prevFetch = typeof g.fetch === 'function' ? (g.fetch as typeof fetch) : undefined;
  define('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const isRemote = /^https?:\/\//i.test(url);
    if (!isRemote) {
      const rel = url.replace(/^\.?\//, '').split(/[?#]/)[0] ?? '';
      const bytes = readVfsAssetWithFallback(spi, rel);
      if (!bytes) {
        return new Response(null, { status: 404, statusText: 'Not Found' });
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(copy.buffer, { status: 200, statusText: 'OK' });
    }
    if (spi.httpRequest) {
      const body =
        init?.body instanceof Uint8Array
          ? init.body
          : typeof init?.body === 'string'
            ? new TextEncoder().encode(init.body)
            : undefined;
      const resp = await spi.httpRequest({
        url,
        ...(init?.method ? { method: init.method } : {}),
        ...(body ? { body } : {}),
      });
      const copy = new Uint8Array(resp.body.byteLength);
      copy.set(resp.body);
      return new Response(copy.buffer, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
    }
    if (prevFetch) {
      return prevFetch(input, init);
    }
    throw new Error(`No HTTP transport available to fetch ${url}`);
  });

  return {
    bridge,
    localStorage,
    workerPool,
    dispose() {
      workerPool.terminateAll();
    },
  };
}
