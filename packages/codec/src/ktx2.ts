/**
 * KTX2 2.0 container parser (per spec 2026-07-07-ktx2-container-binary-spec.md).
 *
 * Parses header + index + level index + DFD + KV metadata + SGD.
 * Does NOT interpret block-compressed payload content (OOS-6, Loop 2).
 *
 * scheme=2 (Zstandard) level decode reuses decompressZstd (AC-04 single implementation).
 */

import type { TranscodedMip, TranscodedTexture } from './basis-transcoder.js';
import type { CodecError, CodecResult, Ktx2NativeRejection } from './errors.js';
import { codecError } from './errors.js';
import { getNativeCodecHost } from './native-host.js';
import { attachCodecPluginDescriptor } from './plugin-descriptor.js';
import type { TranscodeChannels } from './transcode.js';
import { decompressZstd } from './zstd.js';

/**
 * KTX2 2.0 identifier magic (12 bytes per spec section 1).
 * «KTX 20»\r\n\x1A\n
 */
export const KTX2_IDENTIFIER = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface Ktx2Header {
  readonly vkFormat: number;
  readonly typeSize: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly pixelDepth: number;
  readonly layerCount: number;
  readonly faceCount: number;
  readonly levelCount: number;
  readonly supercompressionScheme: number;
}

export interface Ktx2Index {
  readonly dfdByteOffset: number;
  readonly dfdByteLength: number;
  readonly kvdByteOffset: number;
  readonly kvdByteLength: number;
  readonly sgdByteOffset: number;
  readonly sgdByteLength: number;
}

export interface Ktx2LevelEntry {
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly uncompressedByteLength: number;
}

export interface Ktx2DfdSample {
  readonly bitOffset: number;
  readonly bitLength: number;
  readonly channelType: number;
  readonly qualifiers: number;
  readonly samplePosition: readonly [number, number, number, number];
  readonly sampleLower: number;
  readonly sampleUpper: number;
}

export interface Ktx2Dfd {
  readonly totalSize: number;
  readonly vendorId: number;
  readonly descriptorType: number;
  readonly versionNumber: number;
  readonly descriptorBlockSize: number;
  readonly colorModel: number;
  readonly colorPrimaries: number;
  readonly transferFunction: number;
  readonly flags: number;
  readonly texelBlockDimension: readonly [number, number, number, number];
  readonly bytesPlane: readonly number[];
  readonly samples: readonly Ktx2DfdSample[];
}

export interface Ktx2KvEntry {
  readonly key: string;
  readonly value: Uint8Array;
}

/** Fully parsed KTX2 container structure (five parts per AC-03). */
export interface Ktx2Parsed {
  readonly header: Ktx2Header;
  readonly index: Ktx2Index;
  /** Level index entries, base level first; payload bytes are stored smallest-first. */
  readonly levelIndex: readonly Ktx2LevelEntry[];
  readonly dfd: Ktx2Dfd | null;
  readonly kvEntries: readonly Ktx2KvEntry[];
  readonly sgd: Uint8Array | null;
  /**
   * Reference to the raw source bytes. Carried so ktx2LevelsToRGBA can
   * extract level payloads without requiring a second argument.
   */
  readonly rawBytes: Uint8Array;
}

/**
 * Project the KTX2 DFD transfer function into the engine texture color
 * contract. The DFD is the container's single color authority: callers must
 * not maintain a second descriptor-side color field.
 */
export function ktx2ColorSpace(parsed: Ktx2Parsed): 'srgb' | 'linear' | undefined {
  return parsed.dfd?.transferFunction === 1
    ? 'linear'
    : parsed.dfd?.transferFunction === 2
      ? 'srgb'
      : undefined;
}

const DFD_MODEL_ETC1S = 163;
const DFD_MODEL_UASTC = 166;

/**
 * Project the DFD sample channel ids into the transcode channel arm and the RGBA
 * decode lanes that carry each channel (KTX 2.0 section 3.10.2). Basis reads the
 * two BC5 / EAC RG11 channels from R and A, so a two-channel UASTC source is
 * `RRRG` (luminance-alpha) and an ETC1S one `RRR` + `GGG` (color and alpha
 * slices). UASTC `RG` keeps its second channel in G, where BC5 cannot reach it, so
 * it stays a color source. Every other descriptor is a color source.
 */
