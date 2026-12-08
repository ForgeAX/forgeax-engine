import type { Result } from '@forgeax/engine-types';
import { rustBrepTransformShape } from '@forgeax/modeling-kernel';
import { cos, sin } from '../dmath';
import type { ModelingError } from '../errors';
import { unwrapBrepShape } from './ops';
import type { Shape } from './types';
import type { P3 } from './vec';

/**
 * A rigid placement: a proper rotation (rows of `rot` are its axes) followed by a translation.
 * Only rigid motions are accepted, so distances, angles and every pcurve in face (u, v) are preserved.
 */
export interface Placement {
  readonly rot: readonly [P3, P3, P3];
  readonly t: P3;
}

/** The identity placement. */
export const IDENTITY_PLACEMENT: Placement = {
  rot: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t: [0, 0, 0],
};

/** Rotation about a coordinate axis by `angle` radians (right-handed). */
export function axisRotation(axis: 0 | 1 | 2, angle: number): Placement['rot'] {
  const c = cos(angle);
  const s = sin(angle);
  if (axis === 0) {
    return [
      [1, 0, 0],
      [0, c, -s],
      [0, s, c],
    ];
  }
  if (axis === 1) {
    return [
      [c, 0, s],
      [0, 1, 0],
      [-s, 0, c],
    ];
  }
  return [
    [c, -s, 0],
    [s, c, 0],
    [0, 0, 1],
  ];
}

/**
 * Moves a shape rigidly. Topology, pcurves and tolerances are unchanged; every 3D point, frame, NURBS
 * control point and line direction is carried by the placement. The move is exact for every surface
 * and curve kind; cached evaluator state is keyed by object identity, so the moved data starts fresh.
 */
export function transformShape(shape: Shape, placement: Placement): Result<Shape, ModelingError> {
  return unwrapBrepShape(rustBrepTransformShape(shape, placement));
}
