/**
 * Low-level basis encoder binding (build-time, D-5): raw pixels -> Basis KTX2.
 *
 * `basisEncode` wraps the self-built encoder WASM (scripts/build-wasm.mjs ->
 * pkg/encode/basis_encoder.{mjs,wasm}) with a Result-returning function over the
 * three delivery encodings this Loop produces (ETC1S / UASTC-LDR-4x4 /
 * UASTC-HDR-4x4). It is the codec-side counterpart of `compressZstd`: it lives
 * in the `@forgeax/engine-codec/encode` subpath (isolation path d guards runtime
 * from statically importing it), and it carries the WASM + enum plumbing so the
 * image-side arm (`encodeTextureToKtx2`, w18) can stay pure image semantics.
 *
 * Determinism (AC-02 / R-11): pthreads are disabled at build time and the
 * per-encode threading is turned off here (`controlThreading(false, 0)`), so the
 * same pixels + same options encode byte-identically. KTX2 carries no timestamp.
 *
 * Lazy-init (D-10, mirrors basis-transcoder): the encoder WASM module is
 * dynamic-imported on the first encode and cached; subsequent encodes reuse the
 * instance. The module .mjs is a MODULARIZE factory, node-legal here (build-time
 * only, never bundled into the browser runtime by the isolation gate).
 */

import type { CodecResult } from '../errors.js';
import { codecError } from '../errors.js';
import { KTX2_IDENTIFIER, type Ktx2NativeFormat, nativeLevelBytes, parseKtx2 } from '../ktx2.js';
import type { TranscodeChannels, TranscodeModel } from '../transcode.js';
import type { BasisEncoder, BasisEncoderModule, BasisModuleFactory } from '../wasm/basis-types.js';

interface ZstdWasm {
  init(): Promise<void>;
  compress(buf: Uint8Array, level?: number): Uint8Array;
}

type ZstdImporter = () => ZstdWasm | Promise<ZstdWasm>;
const defaultZstdImporter: ZstdImporter = async () => {
  const { Zstd } = await import('@hpcc-js/wasm-zstd');
  let instance: Awaited<ReturnType<typeof Zstd.load>> | undefined;
  return {
    async init() {
      instance = await Zstd.load();
    },
    compress(buf, level) {
      if (instance === undefined) throw new Error('zstd encoder not initialized');
      return instance.compress(buf, level);
    },
  };
};
let zstdImporter: ZstdImporter = defaultZstdImporter;
let zstdInitPromise: Promise<ZstdWasm> | null = null;

function getZstd(): Promise<ZstdWasm> {
  if (zstdInitPromise !== null) return zstdInitPromise;
  zstdInitPromise = Promise.resolve()
    .then(() => zstdImporter())
    .then((mod) => mod.init().then(() => mod))
    .catch((cause: unknown) => {
      zstdInitPromise = null;
      throw new Error('codec-init-failed', { cause });
    });
  return zstdInitPromise;
}

export function _setZstdEncoderImporter(next?: ZstdImporter): void {
  zstdImporter = next ?? defaultZstdImporter;
  zstdInitPromise = null;
}

