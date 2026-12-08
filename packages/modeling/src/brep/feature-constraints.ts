import { err, type Result } from '@forgeax/engine-types';
import {
  rustBrepDeriveFeatureConstraints,
  rustBrepInspectConstraints,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, type Shape } from './types';

/**
 * What a quad layout must honour along a B-rep curve. The set is closed on purpose: a consumer switches on
 * `kind` only, never on `origin`.
 *
 * - `align-tangent`: the first row of quads runs along the curve, so the cross edges meet it at 90 degrees.
 * - `even-count`: the total sample count of the listed edges is even (a trimmed face pairs triangles into quads).
 * - `continue-across`: quad rows continue through the listed tangent-continuous edges into the neighbour face.
 */
export type ConstraintKind = 'align-tangent' | 'even-count' | 'continue-across';

/** Which B-rep fact produced the constraint; informational, for inspection and tests. */
export type ConstraintOrigin = 'trim-loop' | 'sharp-edge' | 'g1-chain';

export interface FeatureConstraint {
  /** Stable across runs: `<kind>:<origin>:<key>` built from B-rep ids. */
  readonly id: string;
  readonly kind: ConstraintKind;
  readonly origin: ConstraintOrigin;
  /**
   * B-rep edge ids; for a trim loop in loop order, degenerate (pole) edges left out. Every consumer samples these
   * edges once and publishes the same mesh ids to every face in `faces` (ring-id sharing).
   */
  readonly edges: readonly number[];
  /** Every face that uses one of `edges`, ascending. */
  readonly faces: readonly number[];
  /** Set for `trim-loop`: the loop index in `shape.loops`. */
  readonly loop?: number;
  /** Fail closed (`model-partial`) when unmet, instead of dropping the constraint. */
  readonly hard: boolean;
}

export interface FeatureConstraintSet {
  readonly constraints: readonly FeatureConstraint[];
  /** Faces whose boundary is trimmed: holes, or an outer loop that is not an iso-rectangle. */
  readonly trimmedFaces: readonly number[];
}

export function constraintsOfFace(set: FeatureConstraintSet, face: number): FeatureConstraint[] {
  return set.constraints.filter((c) => c.faces.includes(face));
}

/**
 * Derives the constraints from topology and surface kinds only (exact continuity grades from
 * `measureContinuity`, never a tessellation).
 */
export function deriveFeatureConstraints(
  shape: Shape,
): Result<FeatureConstraintSet, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepDeriveFeatureConstraints(shape));
}

export interface ConstraintInspection {
  readonly constraints: readonly FeatureConstraint[];
  readonly byKind: Readonly<Record<ConstraintKind, number>>;
  readonly byOrigin: Readonly<Record<ConstraintOrigin, number>>;
  readonly trimmedFaces: readonly number[];
}

/** A JSON-safe summary for AI callers: the derived set plus counts per kind and origin. */
export function inspectConstraints(shape: Shape): Result<ConstraintInspection, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepInspectConstraints(shape));
}
