import { err, type Result } from '@forgeax/engine-types';
import { rustBrepDeriveFeatureConstraints, rustBrepValidate } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { type BrepIssue, precheckJsShape } from './structure';
import { brepError, type Shape } from './types';

export type { BrepIssue };

export interface ShellTopology {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly euler: number;
  readonly genus: number;
}

/** Exact solid facts, present only when the Shape validates. */
export interface SolidReport {
  readonly source: 'exact';
  readonly volume: number;
  /** Present only when a density option was supplied. */
  readonly mass?: number;
}

export interface ValidationOptions {
  /** Mass density; must be a finite number above 0. */
  readonly density?: number;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly issues: readonly BrepIssue[];
  /** Per shell; degenerate edges (poles, apexes) are not edges of the surface complex. */
  readonly shells: readonly ShellTopology[];
  readonly solid?: SolidReport;
}

const settled = new WeakMap<Shape, ValidationReport>();

/** A Shape whose top level and tables are all frozen is an immutable value, so its report cannot go stale. */
function isImmutable(shape: Shape): boolean {
  return (
    Object.isFrozen(shape) &&
    Object.isFrozen(shape.vertices) &&
    Object.isFrozen(shape.curves) &&
    Object.isFrozen(shape.surfaces) &&
    Object.isFrozen(shape.edges) &&
    Object.isFrozen(shape.coedges) &&
    Object.isFrozen(shape.loops) &&
    Object.isFrozen(shape.faces) &&
    Object.isFrozen(shape.shells)
  );
}

function validateShape(shape: Shape, options?: ValidationOptions): ValidationReport {
  const density = options?.density;
  if (
    density !== undefined &&
    !(typeof density === 'number' && Number.isFinite(density) && density > 0)
  ) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a finite density above 0', ids: {} }],
      shells: [],
    };
  }
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return { ok: false, issues: [guard], shells: [] };
  const res = rustBrepValidate(shape, options);
  if (!res.ok) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: res.error.reason, ids: {} }],
      shells: [],
    };
  }
  return res.value as ValidationReport;
}

/**
 * Structural and geometric consistency of a Shape; never throws. An immutable Shape is validated once: the
 * assembler validates every Shape it builds, so a kernel result passed back in as an operand is not re-measured.
 */
export function validate(shape: Shape, options?: ValidationOptions): ValidationReport {
  try {
    if (options !== undefined || shape === null || typeof shape !== 'object' || !isImmutable(shape))
      return validateShape(shape, options);
    const known = settled.get(shape);
    if (known !== undefined) return known;
    const report = validateShape(shape, options);
    settled.set(shape, report);
    return report;
  } catch {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a well-formed Shape value', ids: {} }],
      shells: [],
    };
  }
}

/** Floor of every tolerance: below this f64 geometry carries no information. */
export const TOL_FLOOR = 1e-9;

export interface ToleranceOptions {
  readonly tol?: number;
  readonly maxTol?: number;
}

export interface ToleranceModel {
  readonly tol: number;
  readonly maxTol: number;
}

/**
 * One face patch. It has the shape of the kernel's `NamedSurface`, so the list goes straight into
 * `checkSurfaceQuality`, `highlightLines`, `surfaceDeviation` and the other surface views.
 */
export interface ContinuityOptions {
  /** Face-to-face distance above which an edge is `open`; default `shape.maxTol`. */
  readonly gapTol?: number;
  /** Normal angle in radians above which an edge is a crease (`G0`); default 1e-4. */
  readonly angleTol?: number;
  /** Relative cross-edge normal curvature difference above which a tangent edge is only `G1`; default 0.02. */
  readonly curvatureTol?: number;
  /** Samples per edge, at the midpoints of equal parameter intervals; default 9. */
  readonly samples?: number;
}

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