export async function compressZstd(
  bytes: Uint8Array,
  options: { readonly level?: number } = {},
): Promise<CodecResult<Uint8Array>> {
  try {
    const level = options.level ?? 3;
    if (!Number.isInteger(level) || level < 1 || level > 19)
      return codecError('decompression-failed', {
        reason: 'zstd compression level must be an integer in [1, 19]',
      });
    return { ok: true, value: (await getZstd()).compress(bytes, level) };
  } catch (e) {
    return codecError('decompression-failed', {
      reason: `zstd compression failed: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

export interface Ktx2NativeEncodeOptions {
  readonly format: Ktx2NativeFormat;
  readonly width: number;
  readonly height: number;
  readonly levels: readonly Uint8Array[];
  readonly supercompression?: 'none' | 'zstd';
}

const NATIVE_LAYOUT = {
  rg8unorm: { vkFormat: 16, model: 1, block: [0, 0], bytes: 2, bits: 8, upper: 255 },
  'bc5-rg-unorm': { vkFormat: 141, model: 132, block: [3, 3], bytes: 16, bits: 64, upper: -1 },
} as const;

function writeNativeKtx2Bytes(
  format: Ktx2NativeFormat,
  width: number,
  height: number,
  levels: readonly Uint8Array[],
  payloads: readonly Uint8Array[],
  zstd: boolean,
): Uint8Array {
  const layout = NATIVE_LAYOUT[format];
  const dfdOffset = 80 + levels.length * 24;
  const descriptorSize = 56;
  const dfdLength = 60;
  const alignment = zstd ? 1 : layout.bytes === 2 ? 4 : 16;
  const offsets: number[] = new Array(levels.length);
  let cursor = dfdOffset + dfdLength;
  for (let level = levels.length - 1; level >= 0; level--) {
    cursor = Math.ceil(cursor / alignment) * alignment;
    offsets[level] = cursor;
    cursor += payloads[level]?.byteLength ?? 0;
  }
  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value >>> 0, true);
  const u64 = (offset: number, value: number) => view.setBigUint64(offset, BigInt(value), true);
  out.set(KTX2_IDENTIFIER, 0);
  const hdr = [layout.vkFormat, 1, width, height, 0, 0, 1, levels.length, zstd ? 2 : 0];
  for (let i = 0; i < hdr.length; i++) u32(12 + i * 4, hdr[i] as number);
  u32(48, dfdOffset);
  u32(52, dfdLength);
  for (const [level, payload] of payloads.entries()) {
    const entry = 80 + level * 24;
    const off = offsets[level] ?? 0;
    u64(entry, off);
    u64(entry + 8, payload.byteLength);
    u64(entry + 16, levels[level]?.byteLength ?? 0);
    out.set(payload, off);
  }
  u32(dfdOffset, dfdLength);
  u32(dfdOffset + 8, 2 | (descriptorSize << 16));
  u32(dfdOffset + 12, layout.model | (1 << 8) | (1 << 16));
  u32(dfdOffset + 16, layout.block[0] | (layout.block[1] << 8));
  u32(dfdOffset + 20, layout.bytes);
  for (let channel = 0; channel < 2; channel++) {
    const sample = dfdOffset + 28 + channel * 16;
    u32(sample, channel * layout.bits + ((layout.bits - 1) << 16) + channel * 2 ** 24);
    u32(sample + 12, layout.upper);
  }
  return out;
}

export async function encodeKtx2Native(
  options: Ktx2NativeEncodeOptions,
): Promise<CodecResult<Uint8Array>> {
  const { format, width, height, levels } = options;
  const fail = (reason: string) => codecError('ktx2-encode-failed', { mode: format, reason });
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
    return fail('invalid size');
  if (levels.length < 1 || levels.length > Math.floor(Math.log2(Math.max(width, height))) + 1)
    return fail('too many levels');
  for (const [level, data] of levels.entries())
    if (
      data.byteLength !==
      nativeLevelBytes(format, Math.max(1, width >> level), Math.max(1, height >> level))
    )
      return fail('level size mismatch');
  const zstd = options.supercompression === 'zstd';
  const payloads: Uint8Array[] = [];
  for (const data of levels) {
    if (!zstd) payloads.push(data);
    else {
      const packed = await compressZstd(data);
      if (!packed.ok) return packed;
      payloads.push(packed.value);
    }
  }
  return { ok: true, value: writeNativeKtx2Bytes(format, width, height, levels, payloads, zstd) };
}

/** Which delivery encoding to produce. Mirrors the transcode source models (D-3). */
export type BasisEncodeMode = TranscodeModel;

// --- Fast-preset encode-effort constants (R-9) -------------------------------
// The 'auto' default (M5 w38) sends every existing texture through Basis encode,
// and the single-threaded encoder's default effort levels made the model-loading
// demo build run 10+ minutes. These three constants drop each arm to its lowest
// effort tier. Determinism (AC-02 / R-11) is unaffected -- effort tiers change
// the search budget, not the output nondeterminism (double-encode stays
// byte-identical; verified). Values anchor to the vendored encoder enums so a
// pin bump that renames a tier surfaces here.

/**
 * ETC1S perf-vs-size effort level (`m_etc1s_compression_level`, range [0,6],
 * vendored default 2 -- basisu_frontend.h). This lever is orthogonal to visual
 * quality: quality is fixed by `setQualityLevel` below; a lower compression
 * level only trades a marginally larger file for a much faster encode.
 */
const ETC1S_COMPRESSION_LEVEL_FASTEST = 0;

/**
 * UASTC-LDR pack level (`cPackUASTCLevelFastest`, the low nibble of
 * `m_pack_uastc_ldr_4x4_flags`, vendored default `cPackUASTCLevelDefault` = 2 --
 * basisu_uastc_enc.h). Unlike the ETC1S lever this DOES lower reconstruction
 * quality (~43.5 dB vs ~47.5 dB avg), so R-9's per-fixture escape hatch
 * (`compressionMode:'none'`) / D-12 upgrade path exists for any smoke that can
 * not converge in epsilon at this tier.
 */
const PACK_UASTC_LDR_LEVEL_FASTEST = 0;

/**
 * UASTC-HDR quality level (`m_uastc_hdr_4x4_options` level, range [0,4],
 * vendored default 1 -- basisu_uastc_hdr_4x4_enc.h). Level 0 is the fastest
 * search tier; block-format bytes are unchanged in size, only encode time drops.
 */
const UASTC_HDR_QUALITY_LEVEL_FASTEST = 0;

/** Encode options -- pixel layout + delivery encoding + transfer / mip flags. */
export interface BasisEncodeOptions {
  readonly mode: BasisEncodeMode;
  readonly width: number;
  readonly height: number;
  /** Write the sRGB transfer function into the KTX2 + DFD (LDR color only). */
  readonly srgb: boolean;
  /** ETC1S perceptual (sRGB) error metric vs linear PSNR. Ignored for UASTC. */
  readonly perceptual: boolean;
  /** Wrap the UASTC-LDR payload in KTX2 zstd supercompression. Ignored otherwise. */
  readonly uastcSupercompression: boolean;
  /** Generate a mip chain in the encoder (box filter, no renormalization). */
  readonly mipGen: boolean;
  /**
   * Pre-generated levels 1..n after `pixels` (level 0), each `max(1, size >> k)` on
   * both axes in the same pixel layout. UASTC only: every level is encoded on its
   * own and the block payloads are assembled into one KTX2 chain, so offline
   * filtering (normal renormalization, variance-aware roughness) reaches the GPU
   * unchanged. Exclusive with `mipGen`.
   */
  readonly levels?: readonly Uint8Array[];
  /**
   * Source channels (default 'rgba'). 'rg' encodes R and G of `pixels` (a normal
   * map's XY) as UASTC luminance-alpha, `RRRG` in the DFD, the lanes Basis reads
   * for BC5 and EAC RG11; 'r' encodes R as `RRR` for BC4 and EAC R11. Transcoding
   * derives the target arm from this DFD id. UASTC-LDR only.
   */
  readonly channels?: TranscodeChannels;
  /** UASTC-LDR rate-distortion lambda ([0.001, 10]; lower keeps more quality). Absent: no RDO. */
  readonly uastcRdo?: number;
  /**
   * UASTC-LDR pack level 0 (fastest, default) to 4 (very slow). Offline deliveries of
   * normal and packed maps use a higher level; the import default keeps the fast tier.
   */
  readonly uastcLevel?: 0 | 1 | 2 | 3 | 4;
}

/** How the encoder WASM module is loaded. Overridable in tests. @internal */
type EncoderImporter = () => Promise<BasisEncoderModule>;

const ENCODER_GLUE = new URL('../../pkg/encode/basis_encoder.mjs', import.meta.url);
const ENCODER_WASM = new URL('../../pkg/encode/basis_encoder.wasm', import.meta.url);

const defaultImporter: EncoderImporter = async () => {
  const factory = (
    (await import(/* @vite-ignore */ ENCODER_GLUE.href)) as {
      default: BasisModuleFactory<BasisEncoderModule>;
    }
  ).default;
  const mod = await factory({
    locateFile: () => ENCODER_WASM.href,
    // Keep build-time progress on stderr without classifying it as an error
    // or corrupting the caller's structured stdout (for example CLI --json).
    print: (message: string) => console.warn(message),
    printErr: (message: string) => console.error(message),
  });
  mod.initializeBasis();
  return mod;
};

let importer: EncoderImporter = defaultImporter;

/** Lazy-init singleton (D-10): null = never attempted, cleared on failure to retry. @internal */
let _initPromise: Promise<BasisEncoderModule> | null = null;

/**
 * Lazy-init the Basis encoder WASM module (D-10 main-thread singleton).
 * First call dynamic-imports + initializes; subsequent calls return the cache.
 */
export function initBasisEncoder(): Promise<BasisEncoderModule> {
  if (_initPromise !== null) return _initPromise;
  _initPromise = importer().catch((cause: unknown) => {
    _initPromise = null;
    throw new Error('codec-init-failed', { cause });
  });
  return _initPromise;
}

/**
 * Test-only: reset the lazy singleton and optionally override the importer.
 * Call with no argument to restore the real WASM importer.
 * @internal
 */
export function _setBasisEncoderImporter(next?: EncoderImporter): void {
  importer = next ?? defaultImporter;
  _initPromise = null;
}

/** Map a delivery encoding to the encoder `basis_tex_format` enum value. */
function formatModeValue(mod: BasisEncoderModule, mode: BasisEncodeMode): number {
  const f = mod.basis_tex_format;
  return mode === 'etc1s'
    ? f.cETC1S.value
    : mode === 'uastc-ldr'
      ? f.cUASTC_LDR_4x4.value
      : f.cUASTC_HDR_4x4.value;
}

/**
 * Encode raw pixels into a Basis KTX2 container.
 *
 * `pixels` is tight-packed RGBA: 8-bit `R,G,B,A` per texel for LDR modes
 * (`etc1s` / `uastc-ldr`), IEEE-754 binary16 RGBA (rgba16float bytes) for
 * `uastc-hdr`. On any encoder-side failure returns a `ktx2-encode-failed`
 * CodecError carrying the mode + a short reason.
 */
export async function basisEncode(
  pixels: Uint8Array,
  options: BasisEncodeOptions,
): Promise<CodecResult<Uint8Array>> {
  let mod: BasisEncoderModule;
  try {
    mod = await initBasisEncoder();
  } catch {
    return codecError('codec-init-failed', { stage: 'dynamic-import-basis-encoder' });
  }
  const { mode, width, height, levels = [], channels = 'rgba' } = options;
  const fail = (reason: string) => codecError('ktx2-encode-failed', { mode, reason });
  if (width <= 0 || height <= 0) return fail(`invalid dimensions ${width}x${height}`);
  if (channels !== 'rgba' && mode !== 'uastc-ldr')
    return fail(`channels '${channels}' needs uastc-ldr`);
  if (levels.length > 0) {
    if (mode === 'etc1s') return fail('pre-generated levels need a UASTC mode');
    if (options.mipGen) return fail('levels and mipGen are exclusive');
    if (levels.length >= Math.floor(Math.log2(Math.max(width, height))) + 1)
      return fail(
        `at most ${Math.floor(Math.log2(Math.max(width, height)))} levels follow ${width}x${height}`,
      );
  }
  const texel = mode === 'uastc-hdr' ? 8 : 4;
  const encoded: Uint8Array[] = [];
  for (const [k, level] of [pixels, ...levels].entries()) {
    const w = Math.max(1, width >> k);
    const h = Math.max(1, height >> k);
    if (level.byteLength !== w * h * texel)
      return fail(
        `level ${k} holds ${w}x${h} texels of ${texel} bytes (${level.byteLength} bytes given)`,
      );
    const one = encodeLevel(mod, level, { ...options, width: w, height: h });
    if (!one.ok) return one;
    encoded.push(one.value);
  }
  const chain = encoded.length === 1 ? (encoded[0] as Uint8Array) : assembleLevels(encoded);
  if (typeof chain === 'string') return fail(chain);
  return channels === 'rgba' ? { ok: true, value: chain } : markChannels(chain, channels, fail);
}

const KTX2_HEADER_BYTES = 80;
const LEVEL_ENTRY_BYTES = 24;
/** UASTC DFD channel ids (KTX 2.0 section 3.10.2) and the source swizzle into them. */
const UASTC_CHANNELS = {
  rg: { id: 5, swizzle: [0, 0, 0, 1] },
  r: { id: 4, swizzle: [0, 0, 0, 3] },
} as const;

/** Rewrite the single UASTC DFD sample's channel id (bits 24-27 of its first word). */
function markChannels(
  bytes: Uint8Array,
  channels: 'rg' | 'r',
  fail: (reason: string) => CodecResult<Uint8Array>,
): CodecResult<Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dfd = view.getUint32(48, true);
  // totalSize word, 24-byte descriptor header, then sample 0.
  const sample = dfd + 4 + 24;
  if (view.getUint32(dfd + 4 + 8, true) % 256 !== 166 || sample + 16 > bytes.byteLength)
    return fail('the encoder wrote no UASTC DFD sample');
  const word = view.getUint32(sample, true);
  view.setUint32(sample, ((word & ~(0xf << 24)) | (UASTC_CHANNELS[channels].id << 24)) >>> 0, true);
  return { ok: true, value: bytes };
}

/**
 * One KTX2 file from single-level encodes of the same settings: the header and DFD
 * of level 0, its key/value data, and each file's level payload (UASTC blocks are
 * independent, and zstd supercompression is per level). Data runs smallest level
 * first, aligned to the 16-byte UASTC block unless supercompressed.
 */
function assembleLevels(files: readonly Uint8Array[]): Uint8Array | string {
  const parsed = files.map((file) => parseKtx2(file));
  const payloads: Uint8Array[] = [];
  const entries: { uncompressed: number }[] = [];
  for (const one of parsed) {
    if (!one.ok) return `a level did not parse: ${one.error.code}`;
    const level = one.value.levelIndex[0];
    if (one.value.levelIndex.length !== 1 || level === undefined || one.value.sgd !== null)
      return 'a level encoded to more than one UASTC level';
    payloads.push(
      one.value.rawBytes.subarray(level.byteOffset, level.byteOffset + level.byteLength),
    );
    entries.push({ uncompressed: level.uncompressedByteLength });
  }
  const base = parsed[0] as { ok: true; value: Ktx2ParsedLike };
  const { header, index, rawBytes } = base.value;
  const scheme = header.supercompressionScheme;
  if (parsed.some((p) => p.ok && p.value.header.supercompressionScheme !== scheme))
    return 'levels disagree on supercompression';
  const align = scheme === 0 ? 16 : 1;
  const dfd = rawBytes.subarray(index.dfdByteOffset, index.dfdByteOffset + index.dfdByteLength);
  const kvd = rawBytes.subarray(index.kvdByteOffset, index.kvdByteOffset + index.kvdByteLength);
  const pad = (n: number, a: number) => Math.ceil(n / a) * a;
  const dfdOffset = KTX2_HEADER_BYTES + files.length * LEVEL_ENTRY_BYTES;
  const kvdOffset = dfdOffset + dfd.byteLength;
  let cursor = pad(kvdOffset + kvd.byteLength, align);
  const offsets: number[] = new Array(files.length);
  for (let k = files.length - 1; k >= 0; k--) {
    cursor = pad(cursor, align);
    offsets[k] = cursor;
    cursor += (payloads[k] as Uint8Array).byteLength;
  }
  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  out.set(rawBytes.subarray(0, 48));
  view.setUint32(40, files.length, true);
  view.setUint32(48, dfdOffset, true);
  view.setUint32(52, dfd.byteLength, true);
  view.setUint32(56, kvd.byteLength === 0 ? 0 : kvdOffset, true);
  view.setUint32(60, kvd.byteLength, true);
  for (let k = 0; k < files.length; k++) {
    const at = KTX2_HEADER_BYTES + k * LEVEL_ENTRY_BYTES;
    view.setBigUint64(at, BigInt(offsets[k] as number), true);
    view.setBigUint64(at + 8, BigInt((payloads[k] as Uint8Array).byteLength), true);
    view.setBigUint64(at + 16, BigInt((entries[k] as { uncompressed: number }).uncompressed), true);
    out.set(payloads[k] as Uint8Array, offsets[k] as number);
  }
  out.set(dfd, dfdOffset);
  out.set(kvd, kvdOffset);
  return out;
}

type Ktx2ParsedLike = Extract<ReturnType<typeof parseKtx2>, { ok: true }>['value'];

function encodeLevel(
  mod: BasisEncoderModule,
  pixels: Uint8Array,
  options: BasisEncodeOptions,
): CodecResult<Uint8Array> {
  const { mode, width, height, srgb, perceptual, uastcSupercompression, mipGen } = options;
  const fail = (reason: string) => codecError('ktx2-encode-failed', { mode, reason });
  let encoder: BasisEncoder;
  try {
    encoder = new mod.BasisEncoder();
  } catch {
    return fail('encoder constructor failed');
  }
  let result: CodecResult<Uint8Array> = fail('encoder returned 0 bytes');
  try {
    encoder.controlThreading(false, 0);
    const ok =
      mode === 'uastc-hdr'
        ? encoder.setSliceSourceImageHDR(0, pixels, width, height, 0, false, 1.0)
        : encoder.setSliceSourceImage(0, pixels, width, height, 0);
    if (!ok) {
      result = fail(
        mode === 'uastc-hdr' ? 'setSliceSourceImageHDR failed' : 'setSliceSourceImage failed',
      );
    } else {
      encoder.setCreateKTX2File(true);
      encoder.setFormatMode(formatModeValue(mod, mode));
      encoder.setMipGen(mipGen);
      if (mode === 'etc1s') {
        encoder.setQualityLevel(128);
        encoder.setETC1SCompressionLevel(ETC1S_COMPRESSION_LEVEL_FASTEST);
        encoder.setPerceptual(perceptual);
      } else if (mode === 'uastc-ldr') {
        encoder.setKTX2UASTCSupercompression(uastcSupercompression);
        encoder.setPackUASTCFlags(options.uastcLevel ?? PACK_UASTC_LDR_LEVEL_FASTEST);
        encoder.setPerceptual(perceptual);
        if (options.channels === 'rg' || options.channels === 'r') {
          const [r, g, b, a] = UASTC_CHANNELS[options.channels].swizzle;
          encoder.setSwizzle(r, g, b, a);
        }
        if (options.uastcRdo !== undefined) {
          encoder.setRDOUASTC(true);
          encoder.setRDOUASTCQualityScalar(options.uastcRdo);
        }
      } else {
        encoder.setUASTCHDRQualityLevel(UASTC_HDR_QUALITY_LEVEL_FASTEST);
      }
      encoder.setKTX2AndBasisSRGBTransferFunc(srgb);
      let out = new Uint8Array(1 << 22);
      let n = encoder.encode(out);
      if (n === 0) {
        out = new Uint8Array(1 << 25);
        n = encoder.encode(out);
      }
      result = n === 0 ? fail('encoder returned 0 bytes') : { ok: true, value: out.slice(0, n) };
    }
  } catch (e) {
    result = fail(e instanceof Error ? e.message : String(e));
  }
  try {
    encoder.delete();
  } catch {
    if (result.ok) result = fail('encoder cleanup failed');
  }
  return result;
}
