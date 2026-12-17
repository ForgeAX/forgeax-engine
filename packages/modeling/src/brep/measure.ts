import { err, type Result } from '@forgeax/engine-types';
import { rustBrepMeasure, rustBrepMeasureTrimmedFace } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, type Shape } from './types';
import type { P3 } from './vec';

export interface FaceMeasure {
  readonly area: number;
  /** Signed contribution to the enclosed volume, `(1/3) int p . n dA` along the oriented normal. */
  readonly volume: number;
}

export interface Measure {
  readonly area: number;
  readonly volume: number;
  readonly centroid: P3 | null;
  readonly faces: readonly FaceMeasure[];
  readonly shells: readonly FaceMeasure[];
}

export interface TrimmedFaceMeasure {
  readonly area: number;
  readonly volume: number;
  /** Signed first volume moment about the world coordinate planes. */
  readonly moment: P3;
}

/** Green-boundary integrals on the face's oriented loops, including every hole and degenerate trim. */
export function measureTrimmedFace(shape: Shape, faceIndex: number): TrimmedFaceMeasure {
  const res = unwrapBrepDomain(rustBrepMeasureTrimmedFace(shape, faceIndex));
  if (!res.ok) throw res.error;
  return res.value;
}

/** Closed-form area and divergence-theorem volume per face, summed per shell; no tessellation. */
export function measure(shape: Shape): Result<Measure, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepMeasure(shape));
}