export function ktx2ChannelLanes(parsed: Ktx2Parsed): {
  readonly channels: TranscodeChannels;
  readonly lanes: readonly number[];
} {
  const ids = parsed.dfd?.samples.map((sample) => sample.channelType) ?? [];
  const uastc = parsed.dfd?.colorModel === DFD_MODEL_UASTC && ids.length === 1;
  const etc1s = parsed.dfd?.colorModel === DFD_MODEL_ETC1S;
  if ((uastc && ids[0] === 5) || (etc1s && ids.length === 2 && ids[0] === 3 && ids[1] === 4))
    return { channels: 'rg', lanes: [0, 3] };
  if ((uastc && ids[0] === 4) || (etc1s && ids.length === 1 && ids[0] === 3))
    return { channels: 'r', lanes: [0] };
  return { channels: 'rgba', lanes: [0, 1, 2, 3] };
}

// ---------------------------------------------------------------------------
// Internal helpers — little-endian reads
// ---------------------------------------------------------------------------

let textDecoder: TextDecoder | undefined;

const makeView = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Check that offset + length is within the byte array; throw if not. */
function assertBounds(bytes: Uint8Array, offset: number, length: number, context: string): void {
  if (offset + length > bytes.length) {
    throw new Error(
      `KTX2 parse ${context}: OOB (offset=${offset}, length=${length}, fileSize=${bytes.length})`,
    );
  }
}

function parseDfd(bytes: Uint8Array): Ktx2Dfd {
  let view = makeView(bytes);
  const totalSize = view.getUint32(0, true);
  assertBounds(bytes, 0, totalSize, 'DFD-block');
  if (totalSize < 28) throw new Error('DFD requires a complete descriptor header');
  const descriptorBlockSize = view.getUint32(8, true) >>> 16;
  if (descriptorBlockSize < 24 || (descriptorBlockSize - 24) % 16 !== 0)
    throw new Error('DFD descriptor requires a header and complete samples');
  assertBounds(bytes.subarray(0, totalSize), 4, descriptorBlockSize, 'DFD-descriptor');
  bytes = bytes.subarray(4, 4 + descriptorBlockSize);
  view = makeView(bytes);
  const word0 = view.getUint32(0, true);
  const samples: Ktx2DfdSample[] = [];
  for (let so = 24; so < descriptorBlockSize; so += 16) {
    const sw0 = view.getUint32(so, true);
    samples.push({
      bitOffset: sw0 & 0xffff,
      bitLength: ((sw0 >>> 16) & 0xff) + 1,
      channelType: (sw0 >>> 24) & 0xf,
      qualifiers: (sw0 >>> 28) & 0xf,
      samplePosition: [
        bytes[so + 4] as number,
        bytes[so + 5] as number,
        bytes[so + 6] as number,
        bytes[so + 7] as number,
      ] as const,
      sampleLower: view.getUint32(so + 8, true),
      sampleUpper: view.getUint32(so + 12, true),
    });
  }
  return {
    totalSize,
    vendorId: word0 & 0x1ffff,
    descriptorType: (word0 >>> 17) & 0x7fff,
    versionNumber: view.getUint32(4, true) & 0xffff,
    descriptorBlockSize,
    colorModel: bytes[8] as number,
    colorPrimaries: bytes[9] as number,
    transferFunction: bytes[10] as number,
    flags: bytes[11] as number,
    texelBlockDimension: [
      bytes[12] as number,
      bytes[13] as number,
      bytes[14] as number,
      bytes[15] as number,
    ] as const,
    bytesPlane: Array.from(bytes.subarray(16, 24)),
    samples,
  };
}

function parseKv(bytes: Uint8Array): Ktx2KvEntry[] {
  const entries: Ktx2KvEntry[] = [];
  const view = makeView(bytes);
  let pos = 0;
  while (pos < bytes.length) {
    assertBounds(bytes, pos, 4, 'KV-keyAndValueByteLength');
    const len = view.getUint32(pos, true);
    pos += 4;
    assertBounds(bytes, pos, len, 'KV-payload');
    const raw = bytes.subarray(pos, pos + len);
    const nulIdx = raw.indexOf(0);
    const keyEnd = nulIdx === -1 ? raw.length : nulIdx;
    textDecoder ??= new TextDecoder();
    entries.push({
      key: textDecoder.decode(raw.subarray(0, keyEnd)),
      value: raw.slice(keyEnd + 1),
    });
    pos = (pos + len + 3) & ~3;
  }
  return entries;
}

