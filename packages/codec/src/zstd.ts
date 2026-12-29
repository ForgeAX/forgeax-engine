import type { CodecResult } from './errors.js';
import { codecError } from './errors.js';
import { getNativeCodecHost } from './native-host.js';
import { attachCodecPluginDescriptor } from './plugin-descriptor.js';

type ZstdDecompress = (dat: Uint8Array) => Uint8Array;

/** How the decompressor is loaded. Overridable in tests via {@link _setZstdImporter}. */
type ZstdImporter = () => Promise<ZstdDecompress>;

// Default runtime decoder uses lightweight pure-JS fzstd (~7 KB) so builds
// without an explicit `@forgeax/engine-codec/zstd-wasm` opt-in emit 0 B of
// `@hpcc-js/wasm-zstd` (~246 KB).
const defaultImporter: ZstdImporter = async () => {
  const mod = await import('fzstd');
  return mod.decompress;
};

let importer: ZstdImporter = defaultImporter;

/**
 * Lazy-init singleton: initialized on first call to decompressZstd,
 * shared across concurrent callers (AC-12).
 *
 * null = never attempted, Promise in-flight = init pending,
 * resolved = decompressor ready, rejected = init failed (retry on next call).
 * @internal
 */
let _initPromise: Promise<ZstdDecompress> | null = null;

const getDecompressor = (): Promise<ZstdDecompress> =>
  (_initPromise ??= importer().catch((cause: unknown) => {
    _initPromise = null;
    throw new Error('codec-init-failed', { cause });
  }));

export function _setZstdImporter(next?: ZstdImporter): void {
  importer = next ?? defaultImporter;
  _initPromise = null;
}

async function loadDecompressor(): Promise<CodecResult<ZstdDecompress>> {
  try {
    return { ok: true, value: await getDecompressor() };
  } catch {
    return codecError('codec-init-failed', { stage: 'dynamic-import-fzstd' });
  }
}

/** Default upper bound for one decoded Zstd payload (256 MiB). */
export const DEFAULT_MAX_ZSTD_OUTPUT_BYTES = 256 * 1024 * 1024;

export interface DecompressZstdOptions {
  /** Maximum permitted decoded byte length. Defaults to {@link DEFAULT_MAX_ZSTD_OUTPUT_BYTES}. */
  readonly maxOutputBytes?: number;
}

function resolveMaxOutputBytes(options?: DecompressZstdOptions): CodecResult<number> {
  const limit = options?.maxOutputBytes ?? DEFAULT_MAX_ZSTD_OUTPUT_BYTES;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    return codecError('decompression-failed', {
      reason: `invalid zstd maxOutputBytes limit: ${String(limit)}`,
    });
  }
  return { ok: true, value: limit };
}

function enforceOutputLimit(bytes: Uint8Array, limit: number): CodecResult<Uint8Array> {
  if (bytes.byteLength > limit) {
    return codecError('decompression-failed', {
      reason: `zstd decoded output ${bytes.byteLength} bytes exceeds limit ${limit} bytes`,
    });
  }
  return { ok: true, value: bytes };
}

function tryDecompress(
  decompress: ZstdDecompress,
  bytes: Uint8Array,
  maxOutputBytes: number,
): CodecResult<Uint8Array> {
  try {
    return enforceOutputLimit(decompress(bytes), maxOutputBytes);
  } catch {
    return codecError('decompression-failed', {
      reason: 'zstd decompression failed: corrupt or invalid compressed data',
    });
  }
}

export async function decompressZstd(
  bytes: Uint8Array,
  options?: DecompressZstdOptions,
): Promise<CodecResult<Uint8Array>> {
  const limit = resolveMaxOutputBytes(options);
  if (!limit.ok) return limit;
  const nativeHost = getNativeCodecHost();
  if (nativeHost?.decompressZstdAsync) {
    try {
      return enforceOutputLimit(await nativeHost.decompressZstdAsync(bytes), limit.value);
    } catch {
      return codecError('decompression-failed', {
        reason: 'zstd decompression failed: corrupt or invalid compressed data',
      });
    }
  }
  if (nativeHost?.decompressZstdSync) {
    return tryDecompress(nativeHost.decompressZstdSync, bytes, limit.value);
  }
  const loaded = await loadDecompressor();
  return loaded.ok ? tryDecompress(loaded.value, bytes, limit.value) : loaded;
}

/** A verified transport can retain compressed storage without pinning decoded output. */
export interface RetainedZstdBytes {
  readonly byteLength: number;
  readonly storedByteLength: number;
  /** Shared identity for counting a compressed group once, without exposing its bytes. */
  readonly storageIdentity: object;
  read(): Uint8Array;
}

interface DecodedWindow extends RetainedZstdBytes {
  slice(bytes: Uint8Array, offset: number): DecodedWindow;
}

// Entry-point bundles may contain separate module instances in one realm.
const retainedKey = Symbol.for('forgeax.codec.retained-zstd-windows');
const retainedRealm = globalThis as typeof globalThis & { [key: symbol]: unknown };
if (retainedRealm[retainedKey] === undefined)
  retainedRealm[retainedKey] = new WeakMap<Uint8Array, DecodedWindow>();
const retained = retainedRealm[retainedKey] as WeakMap<Uint8Array, DecodedWindow>;

