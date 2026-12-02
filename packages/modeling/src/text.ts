import { ok, type Result } from '@forgeax/engine-types';
import { invalidArgument, type ModelingError } from './errors';
import type { Point2 } from './primitives';
import { type OffsetOptions, type RegionResult, region2d } from './region2d';

/**
 * A single-stroke engineering font on a 4 x 6 grid (cap height 6, advance 6): capital
 * letters, digits and `- . / + : #`. Text becomes polylines, then `region2d.stroke`
 * gives filled outlines for decal textures or surface imprints. Each pen stroke stores alternating x, y coordinates.
 */
type Glyph = readonly (readonly number[])[];
export const STROKE_ADVANCE = 6;

const O: Glyph = [[1, 0, 0, 1, 0, 5, 1, 6, 3, 6, 4, 5, 4, 1, 3, 0, 1, 0]];
const P: Glyph = [[0, 0, 0, 6, 3, 6, 4, 5, 4, 4, 3, 3, 0, 3]];

const GLYPHS: Readonly<Record<string, Glyph>> = {
  A: [
    [0, 0, 0, 4, 2, 6, 4, 4, 4, 0],
    [0, 3, 4, 3],
  ],
  B: [[0, 3, 3, 3, 4, 2, 4, 1, 3, 0, 0, 0, 0, 6, 3, 6, 4, 5, 4, 4, 3, 3]],
  C: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1]],
  D: [[0, 0, 0, 6, 2, 6, 4, 4, 4, 2, 2, 0, 0, 0]],
  E: [
    [4, 6, 0, 6, 0, 0, 4, 0],
    [0, 3, 3, 3],
  ],
  F: [
    [4, 6, 0, 6, 0, 0],
    [0, 3, 3, 3],
  ],
  G: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1, 4, 3, 2, 3]],
  H: [
    [0, 0, 0, 6],
    [4, 0, 4, 6],
    [0, 3, 4, 3],
  ],
  I: [
    [1, 6, 3, 6],
    [2, 6, 2, 0],
    [1, 0, 3, 0],
  ],
  J: [[4, 6, 4, 1, 3, 0, 1, 0, 0, 1]],
  K: [
    [0, 0, 0, 6],
    [4, 6, 0, 2],
    [1, 3, 4, 0],
  ],
  L: [[0, 6, 0, 0, 4, 0]],
  M: [[0, 0, 0, 6, 2, 3, 4, 6, 4, 0]],
  N: [[0, 0, 0, 6, 4, 0, 4, 6]],
  O,
  P,
  Q: [...O, [2, 2, 4, 0]],
  R: [...P, [2, 3, 4, 0]],
  S: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 4, 1, 3, 3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1]],
  T: [
    [0, 6, 4, 6],
    [2, 6, 2, 0],
  ],
  U: [[0, 6, 0, 1, 1, 0, 3, 0, 4, 1, 4, 6]],
  V: [[0, 6, 2, 0, 4, 6]],
  W: [[0, 6, 1, 0, 2, 4, 3, 0, 4, 6]],
  X: [
    [0, 6, 4, 0],
    [0, 0, 4, 6],
  ],
  Y: [
    [0, 6, 2, 3, 4, 6],
    [2, 3, 2, 0],
  ],
  Z: [[0, 6, 4, 6, 0, 0, 4, 0]],
  '0': [...O, [1, 1, 3, 5]],
  '1': [
    [1, 5, 2, 6, 2, 0],
    [1, 0, 3, 0],
  ],
  '2': [[0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 0, 0, 4, 0]],
  '3': [
    [0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1],
    [1, 3, 3, 3],
  ],
  '4': [[3, 0, 3, 6, 0, 2, 4, 2]],
  '5': [[4, 6, 0, 6, 0, 3, 3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1]],
  '6': [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1, 4, 2, 3, 3, 0, 3]],
  '7': [[0, 6, 4, 6, 1, 0]],
  '8': [
    [
      1, 3, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 3, 3, 1, 3, 0, 2, 0, 1, 1, 0, 3, 0, 4, 1, 4, 2, 3,
      3,
    ],
  ],
  '9': [[4, 3, 1, 3, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 1, 3, 0, 1, 0, 0, 1]],
  '-': [[1, 3, 3, 3]],
  '.': [[1.8, 0, 2.2, 0]],
  '/': [[0, 0, 4, 6]],
  '+': [
    [2, 1, 2, 5],
    [0, 3, 4, 3],
  ],
  ':': [
    [1.8, 1, 2.2, 1],
    [1.8, 5, 2.2, 5],
  ],
  '#': [
    [1, 0, 1.5, 6],
    [2.5, 0, 3, 6],
    [0, 2, 4, 2],
    [0, 4, 4, 4],
  ],
  ' ': [],
};

