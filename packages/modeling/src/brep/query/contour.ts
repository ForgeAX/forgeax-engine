import { ok, type Result } from '@forgeax/engine-types';
import { type RustBrepContourField, rustBrepContourFace } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { unwrapBrepDomain } from '../ops';
import type { Shape } from '../types';
import type { P2, P3 } from '../vec';

export type ContourField = RustBrepContourField;

/** A polyline traced on one face: `uv` and the surface points at those parameters. */
export interface FaceCurve {
  readonly face: number;
  readonly uv: readonly P2[];
  readonly points: readonly P3[];
  readonly closed: boolean;
}

export interface FaceContours {
  readonly curves: FaceCurve[];
  /** True when the scalar field is within `flatTol` of zero at every examined node (the face lies in the level set). */
  readonly flat: boolean;
  /** Largest |value| over the emitted vertices (bisected onto the level set, so near rounding). */
  readonly residual: number;
  /**
   * Largest |value| at the parameter midpoint of every chord: a sag indicator of the polyline
   * between vertices (not a proven bound); it shrinks with `res`.
   */
  readonly chordResidual: number;
}

/** Extract the zero level set of an analytic scalar field on one trimmed face, delegated to Rust/WASM. */
export function contourFace(
  shape: Shape,
  face: number,
  field: ContourField,
  resolution = 64,
  flatTol = 0,
): Result<FaceContours, ModelingError> {
  const res = unwrapBrepDomain(rustBrepContourFace(shape, face, field, resolution, flatTol));
  if (!res.ok) return res;
  return ok({
    curves: [...res.value.curves],
    flat: res.value.flat,
    residual: res.value.residual,
    chordResidual: res.value.chordResidual,
  });
}