/** Private transport provenance, not proof of an artifact's digest or ABI. */
export function retainedZstdBytes(bytes: Uint8Array): RetainedZstdBytes | undefined {
  return retained.get(bytes);
}

/**
 * Carry provenance to an exact independent copy or member window. Comparing
 * content keeps an arbitrary caller from associating other bytes with a frame.
 * Each independent copy has its own weak view; it never borrows caller storage.
 */
export function copyRetainedZstdBytes(source: Uint8Array, copy: Uint8Array, offset = 0): void {
  const window = retained.get(source);
  if (window === undefined) return;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + copy.length > source.length) return;
  if (source.buffer !== copy.buffer || copy.byteOffset !== source.byteOffset + offset)
    for (let i = 0; i < copy.length; i++) if (source[offset + i] !== copy[i]) return;
  retained.set(copy, window.slice(copy, offset));
}

/**
 * Decode and retain the already-compressed delivery frame. Initial decode and
 * all consumer integrity checks are unchanged. A cold synchronous read restores
 * these same bytes with the initialized decoder, never compression or network IO.
 */
export async function decompressRetainedZstd(
  bytes: Uint8Array,
  options?: DecompressZstdOptions,
): Promise<CodecResult<Uint8Array>> {
  if (typeof WeakRef !== 'function') return decompressZstd(bytes, options);
  const limit = resolveMaxOutputBytes(options);
  if (!limit.ok) return limit;
  // Capture before awaiting: transport publishers still own their input.
  const encoded = new Uint8Array(bytes);
  const loaded = await loadDecompressor();
  return loaded.ok ? decodeRetained(encoded, loaded.value, limit.value) : loaded;
}

/** Initialize once before a synchronous consumer selects an embedded compressed record. */
export async function prepareRetainedZstdDecoder(
  options?: DecompressZstdOptions,
): Promise<(bytes: Uint8Array) => CodecResult<Uint8Array>> {
  const limit = resolveMaxOutputBytes(options);
  if (!limit.ok) throw new Error(limit.error.expected);
  const decompress = await getDecompressor();
  return (bytes) => decodeRetained(new Uint8Array(bytes), decompress, limit.value);
}

function decodeRetained(
  encoded: Uint8Array,
  decompress: ZstdDecompress,
  maxOutputBytes: number,
): CodecResult<Uint8Array> {
  const decodedResult = tryDecompress(decompress, encoded, maxOutputBytes);
  if (!decodedResult.ok) return decodedResult;
  const decoded = decodedResult.value;
  if (typeof WeakRef !== 'function' || encoded.byteLength >= decoded.byteLength)
    return decodedResult;
  // Keep the initialized synchronous decoder and compressed frame, not decoded.
  const length = decoded.byteLength;
  const identity = Object.freeze({});
  let group = new WeakRef(decoded);
  function readGroup(): Uint8Array {
    let value = group.deref();
    if (value === undefined) {
      value = decompress(encoded);
      if (value.byteLength !== length) throw new Error('retained zstd decoded length changed');
      group = new WeakRef(value);
    }
    return value;
  }
  function window(view: Uint8Array, offset: number): DecodedWindow {
    let live = new WeakRef(view);
    const byteLength = view.byteLength;
    return Object.freeze({
      byteLength,
      storedByteLength: encoded.byteLength,
      storageIdentity: identity,
      read() {
        let value = live.deref();
        if (value === undefined) {
          value = readGroup().slice(offset, offset + byteLength);
          live = new WeakRef(value);
          retained.set(value, this);
        }
        return value;
      },
      slice(copy: Uint8Array, relativeOffset: number) {
        return window(copy, offset + relativeOffset);
      },
    });
  }
  retained.set(decoded, window(decoded, 0));
  return { ok: true, value: decoded };
}

// Native hosts may install text encoders after loading shared module chunks.
let utf8: TextDecoder | undefined;

/**
 * Text of a delivered document stored as UTF-8 or as one zstd frame.
 *
 * Player packages may store large JSON documents compressed so any static host
 * serves them small. JSON text never begins with the zstd magic byte 0x28.
 */
export async function decodeDocumentText(bytes: Uint8Array): Promise<CodecResult<string>> {
  let text = bytes;
  if (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd) {
    const decoded = await decompressZstd(bytes);
    if (!decoded.ok) return decoded;
    text = decoded.value;
  }
  try {
    utf8 ??= new TextDecoder('utf-8', { fatal: true });
    return { ok: true, value: utf8.decode(text) };
  } catch {
    return codecError('decompression-failed', { reason: 'document is not UTF-8 text' });
  }
}

/**
 * Cordis descriptor plugin for the pure-JS `fzstd` Zstd decoder (0 B WASM).
 */
export function zstdDecoderPlugin() {
  return attachCodecPluginDescriptor(
    {
      id: 'forgeax.codec.zstd',
      displayName: 'Zstd Pure-JS Decoder',
      realm: 'shared',
      fallbackGroup: 'forgeax.codec.zstd',
      priority: 1,
      origin: 'engine',
      summary: 'Lightweight pure-JS fzstd decompressor with zero WASM payload.',
    },
    {
      name: 'codec-zstd',
      apply() {
        // Default decoder is already pure-JS fzstd and lazy-initialized on first payload.
      },
    },
  );
}
