import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFfDomainOutcome,
  type RustFfErrorPayload,
  rustFfHighlightLines,
  rustFfTraceHighlights,
} from '@forgeax/modeling-kernel';
import { atan2, cos } from './dmath';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import { cross, dot, length as norm, sub, type Tuple3 } from './geom';
import { kernelErrorToModelingError } from './mesh-store-rust';
import type { NurbsCurve, NurbsSurface } from './nurbs';
import { reflectionPhase, type ZebraOptions } from './surface-analysis';

/**
 * Which highlight lines to extract. `reflection`: the zebra's stripe borders, the lines
 * where the reflected view ray's angle around the stripe axis is a multiple of `width`
 * (`refine` is unused). `isophote`: the view-independent lines where the angle between the
 * patch normal (dS/du x dS/dv) and `direction` is a multiple of `step` degrees, so
 * n · direction = cos(k · step). `section`: planes cut p · normal = origin + k · step
 * with distances in meters. `weld`: largest distance between line ends chained across patch
 * boundaries, meters (default 1e-6 x the diagonal of the patches' bounding box).
 */
export type HighlightOptions = (
  | ({ readonly field: 'reflection' } & ZebraOptions)
  | {
      readonly field: 'isophote';
      readonly direction: Tuple3;
      /** Angle between neighbouring isophotes, degrees, in (0, 90]. */
      readonly step: number;
    }
  | {
      readonly field: 'section';
      readonly normal: Tuple3;
      /** Distance between neighbouring planes, meters (> 0). */
      readonly step: number;
      /** Plane offset of level 0 along `normal`, meters (default 0). */
      readonly origin?: number;
    }
) & {
  readonly weld?: number;
};

export interface HighlightLine {
  /** Cubic least-squares fit of the traced points. */
  readonly curve: NurbsCurve;
  /** The line's level: degrees for reflection/isophote, plane offset in meters for section. */
  readonly level: number;
  /** Indices of the patches the line crosses, in the order it crosses them. */
  readonly patches: readonly number[];
}

/** A traced point: exactly on the level, with its patch, parameters and normal. @internal */
export interface HighlightPoint {
  readonly p: Tuple3;
  readonly n: Tuple3;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
  /** Whether the point lies on a side of its patch. */
  readonly side: boolean;
}

/** A traced highlight line, chained across patches. @internal */
export interface HighlightTrace {
  readonly level: number;
  readonly points: readonly HighlightPoint[];
}

const MIN_LENGTH = 0.01;
const MIN_POINTS = 8;
const POLE = 5;
const POLE_COS = cos((POLE * Math.PI) / 180);

const distance = (a: Tuple3, b: Tuple3) => norm(sub(a, b));

function invalid(expected: string, detail: Record<string, unknown>): ModelingError {
  return modelingError('model-invalid-argument', expected, detail);
}

function ffErrorToModelingError(error: RustFfErrorPayload): ModelingError {
  return modelingError(
    error.code as ModelingErrorCode,
    error.expected || error.message,
    error.detail,
    error.hint ?? undefined,
  );
}

function unwrapFf<T>(res: KernelResult<RustFfDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(ffErrorToModelingError(res.value.error));
  return ok(res.value.value);
}

/** @internal */
export interface Field {
  /** Scalar per point and normal (NaN where the field is undefined). */
  readonly value: (p: Tuple3, n: Tuple3) => number;
  /** The field in line spacings, used to measure joint jumps. */
  readonly coordinate: (p: Tuple3, n: Tuple3) => number;
  /** The level values crossing (lo, hi]: [level index, value][]. */
  readonly levels: (lo: number, hi: number) => [number, number][];
  /** Reported value per level index: degrees, or meters for section. */
  readonly step: number;
  /** Reported value at level index zero (0 for reflection/isophote, origin for section). */
  readonly origin: number;
  /** Value range of a branch cut (cells spanning more than half of it are skipped). */
  readonly period: number;
}

function isophoteFieldOf(
  options: Extract<HighlightOptions, { readonly field: 'isophote' }>,
): Result<Field, ModelingError> {
  const step = options.step;
  if (!(Number.isFinite(step) && step > 0 && step <= 90))
    return err(invalid('isophote step is in (0, 90] degrees', { step }));
  const d = options.direction;
  const length = Array.isArray(d) && d.every(Number.isFinite) ? norm(d) : 0;
  if (!(length > 0))
    return err(invalid('isophote direction is a nonzero vector', { direction: d }));
  const direction: Tuple3 = [d[0] / length, d[1] / length, d[2] / length];
  const table: [number, number][] = [];
  for (let k = 1; k * step < 180; k++) table.push([k, cos((k * step * Math.PI) / 180)]);
  return ok({
    value: (_p, n) => dot(n, direction),
    coordinate: (_p, n) =>
      (atan2(norm(cross(n, direction)), dot(n, direction)) * 180) / Math.PI / step,
    levels: (lo, hi) => table.filter(([, c]) => lo < c && c <= hi),
    step,
    origin: 0,
    period: Number.POSITIVE_INFINITY,
  });
}

