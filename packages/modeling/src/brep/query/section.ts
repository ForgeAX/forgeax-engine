import { ok, type Result } from '@forgeax/engine-types';
import { rustBrepSectionByPlane } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { unwrapBrepDomain } from '../ops';
import { brepFail, type Shape } from '../types';
import { len3, type P3, scale3 } from '../vec';
import type { JoinedCurve } from './stitch';

export interface Plane {
  readonly origin: P3;
  readonly normal: P3;
}

export interface SectionOptions {
  /** Grid cells per side of each face's parameter box (default 64). */
  readonly resolution?: number;
  /** Largest vertex distance from the plane accepted for a coplanar face (default `shape.tol`). */
  readonly flatTol?: number;
}

export interface PlaneSection {
  readonly plane: Plane;
  /** The cut, with face curves joined across shared edges. */
  readonly curves: readonly JoinedCurve[];
  /** Faces that lie in the plane; they are reported, not turned into curves. */
  readonly coplanarFaces: readonly number[];
  /** Largest distance of a curve vertex from the plane (the vertices are bisected onto it). */
  readonly residual: number;
  /** Largest distance from the plane of a chord midpoint: sag of the polylines between vertices. */
  readonly chordResidual: number;
}

export function unitPlane(plane: Plane): Result<Plane, ModelingError> {
  const n = len3(plane.normal);
  if (!(n > 1e-12) || !plane.origin.every(Number.isFinite) || !plane.normal.every(Number.isFinite))
    return brepFail('brep-bad-argument', 'a plane with a finite origin and a non-zero normal', {
      reason: 'section-plane',
    });
  return ok({ origin: plane.origin, normal: scale3(plane.normal, 1 / n) });
}

/** Traces the intersection of the plane with every face of the shape as polylines on the real surface. */
export function sectionByPlane(
  shape: Shape,
  plane: Plane,
  options: SectionOptions = {},
): Result<PlaneSection, ModelingError> {
  const res = options.resolution;
  if (res !== undefined && (!Number.isInteger(res) || res < 2 || res > 1024)) {
    return brepFail('brep-bad-argument', 'an integer resolution in [2, 1024]', {
      reason: 'section-resolution',
    });
  }
  return unwrapBrepDomain(rustBrepSectionByPlane(shape, plane, options));
}
