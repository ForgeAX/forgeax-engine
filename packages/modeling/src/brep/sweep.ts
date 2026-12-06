import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepSweep,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { ToleranceOptions } from './tolerance';
import { type Curve, deepFreeze, type Shape } from './types';
import type { P2, P3 } from './vec';

export interface SweepOptions extends ToleranceOptions {
  /** Closed polygonal outline in the start frame's xy plane. */
  readonly profile: readonly P2[];
  /** Through holes in the profile plane. */
  readonly holes?: readonly (readonly P2[])[];
  /** Centerline; supported kinds are line, circle, ellipse and NURBS. */
  readonly path: Curve;
  /** Path interval; defaults to [0, 1] for line and [0, 2*pi] for circles and ellipses. */
  readonly range?: readonly [number, number];
  /** Number of interpolation stations for a curved path (2 through 128). */
  readonly stations?: number;
  /** Maximum allowed station-fit error relative to the profile/path extent (default 0.06). */
  readonly fitTolerance?: number;
  /** Total rotation of the profile about the moving tangent, in radians. */
  readonly twist?: number;
  /** Preferred x direction for the start frame. */
  readonly xHint?: P3;
  readonly label?: string;
  readonly role?: string;
}

function bad(expected: string, detail: Record<string, unknown> = {}): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function validateSweepInput(options: SweepOptions): Result<void, ModelingError> {
  if (!Array.isArray(options.profile)) {
    return bad('a non-degenerate polygonal profile with at least 3 finite points');
  }
  if (options.holes !== undefined && !Array.isArray(options.holes)) {
    return bad('holes that are non-degenerate polygonal rings');
  }
  if (
    options.path === undefined ||
    !['line', 'circle', 'ellipse', 'nurbs'].includes(options.path.kind)
  ) {
    return bad('a line, circle, ellipse or NURBS path');
  }
  if (
    options.stations !== undefined &&
    (!Number.isInteger(options.stations) || options.stations < 2 || options.stations > 128)
  ) {
    return bad('an integer station count from 2 through 128', { stations: options.stations });
  }
  return ok(undefined);
}

function unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Sweep a closed polygonal profile (with optional holes) along a curve path, delegated to Rust/WASM. */
export function sweep(options: SweepOptions): Result<Shape, ModelingError> {
  const checked = validateSweepInput(options);
  if (!checked.ok) return checked;
  return unwrapShape(rustBrepSweep(options));
}