function sectionFieldOf(
  options: Extract<HighlightOptions, { readonly field: 'section' }>,
): Result<Field, ModelingError> {
  const step = options.step;
  if (!(Number.isFinite(step) && step > 0))
    return err(invalid('section step is a positive finite distance in meters', { step }));
  const n = options.normal;
  const scale =
    Array.isArray(n) && n.length === 3 && n.every(Number.isFinite)
      ? Math.max(Math.abs(n[0] as number), Math.abs(n[1] as number), Math.abs(n[2] as number))
      : 0;
  if (!(scale > 0)) return err(invalid('section normal is a nonzero finite vector', { normal: n }));
  const scaled: Tuple3 = [n[0] / scale, n[1] / scale, n[2] / scale];
  const length = norm(scaled);
  const normal: Tuple3 = [scaled[0] / length, scaled[1] / length, scaled[2] / length];
  const origin = options.origin ?? 0;
  if (!Number.isFinite(origin))
    return err(invalid('section origin is a finite plane offset in meters', { origin }));
  const levels = (lo: number, hi: number): [number, number][] => {
    const first = Math.floor((lo - origin) / step) + 1;
    const last = Math.floor((hi - origin) / step);
    const out: [number, number][] = [];
    if (!Number.isFinite(first) || !Number.isFinite(last)) return out;
    for (let k = first; k <= last; k++) out.push([k, origin + k * step]);
    return out;
  };
  return ok({
    value: (p) => dot(p, normal),
    coordinate: (p) => (dot(p, normal) - origin) / step,
    levels,
    step,
    origin,
    period: Number.POSITIVE_INFINITY,
  });
}

/** The scalar field of a highlight view (see `HighlightOptions`). @internal */
export function fieldOf(options: HighlightOptions): Result<Field, ModelingError> {
  if (options.field === 'reflection') {
    const reflection = reflectionPhase(options);
    if (!reflection.ok) return reflection;
    const { phase, axial } = reflection.value;
    const value = (p: Tuple3, n: Tuple3) => (axial(p, n) > POLE_COS ? Number.NaN : phase(p, n));
    const levels = (lo: number, hi: number): [number, number][] => {
      const out: [number, number][] = [];
      for (let k = Math.floor(lo) + 1; k <= hi; k++) out.push([k, k]);
      return out;
    };
    return ok({
      value,
      coordinate: value,
      levels,
      step: options.width ?? 4,
      origin: 0,
      period: reflection.value.period,
    });
  }
  if (options.field === 'isophote') return isophoteFieldOf(options);
  if (options.field === 'section') return sectionFieldOf(options);
  return err(
    invalid("field is 'reflection', 'isophote' or 'section'", {
      field: (options as { readonly field?: unknown }).field,
    }),
  );
}

/** Whether traced points make a line worth judging (enough points, not tiny). @internal */
export function longEnough(points: readonly HighlightPoint[], diagonal: number): boolean {
  if (points.length < MIN_POINTS) return false;
  let length = 0;
  for (let k = 1; k < points.length; k++)
    length += distance((points[k] as HighlightPoint).p, (points[k - 1] as HighlightPoint).p);
  return length >= MIN_LENGTH * diagonal;
}

/**
 * Trace the highlight lines of `surfaces` through the Rust WASM kernel (`mk_ff_highlight_lines`).
 * @internal
 */
export function traceHighlights(
  surfaces: readonly NurbsSurface[],
  options: HighlightOptions,
  _skip?: (patch: number, s: number, t: number) => boolean,
): Result<
  {
    readonly traces: readonly HighlightTrace[];
    readonly step: number;
    readonly origin: number;
    readonly diagonal: number;
  },
  ModelingError
> {
  const checked = fieldOf(options);
  if (!checked.ok) return checked;
  return unwrapFf(rustFfTraceHighlights(surfaces, options));
}

/** Extract the highlight lines of `surfaces` as fitted curves (see `HighlightOptions`). */
export function highlightLines(
  surfaces: readonly NurbsSurface[],
  options: HighlightOptions,
): Result<{ readonly lines: readonly HighlightLine[] }, ModelingError> {
  const checked = fieldOf(options);
  if (!checked.ok) return checked;
  const res = unwrapFf(rustFfHighlightLines(surfaces, options));
  if (!res.ok) return res;
  return ok({ lines: res.value });
}
