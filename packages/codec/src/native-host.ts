import type {
  NativeBasisTranscoderBackend,
  NativeKtx2TranscodeResult,
} from './basis-transcoder.js';

export type MeshoptDecodeMode = 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
export type MeshoptDecodeFilter = 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';

export type DracoTypedArrayName =
  | 'Float32Array'
  | 'Int8Array'
  | 'Uint8Array'
  | 'Int16Array'
  | 'Uint16Array'
  | 'Int32Array'
  | 'Uint32Array';

export interface NativeDracoAttribute {
  readonly name: string;
  readonly itemSize: number;
  readonly arrayType: DracoTypedArrayName | string;
  readonly normalized: boolean;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface NativeDracoIndex {
  readonly count: number;
  readonly arrayType: 'Uint16Array' | 'Uint32Array' | string;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface NativeDracoDecodeResult {
  readonly numPoints: number;
  readonly index: NativeDracoIndex | null;
  readonly attributes: readonly NativeDracoAttribute[];
  readonly data: Uint8Array;
}

/**
 * Unified native codec host bridge (Layer 1/2 C-ABI or Phase 1 N-API).
 * All capabilities are optional; callers check the capability they need and
 * fall back cleanly to Web WASM when absent.
 */
export interface NativeCodecHost extends Partial<NativeBasisTranscoderBackend> {
  readonly unpackNativeKtx2Async?: (bytes: Uint8Array) => Promise<NativeKtx2TranscodeResult>;
  readonly decompressZstdSync?: (bytes: Uint8Array) => Uint8Array;
  readonly decompressZstdAsync?: (bytes: Uint8Array) => Promise<Uint8Array>;
  readonly decodeMeshoptBufferSync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: MeshoptDecodeMode,
    filter?: MeshoptDecodeFilter,
  ) => Uint8Array;
  readonly decodeMeshoptBufferAsync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: MeshoptDecodeMode,
    filter?: MeshoptDecodeFilter,
  ) => Promise<Uint8Array>;
  readonly decodeDracoAsync?: (
    bytes: Uint8Array,
    configJson?: string,
  ) => Promise<NativeDracoDecodeResult>;
}

const NATIVE_CODEC_HOST_SYMBOL = Symbol.for('@forgeax/engine-codec.nativeCodecHost');

interface GlobalCabiCodecSurface {
  readonly codecTranscodeKtx2Sync?: (bytes: Uint8Array, targetFormat: string) => Uint8Array;
  readonly codecTranscodeKtx2Async?: (
    bytes: Uint8Array,
    targetFormat: string,
  ) => Promise<Uint8Array>;
  readonly codecUnpackNativeKtx2Sync?: (bytes: Uint8Array) => Uint8Array;
  readonly codecUnpackNativeKtx2Async?: (bytes: Uint8Array) => Promise<Uint8Array>;
  readonly codecZstdDecompressSync?: (bytes: Uint8Array) => Uint8Array;
  readonly codecZstdDecompressAsync?: (bytes: Uint8Array) => Promise<Uint8Array>;
  readonly codecDecodeMeshoptSync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter: string,
  ) => Uint8Array;
  readonly codecDecodeMeshoptAsync?: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => Promise<Uint8Array>;
  readonly codecDecodeDracoSync?: (bytes: Uint8Array, configJson: string) => Uint8Array;
  readonly codecDecodeDracoAsync?: (bytes: Uint8Array, configJson?: string) => Promise<Uint8Array>;
}

const nativeHostSlot = () =>
  globalThis as unknown as {
    [NATIVE_CODEC_HOST_SYMBOL]?: NativeCodecHost;
    __forgeaxNative?: GlobalCabiCodecSurface;
  };

let cachedAutoHostRef: GlobalCabiCodecSurface | undefined;
let cachedAutoHost: NativeCodecHost | undefined;
let framedTextDecoder: TextDecoder | undefined;

