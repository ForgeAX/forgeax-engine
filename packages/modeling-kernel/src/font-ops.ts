import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

export type RustFontErrorReason =
  | 'not-sfnt'
  | 'collection'
  | 'cff-outlines'
  | 'variable-font'
  | 'point-matching-composite'
  | 'missing-vertical-metrics'
  | 'truncated'
  | 'missing-table'
  | 'malformed-table'
  | 'no-unicode-cmap'
  | 'glyph-out-of-range'
  | 'recursion-limit'
  | 'segment-budget';

export interface RustFontError {
  readonly code: string;
  readonly reason: RustFontErrorReason | null;
  readonly message: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustFontOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustFontError };

export interface RustFontMetadata {
  readonly unitsPerEm: number;
  readonly glyphCount: number;
  readonly variable: boolean;
  readonly hasVerticalMetrics: boolean;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
}

export interface RustFontGlyphInfo {
  readonly advance: number;
  readonly verticalAdvance: number;
  readonly verticalOrigin: number;
  readonly bounds?: readonly [number, number, number, number];
}

export interface RustFontRegionOptions {
  readonly size?: number;
  readonly direction?: 'horizontal' | 'vertical';
  readonly tracking?: number;
  readonly lineSpacing?: number;
  readonly align?: 'start' | 'center';
  readonly tolerance?: number;
}

export interface RustFontRegionResult {
  readonly regionBytes: Uint8Array;
  readonly missing: readonly string[];
  readonly shapeCount: number;
  readonly bounds?: readonly [number, number, number, number];
}

const OPTS_HEADER_LEN = 40;
const FLAG_HAS_SIZE = 1 << 0;
const FLAG_HAS_TRACKING = 1 << 1;
const FLAG_HAS_LINE_SPACING = 1 << 2;
const FLAG_HAS_TOLERANCE = 1 << 3;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'wasm',
        'call initModelingKernelWasm() before using font ops',
      ),
    );
  }
  return ok(wasm);
}

function readLastBlobCopy(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return len > 0 ? new Uint8Array(wasm.memory.buffer, ptr, len).slice() : new Uint8Array(0);
}

function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  return JSON.parse(textDecoder.decode(readLastBlobCopy(wasm))) as T;
}

function stageBytes(wasm: ModelingKernelWasmExports, bytes: Uint8Array): number {
  const src = bytes.buffer === wasm.memory.buffer ? bytes.slice() : bytes;
  const base = align8(wasm.mk_scratch_ensure(align8(Math.max(8, src.byteLength)) + 16));
  if (src.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, base, src.byteLength).set(src);
  }
  return base;
}

function stageTwoBuffers(
  wasm: ModelingKernelWasmExports,
  a: Uint8Array,
  b: Uint8Array,
): readonly [number, number] {
  const srcA = a.buffer === wasm.memory.buffer ? a.slice() : a;
  const srcB = b.buffer === wasm.memory.buffer ? b.slice() : b;
  const aPadded = align8(Math.max(8, srcA.byteLength));
  const bPadded = align8(Math.max(8, srcB.byteLength));
  const base = align8(wasm.mk_scratch_ensure(aPadded + bPadded + 16));
  const mem = new Uint8Array(wasm.memory.buffer);
  if (srcA.byteLength > 0) mem.set(srcA, base);
  if (srcB.byteLength > 0) mem.set(srcB, base + aPadded);
  return [base, base + aPadded];
}

function encodeRegionOptions(text: string, options: RustFontRegionOptions): Uint8Array {
  const textBytes = textEncoder.encode(text);
  const out = new Uint8Array(OPTS_HEADER_LEN + textBytes.byteLength);
  const dv = new DataView(out.buffer);
  const flags =
    (options.size !== undefined ? FLAG_HAS_SIZE : 0) |
    (options.tracking !== undefined ? FLAG_HAS_TRACKING : 0) |
    (options.lineSpacing !== undefined ? FLAG_HAS_LINE_SPACING : 0) |
    (options.tolerance !== undefined ? FLAG_HAS_TOLERANCE : 0);
  out[0] = flags;
  out[1] = options.direction === 'vertical' ? 1 : 0;
  out[2] = options.align === 'center' ? 1 : 0;
  out[3] = 0;
  dv.setFloat64(4, options.size ?? 0, true);
  dv.setFloat64(12, options.tracking ?? 0, true);
  dv.setFloat64(20, options.lineSpacing ?? 0, true);
  dv.setFloat64(28, options.tolerance ?? 0, true);
  dv.setUint32(36, textBytes.byteLength, true);
  if (textBytes.byteLength > 0) out.set(textBytes, OPTS_HEADER_LEN);
  return out;
}

