import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepApplyPattern,
  rustBrepCircularPattern,
  rustBrepLinearPattern,
  rustBrepMirrorPair,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BooleanOp } from './boolean';
import { BREP_LIMITS, brepFail, deepFreeze, type Shape } from './types';
import type { P3 } from './vec';

export interface PatternLine {
  readonly origin: P3;
  readonly direction: P3;
}

export interface LinearPatternOptions {
  /** Direction of the row; normalised. */
  readonly direction: P3;
  /** Distance between neighbouring copies, > 0. */
  readonly spacing: number;
  /** Copies including the original, an integer in [1, 4096]. */
  readonly count: number;
}

export interface CircularPatternOptions {
  readonly axis: PatternLine;
  /** Copies including the original, an integer in [1, 4096]. */
  readonly count: number;
  /** Total angle in radians, default a full turn (copies then step by sweep / count; else by sweep / (count - 1)). */
  readonly sweep?: number;
}

const bad = (expected: string, ids: Record<string, unknown> = {}) =>
  brepFail<never>('brep-bad-argument', expected, ids);

const finite3 = (p: unknown): p is P3 =>
  Array.isArray(p) && p.length === 3 && p.every((x) => typeof x === 'number' && Number.isFinite(x));

function validCount(count: number): boolean {
  return Number.isInteger(count) && count >= 1 && count <= BREP_LIMITS.faces;
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

function unwrapShapes(
  res: KernelResult<RustBrepDomainOutcome<readonly Shape[]>>,
): Result<Shape[], ModelingError> {
  const out = unwrapBrep(res);
  return out.ok ? ok(out.value.map((s) => deepFreeze(s))) : out;
}

/** `count` copies of `tool` in a row; copy 0 is `tool` itself. */
export function linearPattern(
  tool: Shape,
  options: LinearPatternOptions,
): Result<Shape[], ModelingError> {
  if (!finite3(options.direction)) return bad('a finite non-zero direction');
  if (!validCount(options.count)) return bad('an integer count in [1, 4096]');
  return unwrapShapes(rustBrepLinearPattern(tool, options));
}

/** `count` copies of `tool` turned about `axis`; copy 0 is `tool` itself. */
export function circularPattern(
  tool: Shape,
  options: CircularPatternOptions,
): Result<Shape[], ModelingError> {
  if (!finite3(options.axis?.direction) || !finite3(options.axis?.origin)) {
    return bad('an axis with a finite origin and a finite non-zero direction');
  }
  if (!validCount(options.count)) return bad('an integer count in [1, 4096]');
  return unwrapShapes(rustBrepCircularPattern(tool, options));
}

/** `tool` and its half turn about `line`. */
export function mirrorPair(tool: Shape, line: PatternLine): Result<Shape[], ModelingError> {
  if (!finite3(line?.direction) || !finite3(line?.origin)) {
    return bad('a line with a finite origin and a finite non-zero direction');
  }
  return unwrapShapes(rustBrepMirrorPair(tool, line));
}

/** Applies each tool copy to `base` in order with `op`; stops at the first copy the boolean refuses. */
export function applyPattern(
  base: Shape,
  tools: readonly Shape[],
  op: BooleanOp = 'difference',
): Result<Shape, ModelingError> {
  const out = unwrapBrep(rustBrepApplyPattern(base, tools, op));
  return out.ok ? ok(deepFreeze(out.value)) : out;
}
