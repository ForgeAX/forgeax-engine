import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepChamferBetween,
  rustBrepChamferEdgeGeometry,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { BlendSide } from './blend';
import type { EdgeBlend } from './fillet';
import { brepFail, type Curve, type Shape } from './types';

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
 * The equal-distance chamfer of an edge between faces `a` and `b`: the ruled face through the two
 * setback curves at distance `d` from the edge (chord distance on a curved section). Extrusion pairs
 * give a plane; revolution pairs give a plane, cylinder or cone. `center` is the edge point and the
 * spine is the edge itself.
 */
export function chamferBetween(
  edge: Curve,
  t: number,
  a: BlendSide,
  b: BlendSide,
  d: number,
  tol: number,
): Result<EdgeBlend, ModelingError> {
  return unwrapBrep(rustBrepChamferBetween(edge, t, a, b, d, tol));
}

/** `chamferBetween` for edge `e` of a shape. */
export function chamferEdgeGeometry(
  shape: Shape,
  e: number,
  d: number,
): Result<EdgeBlend, ModelingError> {
  if (!Number.isInteger(e) || e < 0) {
    return brepFail('brep-bad-argument', 'a regular edge index', { edge: e });
  }
  return unwrapBrep(rustBrepChamferEdgeGeometry(shape, e, d));
}
