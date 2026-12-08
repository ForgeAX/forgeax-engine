/**
 * Anti-aliased 2D rasterizer for the sheet SVG dialect. A sheet is drawn once as SVG (the
 * layout of record); this module reads that restricted dialect back and paints it into an
 * RGBA buffer. Strokes take coverage from the distance to the segment (real widths, round
 * caps), fills take even-odd coverage from sub-scanlines, and `max` coverage combines
 * overlapping primitives so overlaps do not darken.
 */
import {
  rustRaster2dFillDisk,
  rustRaster2dFillRings,
  rustRaster2dStrokePolyline,
  rustRaster2dStrokeRing,
} from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** Alpha in [0, 1]. */
  readonly a: number;
}

/** A pixel-space polygon ring; fills are even-odd across all rings of one element. */
export type Ring = readonly (readonly [number, number])[];

/** Attributes of one SVG element after inheritance from its enclosing groups. */
export interface Style {
  readonly stroke: string | undefined;
  readonly strokeWidth: number;
  readonly dash: readonly number[] | undefined;
  readonly fill: string | undefined;
  readonly fontSize: number;
  readonly anchor: 'start' | 'middle' | 'end';
  readonly bold: boolean;
}

export type Primitive =
  | { readonly kind: 'polyline'; readonly points: Ring; readonly style: Style }
  | { readonly kind: 'polygon'; readonly points: Ring; readonly style: Style }
  | {
      readonly kind: 'rect';
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly style: Style;
    }
  | {
      readonly kind: 'circle';
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly style: Style;
    }
  | {
      readonly kind: 'text';
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly style: Style;
    };

export interface Canvas {
  readonly width: number;
  readonly height: number;
  /** Premultiplied-free RGBA, 8 bit per channel, rows top to bottom. */
  readonly rgba: Uint8ClampedArray;
}

interface CanvasRoi {
  readonly bx0: number;
  readonly by0: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly full: boolean;
}

function extractRoi(
  canvas: Canvas,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): CanvasRoi | undefined {
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return undefined;
  }
  const bx0 = Math.max(0, Math.floor(minX));
  const by0 = Math.max(0, Math.floor(minY));
  const bx1 = Math.min(canvas.width - 1, Math.ceil(maxX));
  const by1 = Math.min(canvas.height - 1, Math.ceil(maxY));
  if (bx1 < bx0 || by1 < by0) return undefined;
  const width = bx1 - bx0 + 1;
  const height = by1 - by0 + 1;
  if (width * height * 2 >= canvas.width * canvas.height) {
    return {
      bx0: 0,
      by0: 0,
      width: canvas.width,
      height: canvas.height,
      rgba: canvas.rgba,
      full: true,
    };
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const stride = canvas.width * 4;
  const rowBytes = width * 4;
  for (let y = 0; y < height; y++) {
    const start = (by0 + y) * stride + bx0 * 4;
    rgba.set(canvas.rgba.subarray(start, start + rowBytes), y * rowBytes);
  }
  return { bx0, by0, width, height, rgba, full: false };
}

function commitRoi(canvas: Canvas, roi: CanvasRoi): void {
  if (roi.full) return;
  const stride = canvas.width * 4;
  const rowBytes = roi.width * 4;
  for (let y = 0; y < roi.height; y++) {
    const dst = (roi.by0 + y) * stride + roi.bx0 * 4;
    canvas.rgba.set(roi.rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst);
  }
}

function ringBounds(rings: readonly Ring[]): readonly [number, number, number, number] {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return [x0, y0, x1, y1];
}

function shiftRing(ring: Ring, dx: number, dy: number): Ring {
  if (dx === 0 && dy === 0) return ring;
  return ring.map(([x, y]): [number, number] => [x - dx, y - dy]);
}

export function invalidRaster(expected: string, detail: Record<string, unknown>): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

