import type { Result } from '@forgeax/engine-types';
import {
  rustBrepBuildBox,
  rustBrepBuildCone,
  rustBrepBuildCylinder,
  rustBrepBuildExtrude,
  rustBrepBuildRevolve,
  rustBrepBuildSphere,
  rustBrepBuildTorus,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { unwrapBrepShape } from './ops';
import { isPointList } from './profile';
import { markValidStructure } from './structure';
import { frameDefect } from './surfaces';
import type { ToleranceOptions } from './tolerance';
import { brepFail, type Frame, type Shape } from './types';
import type { P2, P3 } from './vec';

/** Placement, naming and tolerance shared by every builder. Shapes are built in the local frame `z` up. */
export interface BuildOptions extends ToleranceOptions {
  readonly frame?: Frame;
  /** Face labels are `<label>.<face>`; the default is the builder name. */
  readonly label?: string;
  readonly role?: string;
}

export interface BoxOptions extends BuildOptions {
  /** Edge lengths along the frame x, y and z; the box is centered on the frame origin. */
  readonly size: P3;
}

export interface CylinderOptions extends BuildOptions {
  readonly radius: number;
  /** Centered on the frame origin along the frame z. */
  readonly height: number;
}

/** Base circle at `-height / 2`, apex at `+height / 2`. */
export interface ConeOptions extends BuildOptions {
  readonly radius: number;
  readonly height: number;
}

export interface SphereOptions extends BuildOptions {
  readonly radius: number;
}

export interface TorusOptions extends BuildOptions {
  readonly major: number;
  readonly minor: number;
}

export interface ExtrudeOptions extends BuildOptions {
  /** Outline in the frame xy plane, either winding. */
  readonly profile: readonly P2[];
  /** Through holes strictly inside the outline, either winding. */
  readonly holes?: readonly (readonly P2[])[];
  /** Extent along the frame +z from the xy plane. */
  readonly depth: number;
}

export interface RevolveOptions extends BuildOptions {
  /**
   * `[radius, z]` polyline, counter-clockwise in the (radius, z) plane, revolved a full turn
   * about the frame z. Open profiles start and end on the axis (radius 0); closed ones repeat
   * the first point and keep every radius positive.
   */
  readonly profile: readonly P2[];
}

function checkFrame(options: BuildOptions): Result<never, ModelingError> | undefined {
  if (options.frame === undefined) return undefined;
  const defect = frameDefect(options.frame);
  if (defect !== undefined) {
    return brepFail('brep-bad-argument', 'an orthonormal right-handed frame', { reason: defect });
  }
  return undefined;
}

function finishBuilt(res: ReturnType<typeof unwrapBrepShape>): Result<Shape, ModelingError> {
  if (res.ok) markValidStructure(res.value);
  return res;
}

export function box(options: BoxOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!Array.isArray(options.size) || options.size.length !== 3) {
    return brepFail('brep-bad-argument', 'size is a 3-number tuple', { size: options.size });
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildBox(options)));
}

export function cylinder(options: CylinderOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildCylinder(options)));
}

export function cone(options: ConeOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildCone(options)));
}

export function sphere(options: SphereOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildSphere(options)));
}

export function torus(options: TorusOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  return finishBuilt(unwrapBrepShape(rustBrepBuildTorus(options)));
}

export function extrude(options: ExtrudeOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!isPointList(options.profile, 3)) {
    return brepFail('brep-bad-argument', 'profile with at least three finite 2D points', {});
  }
  if (options.holes !== undefined) {
    if (!Array.isArray(options.holes)) {
      return brepFail('brep-bad-argument', 'holes is an array of 2D point lists', {});
    }
    for (let i = 0; i < options.holes.length; i++) {
      if (!isPointList(options.holes[i], 3)) {
        return brepFail('brep-bad-argument', 'hole with at least three finite 2D points', {
          hole: i,
        });
      }
    }
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildExtrude(options)));
}

export function revolve(options: RevolveOptions): Result<Shape, ModelingError> {
  const fErr = checkFrame(options);
  if (fErr !== undefined) return fErr;
  if (!isPointList(options.profile, 3)) {
    return brepFail(
      'brep-bad-argument',
      'profile with at least three finite [radius, z] points',
      {},
    );
  }
  return finishBuilt(unwrapBrepShape(rustBrepBuildRevolve(options)));
}