function readSection(
  bytes: Uint8Array,
  offset: number,
  length: number,
  context: string,
): Uint8Array | null {
  if (length <= 0) return null;
  assertBounds(bytes, offset, length, context);
  return bytes.subarray(offset, offset + length);
}

export function parseKtx2(bytes: Uint8Array): CodecResult<Ktx2Parsed> {
  const fail = (reason: string) => codecError('ktx2-parse-failed', { reason });
  try {
    if (bytes.length < 12)
      return fail('truncated-identifier: file shorter than 12-byte KTX2 magic');
    for (let i = 0; i < 12; i++)
      if (bytes[i] !== KTX2_IDENTIFIER[i]) return fail('invalid-identifier: not a KTX2 2.0 file');
    if (bytes.length < 80)
      return fail('truncated-header: file too short for KTX2 header + index (min 80 bytes)');
    const view = makeView(bytes);
    const u32 = (o: number) => view.getUint32(o, true);
    const u64 = (o: number) => Number(view.getBigUint64(o, true));
    const header: Ktx2Header = {
      vkFormat: u32(12),
      typeSize: u32(16),
      pixelWidth: u32(20),
      pixelHeight: u32(24),
      pixelDepth: u32(28),
      layerCount: u32(32),
      faceCount: u32(36),
      levelCount: u32(40),
      supercompressionScheme: u32(44),
    };
    const index: Ktx2Index = {
      dfdByteOffset: u32(48),
      dfdByteLength: u32(52),
      kvdByteOffset: u32(56),
      kvdByteLength: u32(60),
      sgdByteOffset: u64(64),
      sgdByteLength: u64(72),
    };
    const scheme = header.supercompressionScheme;
    if (scheme !== 0 && scheme !== 1 && scheme !== 2)
      return codecError('ktx2-unsupported-scheme', { scheme });

    const numLevels = Math.max(1, header.levelCount);
    assertBounds(bytes, 80, numLevels * 24, 'level-index');
    const levelIndex: Ktx2LevelEntry[] = [];
    for (let i = 0; i < numLevels; i++) {
      const off = 80 + i * 24;
      const byteOffset = u64(off);
      const byteLength = u64(off + 8);
      if (byteOffset + byteLength > bytes.length)
        return fail(
          `level-index-OOB: level ${i} byteOffset=${byteOffset} byteLength=${byteLength} exceeds file size=${bytes.length}`,
        );
      levelIndex.push({ byteOffset, byteLength, uncompressedByteLength: u64(off + 16) });
    }
    const dfdRaw = readSection(bytes, index.dfdByteOffset, index.dfdByteLength, 'DFD');
    const kvdRaw = readSection(bytes, index.kvdByteOffset, index.kvdByteLength, 'KVD');
    const sgdRaw = readSection(bytes, index.sgdByteOffset, index.sgdByteLength, 'SGD');
    return {
      ok: true,
      value: {
        header,
        index,
        levelIndex,
        dfd: dfdRaw ? parseDfd(dfdRaw) : null,
        kvEntries: kvdRaw ? parseKv(kvdRaw) : [],
        sgd: sgdRaw ? sgdRaw.slice() : null,
        rawBytes: bytes,
      },
    };
  } catch (err: unknown) {
    return fail(`internal: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function ktx2LevelsToRGBA(
  parsed: Ktx2Parsed,
  level: number = 0,
): Promise<CodecResult<Uint8Array>> {
  const entry =
    level >= 0 && level < parsed.levelIndex.length ? parsed.levelIndex[level] : undefined;
  if (!entry)
    return codecError('ktx2-parse-failed', { reason: `mip level ${level} does not exist` });
  const scheme = parsed.header.supercompressionScheme;
  if (scheme !== 0 && scheme !== 2) return codecError('ktx2-unsupported-scheme', { scheme });
  const slice = parsed.rawBytes.slice(entry.byteOffset, entry.byteOffset + entry.byteLength);
  if (scheme === 0) return { ok: true, value: slice };
  const result = await decompressZstd(slice);
  return result.ok
    ? result
    : codecError('ktx2-parse-failed', {
        reason: `zstd decompression failed for level ${level}: ${result.error.detail}`,
      });
}

// ---------------------------------------------------------------------------
// Non-Basis two-channel payloads (RG8 / BC5 tangent-space normal maps)
// ---------------------------------------------------------------------------

/** GPU format of an admitted non-Basis KTX2 payload, keyed by its vkFormat. */
export type Ktx2NativeFormat = 'rg8unorm' | 'bc5-rg-unorm';

const NATIVE_FORMATS: Readonly<Record<number, Ktx2NativeFormat>> = {
  16: 'rg8unorm',
  141: 'bc5-rg-unorm',
};

/** Shape facts of an admitted non-Basis KTX2 payload. */
export interface Ktx2NativeInspection {
  readonly format: Ktx2NativeFormat;
  readonly width: number;
  readonly height: number;
  readonly levelCount: number;
}

const NATIVE_EXPECTED: Readonly<Record<Ktx2NativeRejection, string>> = {
  format: 'vkFormat 16 (R8G8_UNORM) or 141 (BC5_UNORM_BLOCK); vkFormat 0 is Basis',
  'srgb-transfer': 'a linear DFD transfer function; two-channel normal data has no sRGB form',
  'transfer-function': 'a DFD declaring the linear transfer function',
  shape: 'a 2D, single-layer, single-face texture with at most a complete mip chain',
  scheme: 'supercompression scheme 0 (none) or 2 (Zstandard)',
  'level-length': 'every level to hold exactly its texel or block bytes',
};

function nativeError(vkFormat: number, reason: Ktx2NativeRejection): CodecError {
  const failure = codecError('ktx2-native-unsupported', { vkFormat, reason });
  return { ...failure, error: { ...failure.error, expected: NATIVE_EXPECTED[reason] } };
}

const VK_FORMAT_ASTC_4X4_SFLOAT = 1000066000;

/** True for a payload that is not Basis: Basis is vkFormat 0, or ASTC 4x4 SFLOAT for UASTC HDR. */
export function ktx2IsNative(parsed: Ktx2Parsed): boolean {
  const { vkFormat } = parsed.header;
  return vkFormat !== 0 && vkFormat !== VK_FORMAT_ASTC_4X4_SFLOAT;
}

/** The non-Basis format of `parsed`, or `undefined` for Basis (vkFormat 0) and others. */
export function ktx2NativeFormat(parsed: Ktx2Parsed): Ktx2NativeFormat | undefined {
  return NATIVE_FORMATS[parsed.header.vkFormat];
}

export function nativeLevelBytes(format: Ktx2NativeFormat, width: number, height: number): number {
  return format === 'rg8unorm'
    ? width * height * 2
    : Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
}

/**
 * Validate a non-Basis RG8 / BC5 KTX2 without touching level payloads beyond
 * their declared lengths. Pure and synchronous: importers and runtime source
 * admission share this one contract.
 */
export function inspectKtx2Native(parsed: Ktx2Parsed): CodecResult<Ktx2NativeInspection> {
  const { header, levelIndex } = parsed;
  const format = ktx2NativeFormat(parsed);
  if (format === undefined) return nativeError(header.vkFormat, 'format');
  const color = ktx2ColorSpace(parsed);
  if (color === 'srgb') return nativeError(header.vkFormat, 'srgb-transfer');
  if (color === undefined) return nativeError(header.vkFormat, 'transfer-function');
  const width = header.pixelWidth;
  const height = header.pixelHeight;
  const levelCount = levelIndex.length;
  if (
    width === 0 ||
    height === 0 ||
    header.pixelDepth !== 0 ||
    header.layerCount > 1 ||
    header.faceCount !== 1 ||
    levelCount > Math.floor(Math.log2(Math.max(width, height))) + 1
  )
    return nativeError(header.vkFormat, 'shape');
  const scheme = header.supercompressionScheme;
  if (scheme !== 0 && scheme !== 2) return nativeError(header.vkFormat, 'scheme');
  for (let level = 0; level < levelCount; level++) {
    const entry = levelIndex[level];
    const expected = nativeLevelBytes(
      format,
      Math.max(1, width >> level),
      Math.max(1, height >> level),
    );
    if (
      entry === undefined ||
      (scheme === 0 ? entry.byteLength : entry.uncompressedByteLength) !== expected
    )
      return nativeError(header.vkFormat, 'level-length');
  }
  return { ok: true, value: { format, width, height, levelCount } };
}

/**
 * Admit encoded KTX2 bytes declared as a BC5 TextureAsset source: the container
 * must be a valid linear BC5 payload whose shape and complete mip count equal
 * the declared metadata. Returns the failed expectation, or `undefined` when
 * admitted. Runtime source admission and Pack output production share this.
 */
export function ktx2Bc5SourceMismatch(
  bytes: Uint8Array,
  declared: { readonly width: number; readonly height: number; readonly levelCount: number },
): string | undefined {
  const parsed = parseKtx2(bytes);
  if (!parsed.ok) return parsed.error.expected;
  const native = inspectKtx2Native(parsed.value);
  if (!native.ok) return native.error.expected;
  const { format, width, height, levelCount } = native.value;
  return format === 'bc5-rg-unorm' &&
    width === declared.width &&
    height === declared.height &&
    levelCount === declared.levelCount
    ? undefined
    : 'a BC5 KTX2 source whose shape and complete mip count match its metadata';
}

function bc4Channel(block: Uint8Array, offset: number, out: Uint8Array, lane: number): void {
  const r0 = block[offset] ?? 0;
  const r1 = block[offset + 1] ?? 0;
  const palette = [r0, r1, 0, 0, 0, 0, 0, 0];
  for (let i = 2; i < 8; i++) {
    palette[i] =
      r0 > r1
        ? Math.round(((8 - i) * r0 + (i - 1) * r1) / 7)
        : i < 6
          ? Math.round(((6 - i) * r0 + (i - 1) * r1) / 5)
          : i === 6
            ? 0
            : 255;
  }
  let bits = 0;
  let count = 0;
  let cursor = offset + 2;
  for (let texel = 0; texel < 16; texel++) {
    if (count < 3) {
      bits |= (block[cursor++] ?? 0) << count;
      count += 8;
    }
    out[texel * 2 + lane] = palette[bits & 7] ?? 0;
    bits >>>= 3;
    count -= 3;
  }
}

/** Decode one BC5 level into tight RG8 texels (two BC4 channel blocks per 4x4 block). */
export function decodeBc5ToRg8(blocks: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 2);
  const tile = new Uint8Array(32);
  const columns = Math.ceil(width / 4);
  for (let by = 0; by < Math.ceil(height / 4); by++) {
    for (let bx = 0; bx < columns; bx++) {
      const offset = (by * columns + bx) * 16;
      bc4Channel(blocks, offset, tile, 0);
      bc4Channel(blocks, offset + 8, tile, 1);
      for (let y = 0; y < 4 && by * 4 + y < height; y++) {
        for (let x = 0; x < 4 && bx * 4 + x < width; x++) {
          const source = (y * 4 + x) * 2;
          const target = ((by * 4 + y) * width + bx * 4 + x) * 2;
          out[target] = tile[source] ?? 0;
          out[target + 1] = tile[source + 1] ?? 0;
        }
      }
    }
  }
  return out;
}

/**
 * Unwrap every level of an admitted RG8 / BC5 KTX2 (base level first), Zstd
 * levels included. `target` defaults to the payload format; a BC5 payload can
 * also produce RG8 for devices without BC, and either payload can produce
 * RGBA8 `(r, g, 0, 255)` for CPU image consumers.
 */
export async function ktx2NativeTexture(
  parsed: Ktx2Parsed,
  target?: GPUTextureFormat,
): Promise<CodecResult<TranscodedTexture>> {
  const inspected = inspectKtx2Native(parsed);
  if (!inspected.ok) return inspected;
  const { format, width, height, levelCount } = inspected.value;
  const output = target ?? format;
  if (output !== format && output !== 'rg8unorm' && output !== 'rgba8unorm')
    return codecError('transcode-failed', { sourceFormat: format, targetFormat: output });
  const mips: TranscodedMip[] = [];
  for (let level = 0; level < levelCount; level++) {
    const bytes = await ktx2LevelsToRGBA(parsed, level);
    if (!bytes.ok) return bytes;
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    if (bytes.value.byteLength !== nativeLevelBytes(format, w, h))
      return nativeError(parsed.header.vkFormat, 'level-length');
    let data = bytes.value;
    if (output !== format && format === 'bc5-rg-unorm') data = decodeBc5ToRg8(data, w, h);
    if (output === 'rgba8unorm') {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = data[i * 2] ?? 0;
        rgba[i * 4 + 1] = data[i * 2 + 1] ?? 0;
        rgba[i * 4 + 3] = 255;
      }
      data = rgba;
    }
    mips.push({ level, width: w, height: h, data });
  }
  return { ok: true, value: { format: output, width, height, mips } };
}

// ---------------------------------------------------------------------------
// General non-Basis pre-compressed & uncompressed Zstd KTX2 payloads
// (BC1/BC2/BC3/BC4/BC5/BC7, ETC2, ASTC 4x4, RGBA8, RG8)
// ---------------------------------------------------------------------------

export type Ktx2PrecompressedFormat =
  | 'rg8unorm'
  | 'rgba8unorm'
  | 'rgba8unorm-srgb'
  | 'bc1-rgba-unorm'
  | 'bc1-rgba-unorm-srgb'
  | 'bc2-rgba-unorm'
  | 'bc2-rgba-unorm-srgb'
  | 'bc3-rgba-unorm'
  | 'bc3-rgba-unorm-srgb'
  | 'bc4-r-unorm'
  | 'bc5-rg-unorm'
  | 'bc7-rgba-unorm'
  | 'bc7-rgba-unorm-srgb'
  | 'etc2-rgb8unorm'
  | 'etc2-rgb8unorm-srgb'
  | 'etc2-rgba8unorm'
  | 'etc2-rgba8unorm-srgb'
  | 'astc-4x4-unorm'
  | 'astc-4x4-unorm-srgb'
  | 'astc-6x6-unorm'
  | 'astc-6x6-unorm-srgb';

interface PrecompressedFormatSpec {
  readonly format: Ktx2PrecompressedFormat;
  readonly blockSize: 1 | 4 | 6;
  readonly bytesPerUnit: 2 | 4 | 8 | 16;
}

const PRECOMPRESSED_FORMATS: Readonly<Record<number, PrecompressedFormatSpec>> = {
  16: { format: 'rg8unorm', blockSize: 1, bytesPerUnit: 2 },
  37: { format: 'rgba8unorm', blockSize: 1, bytesPerUnit: 4 },
  43: { format: 'rgba8unorm-srgb', blockSize: 1, bytesPerUnit: 4 },
  131: { format: 'bc1-rgba-unorm', blockSize: 4, bytesPerUnit: 8 },
  132: { format: 'bc1-rgba-unorm-srgb', blockSize: 4, bytesPerUnit: 8 },
  133: { format: 'bc1-rgba-unorm', blockSize: 4, bytesPerUnit: 8 },
  134: { format: 'bc1-rgba-unorm-srgb', blockSize: 4, bytesPerUnit: 8 },
  135: { format: 'bc2-rgba-unorm', blockSize: 4, bytesPerUnit: 16 },
  136: { format: 'bc2-rgba-unorm-srgb', blockSize: 4, bytesPerUnit: 16 },
  137: { format: 'bc3-rgba-unorm', blockSize: 4, bytesPerUnit: 16 },
  138: { format: 'bc3-rgba-unorm-srgb', blockSize: 4, bytesPerUnit: 16 },
  139: { format: 'bc4-r-unorm', blockSize: 4, bytesPerUnit: 8 },
  141: { format: 'bc5-rg-unorm', blockSize: 4, bytesPerUnit: 16 },
  145: { format: 'bc7-rgba-unorm', blockSize: 4, bytesPerUnit: 16 },
  146: { format: 'bc7-rgba-unorm-srgb', blockSize: 4, bytesPerUnit: 16 },
  147: { format: 'etc2-rgb8unorm', blockSize: 4, bytesPerUnit: 8 },
  148: { format: 'etc2-rgb8unorm-srgb', blockSize: 4, bytesPerUnit: 8 },
  151: { format: 'etc2-rgba8unorm', blockSize: 4, bytesPerUnit: 16 },
  152: { format: 'etc2-rgba8unorm-srgb', blockSize: 4, bytesPerUnit: 16 },
  157: { format: 'astc-4x4-unorm', blockSize: 4, bytesPerUnit: 16 },
  158: { format: 'astc-4x4-unorm-srgb', blockSize: 4, bytesPerUnit: 16 },
  165: { format: 'astc-6x6-unorm', blockSize: 6, bytesPerUnit: 16 },
  166: { format: 'astc-6x6-unorm-srgb', blockSize: 6, bytesPerUnit: 16 },
};

export function ktx2PrecompressedFormat(parsed: Ktx2Parsed): Ktx2PrecompressedFormat | undefined {
  return PRECOMPRESSED_FORMATS[parsed.header.vkFormat]?.format;
}

function precompressedLevelBytes(
  spec: PrecompressedFormatSpec,
  width: number,
  height: number,
): number {
  if (spec.blockSize === 1) return width * height * spec.bytesPerUnit;
  return Math.ceil(width / spec.blockSize) * Math.ceil(height / spec.blockSize) * spec.bytesPerUnit;
}

/**
 * Unpack any non-Basis pre-compressed or uncompressed KTX2 container
 * (`BC1/BC2/BC3/BC4/BC5/BC7`, `ETC2`, `ASTC 4x4/6x6`, `RGBA8`, `RG8`, scheme 0 or Zstd scheme 2).
 * Uses `NativeCodecHost.unpackNativeKtx2Async` (native C Zstd on OS threadpool) when available,
 * and falls back transparently to `decompressZstd` on Web.
 */
export async function unpackKtx2Precompressed(
  parsed: Ktx2Parsed,
): Promise<CodecResult<TranscodedTexture>> {
  const spec = PRECOMPRESSED_FORMATS[parsed.header.vkFormat];
  if (!spec) return nativeError(parsed.header.vkFormat, 'format');
  const { header, levelIndex } = parsed;
  const width = header.pixelWidth;
  const height = header.pixelHeight;
  const levelCount = levelIndex.length;
  if (
    width === 0 ||
    height === 0 ||
    header.pixelDepth !== 0 ||
    header.layerCount > 1 ||
    header.faceCount !== 1 ||
    levelCount > Math.floor(Math.log2(Math.max(width, height))) + 1
  ) {
    return nativeError(header.vkFormat, 'shape');
  }
  const scheme = header.supercompressionScheme;
  if (scheme !== 0 && scheme !== 2) return nativeError(header.vkFormat, 'scheme');

  const nativeHost = getNativeCodecHost();
  if (nativeHost?.unpackNativeKtx2Async) {
    try {
      const unpacked = await nativeHost.unpackNativeKtx2Async(parsed.rawBytes);
      const mips: TranscodedMip[] = [];
      let offset = 0;
      for (let i = 0; i < unpacked.levels.length; i++) {
        const lvl = unpacked.levels[i];
        if (!lvl) continue;
        mips.push({
          level: i,
          width: lvl.width,
          height: lvl.height,
          data: unpacked.data.subarray(offset, offset + lvl.byteLength),
        });
        offset += lvl.byteLength;
      }
      return {
        ok: true,
        value: { format: unpacked.format, width: unpacked.width, height: unpacked.height, mips },
      };
    } catch (error) {
      return codecError('ktx2-parse-failed', {
        reason: `native KTX2 unpack failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const mips: TranscodedMip[] = [];
  for (let level = 0; level < levelCount; level++) {
    const bytes = await ktx2LevelsToRGBA(parsed, level);
    if (!bytes.ok) return bytes;
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    if (bytes.value.byteLength !== precompressedLevelBytes(spec, w, h)) {
      return nativeError(header.vkFormat, 'level-length');
    }
    mips.push({ level, width: w, height: h, data: bytes.value });
  }
  return { ok: true, value: { format: spec.format, width, height, mips } };
}

/**
 * Cordis descriptor plugin for the pure-TS KTX2 container parser (0 B Basis WASM).
 */
export function ktx2ContainerPlugin() {
  return attachCodecPluginDescriptor(
    {
      id: 'forgeax.codec.ktx2-container',
      displayName: 'KTX2 Container Parser',
      realm: 'shared',
      origin: 'engine',
      summary: 'Pure TypeScript KTX2 header/DFD/level parser without Basis WASM.',
    },
    {
      name: 'codec-ktx2-container',
      apply() {
        // Pure functional parser; no global state required.
      },
    },
  );
}