function decodeFramedJson<T>(raw: Uint8Array, label: string): { meta: T; data: Uint8Array } {
  if (raw.byteLength < 4) {
    throw new Error(`Invalid ${label} framed payload (${raw.byteLength} bytes)`);
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const metaLen = dv.getUint32(0, true);
  const metaEnd = 4 + metaLen;
  framedTextDecoder ??= new TextDecoder();
  const meta = JSON.parse(framedTextDecoder.decode(raw.subarray(4, metaEnd))) as T;
  return { meta, data: raw.subarray(metaEnd) };
}

function decodeFramedKtx2Output(raw: Uint8Array, label: string): NativeKtx2TranscodeResult {
  const { meta, data } = decodeFramedJson<{
    format: GPUTextureFormat;
    width: number;
    height: number;
    isSrgb: boolean;
    hasAlpha: boolean;
    levels: readonly { width: number; height: number; byteLength: number }[];
  }>(raw, label);
  return {
    format: meta.format,
    width: meta.width,
    height: meta.height,
    isSrgb: meta.isSrgb,
    hasAlpha: meta.hasAlpha,
    levels: meta.levels.map((l) => ({
      width: l.width,
      height: l.height,
      byteLength: l.byteLength,
    })),
    data,
  };
}

function decodeFramedDracoOutput(raw: Uint8Array): NativeDracoDecodeResult {
  const { meta, data } = decodeFramedJson<Omit<NativeDracoDecodeResult, 'data'>>(
    raw,
    'codecDecodeDraco',
  );
  return {
    numPoints: meta.numPoints,
    index: meta.index ?? null,
    attributes: meta.attributes,
    data,
  };
}

function buildAutoHost(cabi: GlobalCabiCodecSurface): NativeCodecHost | undefined {
  const host: Record<string, unknown> = {};
  let hasAny = false;

  const transcodeAsync = cabi.codecTranscodeKtx2Async;
  const transcodeSync = cabi.codecTranscodeKtx2Sync;
  if (typeof transcodeAsync === 'function' || typeof transcodeSync === 'function') {
    hasAny = true;
    host.transcodeKtx2Async = async (bytes: Uint8Array, targetFormat: GPUTextureFormat) => {
      const raw =
        typeof transcodeAsync === 'function'
          ? await transcodeAsync(bytes, targetFormat)
          : (transcodeSync as (b: Uint8Array, t: string) => Uint8Array)(bytes, targetFormat);
      return decodeFramedKtx2Output(raw, 'codecTranscodeKtx2');
    };
  }
  const unpackAsync = cabi.codecUnpackNativeKtx2Async;
  const unpackSync = cabi.codecUnpackNativeKtx2Sync;
  if (typeof unpackAsync === 'function' || typeof unpackSync === 'function') {
    hasAny = true;
    host.unpackNativeKtx2Async = async (bytes: Uint8Array) => {
      const raw =
        typeof unpackAsync === 'function'
          ? await unpackAsync(bytes)
          : (unpackSync as (b: Uint8Array) => Uint8Array)(bytes);
      return decodeFramedKtx2Output(raw, 'codecUnpackNativeKtx2');
    };
  }
  const zstdSync = cabi.codecZstdDecompressSync;
  const zstdAsync = cabi.codecZstdDecompressAsync;
  if (typeof zstdSync === 'function') {
    hasAny = true;
    host.decompressZstdSync = (bytes: Uint8Array) => zstdSync(bytes);
  }
  if (typeof zstdAsync === 'function' || typeof zstdSync === 'function') {
    hasAny = true;
    host.decompressZstdAsync = async (bytes: Uint8Array) =>
      typeof zstdAsync === 'function'
        ? zstdAsync(bytes)
        : (zstdSync as (b: Uint8Array) => Uint8Array)(bytes);
  }
  const meshoptSync = cabi.codecDecodeMeshoptSync;
  const meshoptAsync = cabi.codecDecodeMeshoptAsync;
  if (typeof meshoptSync === 'function') {
    hasAny = true;
    host.decodeMeshoptBufferSync = (
      count: number,
      stride: number,
      source: Uint8Array,
      mode: MeshoptDecodeMode,
      filter: MeshoptDecodeFilter = 'NONE',
    ) => meshoptSync(count, stride, source, mode, filter);
  }
  if (typeof meshoptAsync === 'function' || typeof meshoptSync === 'function') {
    hasAny = true;
    host.decodeMeshoptBufferAsync = async (
      count: number,
      stride: number,
      source: Uint8Array,
      mode: MeshoptDecodeMode,
      filter: MeshoptDecodeFilter = 'NONE',
    ) =>
      typeof meshoptAsync === 'function'
        ? meshoptAsync(count, stride, source, mode, filter)
        : (
            meshoptSync as (
              c: number,
              s: number,
              src: Uint8Array,
              m: string,
              f: string,
            ) => Uint8Array
          )(count, stride, source, mode, filter);
  }
  const dracoAsync = cabi.codecDecodeDracoAsync;
  const dracoSync = cabi.codecDecodeDracoSync;
  if (typeof dracoAsync === 'function' || typeof dracoSync === 'function') {
    hasAny = true;
    host.decodeDracoAsync = async (bytes: Uint8Array, configJson = '{}') => {
      const raw =
        typeof dracoAsync === 'function'
          ? await dracoAsync(bytes, configJson)
          : (dracoSync as (b: Uint8Array, c: string) => Uint8Array)(bytes, configJson);
      return decodeFramedDracoOutput(raw);
    };
  }

  return hasAny ? (host as NativeCodecHost) : undefined;
}

export function registerNativeCodecHost(host: NativeCodecHost | undefined): void {
  const slot = nativeHostSlot();
  if (host === undefined) delete slot[NATIVE_CODEC_HOST_SYMBOL];
  else slot[NATIVE_CODEC_HOST_SYMBOL] = host;
}

/**
 * Returns the active native codec host, preferring an explicitly registered host
 * and otherwise auto-adapting Layer 2 C-ABI bindings (`globalThis.__forgeaxNative`)
 * when running inside `forgeax-v8-host`. Returns `undefined` on Web.
 */
export function getNativeCodecHost(): NativeCodecHost | undefined {
  const slot = nativeHostSlot();
  const explicit = slot[NATIVE_CODEC_HOST_SYMBOL];
  if (explicit !== undefined) return explicit;
  const cabi = slot.__forgeaxNative;
  if (!cabi || typeof cabi !== 'object') return undefined;
  if (cachedAutoHostRef !== cabi) {
    cachedAutoHostRef = cabi;
    cachedAutoHost = buildAutoHost(cabi);
  }
  return cachedAutoHost;
}

export function hasNativeCodecHost(): boolean {
  return getNativeCodecHost() !== undefined;
}
