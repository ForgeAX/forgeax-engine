// M-QF5: the cross field of B-rep faces under a FeatureConstraintSet. Delegates tessellation,
// constraint derivation, Dirichlet alignment, no-singularity zone pinning, and 4-RoSy solving to
// the Rust/WASM kernel (`@forgeax/modeling-kernel`).

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepConstrainedFaceField,
} from '@forgeax/modeling-kernel';
import type { FeatureConstraintSet } from '../brep/feature-constraints';
import type { TessellateOptions } from '../brep/tessellate';
import type { Shape } from '../brep/types';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { CrossFieldReport } from './cross-field';
import type { CrossField } from './field';

export interface ConstrainedFieldOptions {
  readonly tessellate?: TessellateOptions;
  /** B-rep faces to mesh (default all). Mesh edges on the border of the selection are boundary features. */
  readonly faces?: readonly number[];
  /**
   * Half-width of the no-singularity zone, in median hard-loop segment lengths (default 2). A triangle
   * joins the zone when its centroid is that close to a hard loop and the loop reaches it without
   * crossing a feature edge; no singularity may lie that close, or on a vertex of a zone triangle. 0
   * turns the zone off (the M-QF5 falsifier).
   */
  readonly zoneWidth?: number;
  /** Largest disagreement, in degrees mod 90, between neighbouring zone pins (default 40, at most 45). */
  readonly maxPinJumpDegrees?: number;
}

export interface ConstrainedFieldReport {
  readonly cross: CrossFieldReport;
  /** Mesh edges (vertex pairs) taken from `align-tangent` constraints. */
  readonly alignedEdges: number;
  /** Segments of the loops that carry a hard constraint. */
  readonly hardSegments: number;
  /** Zone half-width in mesh units: `zoneWidth` times the median hard-loop segment length. */
  readonly zoneDistance: number;
  readonly zoneTriangles: number;
  /** Largest mod-90 disagreement between neighbouring pinned zone triangles, in degrees. */
  readonly maxPinJumpDegrees: number;
  /** Nonzero-index vertices of the solved field, and how many touch a zone triangle (always 0 on success). */
  readonly singularities: number;
  readonly singularitiesInZone: number;
}

export interface ConstrainedField {
  readonly field: CrossField;
  /** B-rep face of each triangle of `field.mesh`. */
  readonly faceOf: Uint32Array;
  /** 1 for triangles of the no-singularity zone, per triangle of `field.mesh`. */
  readonly zone: Uint8Array;
  /** Mesh-vertex pairs (ids of `field.mesh`) of the aligned feature edges and of the hard-loop segments. */
  readonly aligned: readonly (readonly [number, number])[];
  readonly hardLoops: readonly (readonly [number, number])[];
  readonly constraints: FeatureConstraintSet;
  readonly report: ConstrainedFieldReport;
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

/**
 * The smoothest cross field on the selected faces of `shape` that is aligned to every `align-tangent`
 * constraint edge and has no singularity within `zoneWidth` median segment lengths of a hard loop.
 */
export function constrainedFaceField(
  shape: Shape,
  options: ConstrainedFieldOptions = {},
): Result<ConstrainedField, ModelingError> {
  return unwrapBrep(rustBrepConstrainedFaceField(shape, options));
}