/** Extra engineering symbols admitted by the drawing rasterizer. */
const RASTER_SYMBOLS: Readonly<Record<string, Glyph>> = {
  '\u00d8': [...O, [0, 0, 4, 6]],
  '!': [
    [2, 6, 2, 2],
    [1.9, 0, 2.1, 0],
  ],
  '"': [
    [1, 6, 1, 4],
    [3, 6, 3, 4],
  ],
  $: [
    [4, 5, 3, 6, 1, 6, 0, 5, 0, 4, 1, 3, 3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1],
    [2, 0, 2, 6],
  ],
  '%': [
    [0, 6, 4, 0],
    [0, 5, 1, 5, 1, 6, 0, 6, 0, 5],
    [3, 1, 4, 1, 4, 0, 3, 0, 3, 1],
  ],
  '&': [[4, 0, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 0, 1, 0, 0, 4, 0]],
  "'": [[2, 6, 2, 4]],
  '(': [[3, 6, 1, 4, 1, 2, 3, 0]],
  ')': [[1, 6, 3, 4, 3, 2, 1, 0]],
  '*': [
    [2, 4, 2, 2],
    [0, 5, 4, 3],
    [0, 3, 4, 5],
  ],
  ',': [[2, 1, 1, -1]],
  ';': [
    [1.9, 4, 2.1, 4],
    [2, 1, 1, -1],
  ],
  '<': [[4, 5, 0, 3, 4, 1]],
  '=': [
    [0, 4, 4, 4],
    [0, 2, 4, 2],
  ],
  '>': [[0, 5, 4, 3, 0, 1]],
  '?': [
    [0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 2, 3, 2, 2],
    [2, 0.5, 2, 0],
  ],
  '@': [
    [4, 1, 4, 5, 2, 6, 0, 5, 0, 1, 2, 0, 4, 1],
    [2, 2, 2, 4],
  ],
  '[': [[3, 6, 1, 6, 1, 0, 3, 0]],
  '\\': [[0, 6, 4, 0]],
  ']': [[1, 6, 3, 6, 3, 0, 1, 0]],
  '^': [[0, 4, 2, 6, 4, 4]],
  _: [[0, -1, 4, -1]],
  '`': [[1, 6, 2, 5]],
  '{': [[3, 6, 2, 6, 2, 4, 1, 3, 2, 2, 2, 0, 3, 0]],
  '|': [[2, 6, 2, -1]],
  '}': [[1, 6, 2, 6, 2, 4, 3, 3, 2, 2, 2, 0, 1, 0]],
  '~': [[0, 3, 1, 4, 3, 2, 4, 3]],
  '°': [[1, 5, 2, 6, 3, 5, 2, 4, 1, 5]],
  '±': [
    [2, 4, 2, 1],
    [0, 2.5, 4, 2.5],
    [0, -0.5, 4, -0.5],
  ],
  '×': [
    [0, 5, 4, 1],
    [0, 1, 4, 5],
  ],
};

/** Characters the stroke font draws (lowercase letters map to capitals). */
export const TEXT_CHARACTERS: string = Object.keys(GLYPHS).join('');

