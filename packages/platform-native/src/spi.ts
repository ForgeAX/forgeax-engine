// Narrow Service Provider Interface (NativeHostSpi) isolating Layer 3 (`platform-native`)
// from the underlying JS runtime. Phase 1 supplies `NodeHostSpi`; Phase 2 supplies `V8HostSpi`
// with zero rework to upper Web/DOM/Storage/Worker/NativeBridge adapters.
import type { NativeExtensionRegistry } from '@forgeax/engine-native-runtime/cabi';
import type { Result } from '@forgeax/engine-types';

export type NativeOsPlatform = 'darwin' | 'win32' | 'linux' | 'android' | 'ios';

export type NativeBridgeErrorCode =
  | 'bridge-plugin-unavailable'
  | 'bridge-method-failed'
  | 'bridge-invalid-payload'
  | 'bridge-timeout';

export interface NativeBridgeError {
  readonly code: NativeBridgeErrorCode;
  readonly plugin: string;
  readonly method: string;
  readonly message: string;
}

export interface NativeBridgeEvent {
  readonly plugin: string;
  readonly event: string;
  readonly payload: unknown;
}

export interface NativeBridgeTransport {
  hasPlugin(plugin: string): boolean;
  invoke<T = unknown>(
    plugin: string,
    method: string,
    payload?: unknown,
    transfer?: Uint8Array,
  ): Promise<Result<T, NativeBridgeError>>;
  subscribe(listener: (event: NativeBridgeEvent) => void): () => void;
}

export interface NativeWorkerHandle {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: 'message' | 'error',
    listener: (ev: { data?: unknown; message?: string }) => void,
  ): void;
  removeEventListener(
    type: 'message' | 'error',
    listener: (ev: { data?: unknown; message?: string }) => void,
  ): void;
  terminate(): void;
}

export interface NativeWorkerSpawnOptions {
  readonly name?: string;
  readonly type?: 'classic' | 'module';
}

export interface NativeHttpRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

export interface NativeHttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** Final URL after following any HTTP redirects, when reported by the native HTTP stack. */
  readonly finalUrl?: string;
}

export interface NativeVfsByteRange {
  readonly start: number;
  readonly end: number;
}

export interface NativeVfsReadResult {
  readonly status: 200 | 206 | 404 | 416;
  readonly totalLength: number;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly bytes: Uint8Array;
}

export interface NativeHostSpi {
  readonly hostKind: 'node' | 'v8-host' | 'mock';
  readonly platform: NativeOsPlatform;
  /** One-shot display wake for a visible window. Callbacks run on a later host turn. */
  readonly displayClock?: {
    requestAnimationFrame(callback: () => void): number;
    cancelAnimationFrame(id: number): void;
  };
  readonly arch: 'arm64' | 'x64';
  readonly hardwareConcurrency: number;
  readonly observedLogicalCores?: number;
  readonly memoryGiB?: number;
  readonly osVersion?: string;
  readonly deviceModel?: string;
  readonly v8Version?: string;

  // 1. Read-only game assets (Android AAssetManager zero-unpack / Bundle / dist dir)
  readAsset(relPath: string): Uint8Array;
  assetExists(relPath: string): boolean;
  readAssetCandidatesAsync?(
    candidates: readonly string[],
    range?: NativeVfsByteRange | null,
  ): Promise<NativeVfsReadResult>;

  // 2. Writable app data storage (atomic tmp + rename)
  readData(relPath: string): Uint8Array | null;
  writeDataAtomic(relPath: string, bytes: Uint8Array): void;
  deleteData(relPath: string): boolean;
  listData(relDir: string): string[];

  // 3. Lossless structured binary serialization (node:v8 or Layer 2 __v8Serialize/__v8Deserialize)
  serialize(value: unknown): Uint8Array;
  deserialize(bytes: Uint8Array): unknown;

  // 4. Compression (Layer 1 system-io flate2 or host zlib)
  gzipCompress(bytes: Uint8Array): Uint8Array;
  gzipDecompress(bytes: Uint8Array): Uint8Array;

  // 5. Monotonic clock & randomness
  nowMs(): number;
  getRandomValues(target: Uint8Array): Uint8Array;

  // 6. Network (mobile OS OkHttp/NSURLSession via NativeBridge or host fetch)
  httpRequest?(request: NativeHttpRequest): Promise<NativeHttpResponse>;

  // 7. Bounded Multi-Isolate Worker spawning
  spawnWorker(
    scriptPathOrBlobSource: string,
    isBlobSource: boolean,
    options?: NativeWorkerSpawnOptions,
  ): NativeWorkerHandle;

  // 8. In-process NativeBridge (commercial SDKs, IME, touch, lifecycle)
  readonly bridge: NativeBridgeTransport;

  // 9. Game Native Extension Registry SPI (optional; zero game logic in engine core)
  readonly extensions?: NativeExtensionRegistry;
}