export function parseColor(text: string): Rgba | undefined {
  const hex = /^#([0-9a-fA-F]{6})$/.exec(text);
  if (hex?.[1] !== undefined) {
    const n = Number.parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  if (text === 'white') return { r: 255, g: 255, b: 255, a: 1 };
  if (text === 'black') return { r: 0, g: 0, b: 0, a: 1 };
  return undefined;
}

/** Mutable coverage buffer; each paint call takes the per-pixel max of its own coverage. */
export function newCanvas(width: number, height: number, background: Rgba): Canvas {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = background.r;
    rgba[i * 4 + 1] = background.g;
    rgba[i * 4 + 2] = background.b;
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * Stroke a polyline with round caps and joins. Coverage per pixel is the distance-field
 * coverage of the nearest segment, so a pixel on the edge of a thin line gets partial alpha.
 * Dashes are placed by arc length along the polyline.
 */
export function strokePolyline(
  canvas: Canvas,
  points: Ring,
  width: number,
  color: Rgba,
  dash: readonly number[] | undefined,
  closed: boolean,
): void {
  if (points.length === 0 || canvas.width === 0 || canvas.height === 0 || color.a <= 0) return;
  const [x0, y0, x1, y1] = ringBounds([points]);
  const pad = width / 2 + 1;
  const roi = extractRoi(canvas, x0 - pad, y0 - pad, x1 + pad, y1 + pad);
  if (roi === undefined) return;
  const res = rustRaster2dStrokePolyline(
    roi.rgba,
    roi.width,
    roi.height,
    shiftRing(points, roi.bx0, roi.by0),
    width,
    color,
    dash,
    closed,
  );
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  commitRoi(canvas, roi);
}

/** Fill one or more rings with the even-odd rule at 4 sub-scanlines per pixel row. */
export function fillRings(canvas: Canvas, rings: readonly Ring[], color: Rgba): void {
  if (rings.length === 0 || canvas.width === 0 || canvas.height === 0 || color.a <= 0) return;
  const [x0, y0, x1, y1] = ringBounds(rings);
  const roi = extractRoi(canvas, x0, y0, x1, y1);
  if (roi === undefined) return;
  const shifted =
    roi.bx0 === 0 && roi.by0 === 0 ? rings : rings.map((ring) => shiftRing(ring, roi.bx0, roi.by0));
  const res = rustRaster2dFillRings(roi.rgba, roi.width, roi.height, shifted, color);
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  commitRoi(canvas, roi);
}

/** Fill a disk with anti-aliased edges. */
export function fillDisk(canvas: Canvas, cx: number, cy: number, r: number, color: Rgba): void {
  if (canvas.width === 0 || canvas.height === 0 || color.a <= 0) return;
  const reach = r + 1;
  const roi = extractRoi(canvas, cx - reach, cy - reach, cx + reach, cy + reach);
  if (roi === undefined) return;
  const res = rustRaster2dFillDisk(
    roi.rgba,
    roi.width,
    roi.height,
    cx - roi.bx0,
    cy - roi.by0,
    r,
    color,
  );
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  commitRoi(canvas, roi);
}

/** Stroke a circle outline of `width` with anti-aliased edges; exact at any radius. */
export function strokeRing(
  canvas: Canvas,
  cx: number,
  cy: number,
  r: number,
  width: number,
  color: Rgba,
): void {
  if (canvas.width === 0 || canvas.height === 0 || color.a <= 0) return;
  const reach = r + width / 2 + 1;
  const roi = extractRoi(canvas, cx - reach, cy - reach, cx + reach, cy + reach);
  if (roi === undefined) return;
  const res = rustRaster2dStrokeRing(
    roi.rgba,
    roi.width,
    roi.height,
    cx - roi.bx0,
    cy - roi.by0,
    r,
    width,
    color,
  );
  if (!res.ok) throw kernelErrorToModelingError(res.error);
  commitRoi(canvas, roi);
}

/** Parse the attribute list of one SVG start tag into a record. */
export function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:]*)="([^"]*)"/g)) {
    out[m[1] as string] = m[2] as string;
  }
  return out;
}

/** Parse a `points` list "x,y x,y ..." into a ring. */
export function parsePoints(text: string): Ring {
  const out: [number, number][] = [];
  for (const pair of text.trim().split(/\s+/)) {
    if (pair === '') continue;
    const [x, y] = pair.split(',');
    out.push([Number(x), Number(y)]);
  }
  return out;
}

/** Decode the five entities the sheet writer produces. */
export function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** Dash lengths in millimeters, e.g. "2 1" -> [2, 1]; a missing attribute is solid. */
export function parseDash(text: string | undefined): readonly number[] | undefined {
  if (text === undefined) return undefined;
  const values = text
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  return values.every((v) => Number.isFinite(v) && v >= 0) ? values : undefined;
}