function decodeBinaryRings(raw: Uint8Array): readonly (readonly [number, number][])[] {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let off = 0;
  const ringCount = dv.getUint32(off, true);
  off += 4;
  const rings: [number, number][][] = [];
  for (let r = 0; r < ringCount; r++) {
    const pointCount = dv.getUint32(off, true);
    off += 4;
    const ring: [number, number][] = [];
    for (let p = 0; p < pointCount; p++) {
      const x = dv.getFloat64(off, true);
      const y = dv.getFloat64(off + 8, true);
      off += 16;
      ring.push([x, y]);
    }
    rings.push(ring);
  }
  return rings;
}

function normalizeGlyphIdArg(glyphId: number): number {
  return Number.isInteger(glyphId) && glyphId >= -2147483648 && glyphId <= 2147483647
    ? glyphId
    : -1;
}

function normalizeCodePointArg(codePoint: number): number {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? codePoint
    : 0xffffffff;
}

/** Validate and parse TrueType SFNT bytes, returning font header metadata. */
export function rustFontParse(bytes: Uint8Array): KernelResult<RustFontOutcome<RustFontMetadata>> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const ptr = stageBytes(wasm, bytes);
  const rc = wasm.mk_font_parse(ptr, bytes.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFontError>(wasm) });
  return ok({ ok: true, value: readLastBlobJson<RustFontMetadata>(wasm) });
}

/** Look up a Unicode code point in the font's `cmap` table (0 when unmapped). */
export function rustFontGlyphId(
  bytes: Uint8Array,
  codePoint: number,
): KernelResult<RustFontOutcome<number>> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const ptr = stageBytes(wasm, bytes);
  const rc = wasm.mk_font_glyph_id(ptr, bytes.byteLength, normalizeCodePointArg(codePoint));
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFontError>(wasm) });
  const parsed = readLastBlobJson<{ readonly glyphId: number }>(wasm);
  return ok({ ok: true, value: parsed.glyphId });
}

/** Query advance, vertical metrics, and optional bounding box for `glyphId`. */
export function rustFontGlyphInfo(
  bytes: Uint8Array,
  glyphId: number,
): KernelResult<RustFontOutcome<RustFontGlyphInfo>> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const ptr = stageBytes(wasm, bytes);
  const rc = wasm.mk_font_glyph_info(ptr, bytes.byteLength, normalizeGlyphIdArg(glyphId));
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFontError>(wasm) });
  const raw = readLastBlobJson<{
    readonly advance: number;
    readonly verticalAdvance: number;
    readonly verticalOrigin: number;
    readonly bounds: readonly [number, number, number, number] | null;
  }>(wasm);
  const info: RustFontGlyphInfo =
    raw.bounds === null
      ? {
          advance: raw.advance,
          verticalAdvance: raw.verticalAdvance,
          verticalOrigin: raw.verticalOrigin,
        }
      : {
          advance: raw.advance,
          verticalAdvance: raw.verticalAdvance,
          verticalOrigin: raw.verticalOrigin,
          bounds: raw.bounds,
        };
  return ok({ ok: true, value: info });
}

/** Flatten all quadratic Bezier contours of `glyphId` to closed rings in font units. */
export function rustFontGlyphRings(
  bytes: Uint8Array,
  glyphId: number,
  tolerance: number,
): KernelResult<RustFontOutcome<readonly (readonly [number, number][])[]>> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const ptr = stageBytes(wasm, bytes);
  const rc = wasm.mk_font_glyph_rings(
    ptr,
    bytes.byteLength,
    normalizeGlyphIdArg(glyphId),
    tolerance,
  );
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFontError>(wasm) });
  return ok({ ok: true, value: decodeBinaryRings(readLastBlobCopy(wasm)) });
}

/** Run full TrueType parsing, curve flattening, in-process `region2d` classification, and layout. */
export function rustFontRegion(
  bytes: Uint8Array,
  text: string,
  options: RustFontRegionOptions = {},
): KernelResult<RustFontOutcome<RustFontRegionResult>> {
  const wRes = requireWasm();
  if (!wRes.ok) return wRes;
  const wasm = wRes.value;
  const optsPacket = encodeRegionOptions(text, options);
  const [fontPtr, optsPtr] = stageTwoBuffers(wasm, bytes, optsPacket);
  const rc = wasm.mk_font_region(fontPtr, bytes.byteLength, optsPtr, optsPacket.byteLength);
  if (rc < 0) return err(readKernelError(wasm));
  if (rc === 1) return ok({ ok: false, error: readLastBlobJson<RustFontError>(wasm) });
  const raw = readLastBlobCopy(wasm);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen))) as {
    readonly missing: readonly string[];
    readonly shapeCount: number;
    readonly bounds: readonly [number, number, number, number] | null;
  };
  const regionBytes = raw.slice(4 + jsonLen);
  const value: RustFontRegionResult =
    meta.bounds === null
      ? { regionBytes, missing: meta.missing, shapeCount: meta.shapeCount }
      : { regionBytes, missing: meta.missing, shapeCount: meta.shapeCount, bounds: meta.bounds };
  return ok({ ok: true, value });
}
