import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFontError,
  type RustFontOutcome,
  rustFontGlyphId,
  rustFontGlyphInfo,
  rustFontGlyphRings,
  rustFontParse,
  rustFontRegion,
} from '@forgeax/modeling-kernel';
import { decodeRegion, type Region2 } from './compute/boolean-ts';
import {
  invalidArgument,
  type ModelingError,
  type ModelingErrorCode,
  modelingError,
} from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { Point2 } from './primitives';

/**
 * Real TrueType outlines for modeling text, backed by `@forgeax/modeling-kernel`.
 * The reader is bounds-checked and refuses what it cannot represent exactly: CFF
 * outlines, collections, variable fonts (gvar is not applied) and point-matching
 * composites.
 */
export type FontErrorReason =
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

export interface GlyphInfo {
  /** Horizontal advance in font units. */
  readonly advance: number;
  /** Vertical advance in font units (0 when the font has no vmtx). */
  readonly verticalAdvance: number;
  /** Vertical origin (yMax + top side bearing) in font units, 0 without vmtx or contours. */
  readonly verticalOrigin: number;
  /** Glyph bounding box [xMin, yMin, xMax, yMax] in font units, absent for empty glyphs. */
  readonly bounds?: readonly [number, number, number, number];
}

export interface TrueTypeFont {
  readonly unitsPerEm: number;
  readonly glyphCount: number;
  readonly variable: boolean;
  readonly hasVerticalMetrics: boolean;
  readonly ascender: number;
  readonly descender: number;
  glyphId(codePoint: number): Result<number, ModelingError>;
  glyphInfo(glyphId: number): Result<GlyphInfo, ModelingError>;
  /** Closed rings in font units; quadratic curves flattened to `tolerance` font units. */
  glyphRings(
    glyphId: number,
    tolerance: number,
  ): Result<readonly (readonly Point2[])[], ModelingError>;
}

export interface FontRegionOptions {
  /** Em size in region units (default 1). */
  readonly size?: number;
  /** 'horizontal' (default) or 'vertical' (columns right to left, top to bottom). */
  readonly direction?: 'horizontal' | 'vertical';
  /** Extra space between glyphs, as a fraction of size (default 0). */
  readonly tracking?: number;
  /** Line or column pitch as a fraction of size (default 1.2). */
  readonly lineSpacing?: number;
  /** 'start' (default) or 'center' per line or column. */
  readonly align?: 'start' | 'center';
  /** Maximum chord error of flattened curves in region units (default size * 1e-3). */
  readonly tolerance?: number;
}

export interface FontRegionResult {
  readonly region: Region2;
  /** Distinct characters with no glyph in the font; they are skipped, not drawn. */
  readonly missing: readonly string[];
}

const FONT_BYTES = new WeakMap<TrueTypeFont, Uint8Array>();

function fontErrorToModelingError(error: RustFontError): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFontOutcome<T>(res: KernelResult<RustFontOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fontErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** Parses one static TrueType face; every read is bounds-checked and failures are structured. */
export function parseTrueTypeFont(bytes: Uint8Array): Result<TrueTypeFont, ModelingError> {
  const data = bytes.slice();
  const parsed = unwrapFontOutcome(rustFontParse(data));
  if (!parsed.ok) return parsed;
  const meta = parsed.value;
  const font: TrueTypeFont = {
    unitsPerEm: meta.unitsPerEm,
    glyphCount: meta.glyphCount,
    variable: meta.variable,
    hasVerticalMetrics: meta.hasVerticalMetrics,
    ascender: meta.ascender,
    descender: meta.descender,
    glyphId: (codePoint) => unwrapFontOutcome(rustFontGlyphId(data, codePoint)),
    glyphInfo: (glyphId) => unwrapFontOutcome(rustFontGlyphInfo(data, glyphId)),
    glyphRings: (glyphId, tolerance) =>
      unwrapFontOutcome(rustFontGlyphRings(data, glyphId, tolerance)),
  };
  FONT_BYTES.set(font, data);
  return ok(font);
}

/**
 * Lays out text with a parsed TrueType face into closed region shapes (outer loops CCW,
 * holes CW). Lines advance downward; vertical text stacks glyphs top to bottom in columns
 * that advance leftward. Fails on CFF, collections, variable fonts and missing vertical
 * metrics instead of approximating them.
 */
export function fontRegion(
  font: TrueTypeFont,
  text: string,
  options: FontRegionOptions = {},
): Result<FontRegionResult, ModelingError> {
  const data = FONT_BYTES.get(font);
  if (data === undefined) {
    return invalidArgument('font comes from parseTrueTypeFont');
  }
  const laidOut = unwrapFontOutcome(rustFontRegion(data, text, options));
  if (!laidOut.ok) return laidOut;
  const decoded = decodeRegion(laidOut.value.regionBytes);
  if (!decoded.ok) return decoded;
  return ok({ region: decoded.value, missing: laidOut.value.missing });
}