export interface TextOptions {
  /** Cap height in region units (default 1). */
  readonly height?: number;
  /** Stroke width as a fraction of the cap height (default 0.12). */
  readonly weight?: number;
  /** Extra space between characters, as a fraction of the cap height (default 0). */
  readonly tracking?: number;
  /** 'left' (default) starts at x = 0, 'center' centers the line on x = 0. */
  readonly align?: 'left' | 'center';
  /** Italic shear (x += slant * y, default 0). */
  readonly slant?: number;
}

function appendGlyph(
  lines: Point2[][],
  glyph: Glyph,
  unit: number,
  origin: number,
  slant: number,
): void {
  for (const stroke of glyph) {
    const line = new Array<Point2>(stroke.length / 2);
    for (let j = 0; j < stroke.length; j += 2) {
      const x = stroke[j] as number,
        y = stroke[j + 1] as number;
      line[j / 2] = [origin + x * unit + slant * y * unit, y * unit];
    }
    lines.push(line);
  }
}

/** Project one drawing character into fresh raster-space polylines. */
export function rasterGlyph(ch: string, unit: number): Point2[][] | null {
  const upper = ch.toUpperCase();
  const glyph = RASTER_SYMBOLS[ch] ?? GLYPHS[upper];
  if (glyph !== undefined) {
    const lines: Point2[][] = [];
    appendGlyph(lines, glyph, unit, 0, 0);
    return lines;
  }
  // One Unicode code point may expand into several shared capital letters.
  if (upper.length <= 1) return null;
  const expanded = textStrokes(ch, { height: STROKE_ADVANCE });
  if (!expanded.ok || expanded.value.length === 0) return null;
  return expanded.value.map((line) => line.map(([x, y]): Point2 => [x * unit, y * unit]));
}

/** Stroke polylines of one line of text; the baseline is y = 0. */
export function textStrokes(
  text: string,
  options: TextOptions = {},
): Result<Point2[][], ModelingError> {
  const height = options.height ?? 1;
  if (!Number.isFinite(height) || height <= 0) {
    return invalidArgument('height is a finite length > 0', { height });
  }
  const unit = height / 6;
  const advance = STROKE_ADVANCE * unit + (options.tracking ?? 0) * height;
  const slant = options.slant ?? 0;
  const lines: Point2[][] = [];
  let count = 0;
  for (const ch of text.toUpperCase()) {
    const glyph = GLYPHS[ch];
    if (glyph === undefined) {
      return invalidArgument(`text uses only the characters ${JSON.stringify(TEXT_CHARACTERS)}`, {
        character: ch,
        index: count,
      });
    }
    appendGlyph(lines, glyph, unit, count * advance, slant);
    count++;
  }
  if (options.align === 'center' && count > 0) {
    const width = (count - 1) * advance + 4 * unit;
    for (const line of lines) for (const p of line) (p as [number, number])[0] -= width / 2;
  }
  return ok(lines);
}

/** Filled outlines of one line of text (`region2d.stroke` of its strokes, round ends). */
export function textRegion(
  text: string,
  options: TextOptions & Pick<OffsetOptions, 'tolerance' | 'compute' | 'arcTolerance'> = {},
): Result<RegionResult, ModelingError> {
  const strokes = textStrokes(text, options);
  if (!strokes.ok) return strokes;
  const height = options.height ?? 1;
  const weight = options.weight ?? 0.12;
  if (!Number.isFinite(weight) || weight <= 0 || weight > 0.5) {
    return invalidArgument('weight is a fraction in (0, 0.5]', {
      weight,
    });
  }
  return region2d.stroke(strokes.value, (weight * height) / 2, {
    cap: 'round',
    join: 'round',
    tolerance: options.tolerance ?? height * 1e-6,
    arcTolerance: options.arcTolerance ?? height * 0.002,
    ...(options.compute === undefined ? {} : { compute: options.compute }),
  });
}
