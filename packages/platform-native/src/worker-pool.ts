// Bounded Multi-Isolate Worker adapter enforcing the 2-4 Worker Isolate cap
// (prevents 4 GB Pointer Compression cage exhaustion and iOS Jetsam kills).
import type { NativeHostSpi, NativeWorkerHandle, NativeWorkerSpawnOptions } from './spi.js';

export const DEFAULT_MAX_NATIVE_WORKERS = 4;

export interface BoundedWorkerPoolOptions {
  readonly maxWorkers?: number;
}

function normalizeWorkerErrorEvent(ev: unknown): {
  data?: unknown;
  message?: string;
  preventDefault(): void;
  stopPropagation(): void;
} {
  if (ev !== null && typeof ev === 'object') {
    const obj = ev as Record<string, unknown>;
    if (typeof obj.preventDefault !== 'function') obj.preventDefault = () => {};
    if (typeof obj.stopPropagation !== 'function') obj.stopPropagation = () => {};
    return obj as {
      data?: unknown;
      message?: string;
      preventDefault(): void;
      stopPropagation(): void;
    };
  }
  return {
    message: String(ev ?? 'worker error'),
    preventDefault() {},
    stopPropagation() {},
  };
}

function resolveBundledWorkerPath(spi: NativeHostSpi, scriptUrl: string): string {
  let target = scriptUrl;
  if (/^https?:\/\//i.test(target)) {
    try {
      const parsed = new URL(target);
      const locOrigin =
        typeof (globalThis as { location?: { origin?: unknown } }).location?.origin === 'string'
          ? (globalThis as { location: { origin: string } }).location.origin
          : '';
      if (locOrigin && parsed.origin === locOrigin) {
        target = parsed.pathname.replace(/^\/+/, '');
      }
    } catch {
      // Keep original scriptUrl if URL parsing fails.
    }
  } else if (/^file:\/\//i.test(target)) {
    target = target.replace(/^file:\/\//i, '');
  }
  const clean = (target.split(/[?#]/)[0] ?? target).replace(/\\/g, '/');
  const markerMatch = clean.match(/(?:^|\/)(?:dist-[^/]+|bundle)\/(.+)$/);
  const rel = (markerMatch?.[1] ?? clean).replace(/^\/+/, '');
  if (rel.length > 0 && typeof spi.assetExists === 'function') {
    if (spi.assetExists(`bundle/${rel}`)) return `bundle/${rel}`;
    if (spi.assetExists(rel)) return rel;
    if (rel.startsWith('assets/') && rel.length > 'assets/'.length) {
      const stripped = rel.slice('assets/'.length);
      if (spi.assetExists(`bundle/${stripped}`)) return `bundle/${stripped}`;
      if (spi.assetExists(stripped)) return stripped;
    }
  }
  return target;
}

export class NativeWorkerPool {
  private readonly active = new Set<NativeWorkerHandle>();
  private readonly blobRegistry = new Map<string, string>();
  private blobSeq = 0;
  readonly maxWorkers: number;

  constructor(
    private readonly spi: NativeHostSpi,
    options: BoundedWorkerPoolOptions = {},
  ) {
    const requested = options.maxWorkers ?? DEFAULT_MAX_NATIVE_WORKERS;
    this.maxWorkers = Math.max(1, Math.min(requested, Math.max(2, spi.hardwareConcurrency)));
  }

  get activeCount(): number {
    return this.active.size;
  }

  registerBlobUrl(source: string): string {
    const url = `blob:forgeax-native/${++this.blobSeq}`;
    this.blobRegistry.set(url, source);
    return url;
  }

  revokeBlobUrl(url: string): void {
    this.blobRegistry.delete(url);
  }

  spawn(scriptUrl: string, options?: NativeWorkerSpawnOptions): NativeWorkerHandle {
    if (this.active.size >= this.maxWorkers) {
      throw new Error(
        `NativeWorkerPool capacity reached (${this.maxWorkers} concurrent Isolates). Reuse TaskPool workers or move heavy compute to Layer 1 Rust threadpool.`,
      );
    }
    let blobSource = this.blobRegistry.get(scriptUrl);
    if (blobSource === undefined && scriptUrl.startsWith('blob:')) {
      const resolveBlob = (
        globalThis.URL as unknown as {
          _resolveBlob?: (url: string) => { _bytes?: Uint8Array } | undefined;
        }
      )?._resolveBlob;
      const blob = resolveBlob?.(scriptUrl);
      if (blob?._bytes instanceof Uint8Array) {
        blobSource = new TextDecoder().decode(blob._bytes);
      }
    }
    const isBlob = blobSource !== undefined;
    const resolvedTarget = isBlob
      ? (blobSource as string)
      : resolveBundledWorkerPath(this.spi, scriptUrl);
    const raw = this.spi.spawnWorker(resolvedTarget, isBlob, options);
    const errorWrappers = new WeakMap<
      (ev: { data?: unknown; message?: string }) => void,
      (ev: { data?: unknown; message?: string }) => void
    >();
    const wrapped: NativeWorkerHandle = {
      postMessage: (msg, transfer) => raw.postMessage(msg, transfer),
      addEventListener: (type, listener) => {
        if (type === 'error') {
          let fn = errorWrappers.get(listener);
          if (fn === undefined) {
            fn = (ev) => listener(normalizeWorkerErrorEvent(ev));
            errorWrappers.set(listener, fn);
          }
          raw.addEventListener(type, fn);
          return;
        }
        raw.addEventListener(type, listener);
      },
      removeEventListener: (type, listener) => {
        if (type === 'error') {
          raw.removeEventListener(type, errorWrappers.get(listener) ?? listener);
          return;
        }
        raw.removeEventListener(type, listener);
      },
      terminate: () => {
        this.active.delete(wrapped);
        raw.terminate();
      },
    };
    this.active.add(wrapped);
    return wrapped;
  }

  terminateAll(): void {
    for (const w of [...this.active]) {
      w.terminate();
    }
    this.active.clear();
    this.blobRegistry.clear();
  }
}
