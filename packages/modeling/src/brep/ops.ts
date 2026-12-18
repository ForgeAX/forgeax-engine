import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepShape,
  rustBrepBooleanSolids,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { deepFreeze, type Shape } from './types';

export interface OpCounts {
  segmentPairs: number;
  segmentGaps: number;
  surfaceEvals: number;
  curveEvals: number;
  quadratureEvals: number;
  triangulations: number;
  triangulationPoints: number;
  vertexCalls: number;
  vertexProbes: number;
  finiteChecks: number;
}

export type OpKind = keyof OpCounts;

export const OP_KINDS: readonly OpKind[] = [
  'segmentPairs',
  'segmentGaps',
  'surfaceEvals',
  'curveEvals',
  'quadratureEvals',
  'triangulations',
  'triangulationPoints',
  'vertexCalls',
  'vertexProbes',
  'finiteChecks',
];

let active: OpCounts | undefined;

export function tally(kind: OpKind, n = 1): void {
  if (active !== undefined) active[kind] += n;
}

export function getActiveOpCounts(): OpCounts | undefined {
  return active;
}

export function setActiveOpCounts(next: OpCounts | undefined): void {
  active = next;
}

/** Convert a structured Rust B-Rep error payload into an exact `ModelingError`. */
export function brepKernelError(payload: RustBrepErrorPayload): ModelingError {
  const detail =
    payload.detail !== null &&
    typeof payload.detail === 'object' &&
    Object.keys(payload.detail).length > 0
      ? payload.detail
      : undefined;
  return modelingError(
    payload.code as ModelingErrorCode,
    payload.expected,
    detail,
    payload.hint ?? undefined,
  );
}

/** Unwrap a Rust B-Rep domain outcome into `@forgeax/engine-modeling`'s `Result<T, ModelingError>`. */
export function unwrapBrepDomain<T>(
  res: KernelResult<RustBrepDomainOutcome<T>>,
): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(brepKernelError(res.value.error));
  return ok(res.value.value);
}

/** Unwrap a Rust B-Rep shape outcome and deep-freeze it (preserving WeakMap handle identity). */
export function unwrapBrepShape(
  res: KernelResult<RustBrepDomainOutcome<RustBrepShape>>,
): Result<Shape, ModelingError> {
  const unwrapped = unwrapBrepDomain(res);
  return unwrapped.ok ? ok(deepFreeze(unwrapped.value as Shape)) : unwrapped;
}

/** Solid boolean operation between two internal B-rep shapes. */
export type BooleanOp = 'union' | 'difference' | 'intersect';

export function booleanSolids(a: Shape, b: Shape, op: BooleanOp): Result<Shape, ModelingError> {
  return unwrapBrepShape(rustBrepBooleanSolids(a, b, op));
}
