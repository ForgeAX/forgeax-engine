import { textDecoder, textEncoder } from './ffi-codec';
import { invokeModelingRpc } from './protocol';
import { type KernelResult, ok } from './result';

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

function parseJsonBytes<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes)) as T;
}

function decodeJsonAndPayload<T>(bytes: Uint8Array): {
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const jsonLen = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(bytes.subarray(4, 4 + jsonLen))) as T;
  return { meta, payload: bytes.subarray(4 + jsonLen) };
}

function prependHeader(header: Uint8Array, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header, 0);
  out.set(body, header.byteLength);
  return out;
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
  const res = invokeModelingRpc('rpc.font.parse', bytes);
  if (!res.ok) return res;
  if (res.value.status === 1)
    return ok({ ok: false, error: parseJsonBytes<RustFontError>(res.value.bytes) });
  return ok({ ok: true, value: parseJsonBytes<RustFontMetadata>(res.value.bytes) });
}

/** Look up a Unicode code point in the font's `cmap` table (0 when unmapped). */
export function rustFontGlyphId(
  bytes: Uint8Array,
  codePoint: number,
): KernelResult<RustFontOutcome<number>> {
  const hdr = new Uint8Array(4);
  new DataView(hdr.buffer).setUint32(0, normalizeCodePointArg(codePoint) >>> 0, true);
  const res = invokeModelingRpc('rpc.font.glyph_id', prependHeader(hdr, bytes));
  if (!res.ok) return res;
  if (res.value.status === 1)
    return ok({ ok: false, error: parseJsonBytes<RustFontError>(res.value.bytes) });
  const parsed = parseJsonBytes<{ readonly glyphId: number }>(res.value.bytes);
  return ok({ ok: true, value: parsed.glyphId });
}

/** Query advance, vertical metrics, and optional bounding box for `glyphId`. */
export function rustFontGlyphInfo(
  bytes: Uint8Array,
  glyphId: number,
): KernelResult<RustFontOutcome<RustFontGlyphInfo>> {
  const hdr = new Uint8Array(4);
  new DataView(hdr.buffer).setInt32(0, normalizeGlyphIdArg(glyphId), true);
  const res = invokeModelingRpc('rpc.font.glyph_info', prependHeader(hdr, bytes));
  if (!res.ok) return res;
  if (res.value.status === 1)
    return ok({ ok: false, error: parseJsonBytes<RustFontError>(res.value.bytes) });
  const raw = parseJsonBytes<{
    readonly advance: number;
    readonly verticalAdvance: number;
    readonly verticalOrigin: number;
    readonly bounds: readonly [number, number, number, number] | null;
  }>(res.value.bytes);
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
  const hdr = new Uint8Array(12);
  const dv = new DataView(hdr.buffer);
  dv.setInt32(0, normalizeGlyphIdArg(glyphId), true);
  dv.setFloat64(4, tolerance, true);
  const res = invokeModelingRpc('rpc.font.glyph_rings', prependHeader(hdr, bytes));
  if (!res.ok) return res;
  if (res.value.status === 1)
    return ok({ ok: false, error: parseJsonBytes<RustFontError>(res.value.bytes) });
  return ok({ ok: true, value: decodeBinaryRings(res.value.bytes) });
}

/** Run full TrueType parsing, curve flattening, in-process `region2d` classification, and layout. */
export function rustFontRegion(
  bytes: Uint8Array,
  text: string,
  options: RustFontRegionOptions = {},
): KernelResult<RustFontOutcome<RustFontRegionResult>> {
  const optsPacket = encodeRegionOptions(text, options);
  const payload = new Uint8Array(4 + bytes.byteLength + optsPacket.byteLength);
  new DataView(payload.buffer).setUint32(0, bytes.byteLength >>> 0, true);
  payload.set(bytes, 4);
  payload.set(optsPacket, 4 + bytes.byteLength);
  const res = invokeModelingRpc('rpc.font.region', payload);
  if (!res.ok) return res;
  if (res.value.status === 1)
    return ok({ ok: false, error: parseJsonBytes<RustFontError>(res.value.bytes) });
  const { meta, payload: regionBytes } = decodeJsonAndPayload<{
    readonly missing: readonly string[];
    readonly shapeCount: number;
    readonly bounds: readonly [number, number, number, number] | null;
  }>(res.value.bytes);
  const value: RustFontRegionResult =
    meta.bounds === null
      ? { regionBytes, missing: meta.missing, shapeCount: meta.shapeCount }
      : { regionBytes, missing: meta.missing, shapeCount: meta.shapeCount, bounds: meta.bounds };
  return ok({ ok: true, value });
}
