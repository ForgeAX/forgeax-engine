import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepRevolveProfile,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { type InterpolateOptions, interpolate, type NurbsCurve } from '../nurbs';
import type { ToleranceOptions } from './tolerance';
import { deepFreeze, type Frame, type Shape } from './types';
import type { P2 } from './vec';

/** One profile edge in the (radius, z) plane, from the previous point to `to`. */
export type ProfileSegment =
  | { readonly kind: 'line'; readonly to: P2 }
  | {
      readonly kind: 'arc';
      readonly to: P2;
      /** Centre of the circle in the (radius, z) plane; on the axis it makes a sphere, off it a torus. */
      readonly center: P2;
      /** Direction about `center` (default true: counter-clockwise in the (radius, z) plane). */
      readonly ccw?: boolean;
    }
  | {
      /**
       * Free-form profile: `curve` has control points `[radius, z, 0]` and clamped end points at the
       * previous profile point and `to`. Requires a full-turn revolve; the surface is exact and rational.
       */
      readonly kind: 'nurbs';
      readonly to: P2;
      readonly curve: NurbsCurve;
    };

export interface RevolveProfileOptions extends ToleranceOptions {
  readonly start: P2;
  /**
   * Counter-clockwise in the (radius, z) plane. An open profile starts and ends on the axis
   * (radius 0); a closed one returns to `start` and keeps every radius positive.
   */
  readonly segments: readonly ProfileSegment[];
  /** Sweep about the frame z through the frame origin, in (0, 2 pi]; default a full turn. */
  readonly angle?: number;
  readonly frame?: Frame;
  /** Face labels are `<label>.s<i>`, `<label>.cap0` and `<label>.cap1`. */
  readonly label?: string;
  readonly role?: string;
}

function bad(expected: string, detail: Record<string, unknown> = {}): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function isP2(p: unknown): p is P2 {
  return Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

/**
 * Profile segment through `points` ([radius, z] pairs, the first being the previous profile point
 * and the last the segment end) by interpolation with `interpolate`.
 */
export function nurbsSegment(
  points: readonly P2[],
  options: InterpolateOptions = {},
): Result<ProfileSegment, ModelingError> {
  if (points.length < 2 || !points.every(isP2)) {
    return bad('at least two finite [radius, z] points');
  }
  const fit = interpolate(
    points.map((p): [number, number, number] => [p[0], p[1], 0]),
    options,
  );
  if (!fit.ok) return fit;
  return ok({
    kind: 'nurbs',
    to: points[points.length - 1] as P2,
    curve: fit.value,
  });
}

function validateSegment(s: ProfileSegment, index: number): Result<void, ModelingError> {
  if (s === null || typeof s !== 'object' || !isP2(s.to)) {
    return bad('a segment with a finite end point', { index });
  }
  if (s.kind === 'arc') {
    if (!isP2(s.center)) return bad('an arc with a finite centre', { index });
    return ok(undefined);
  }
  if (s.kind === 'line' || s.kind === 'nurbs') return ok(undefined);
  return err(
    modelingError('model-partial', 'a line or circular-arc profile edge', {
      reason: 'profile-edge-kind',
      index,
      kind: (s as { kind?: unknown }).kind,
    }),
  );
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

/** Revolve a mixed line/arc/NURBS profile about the frame z axis, delegated to Rust/WASM. */
export function revolveProfile(options: RevolveProfileOptions): Result<Shape, ModelingError> {
  if (!isP2(options.start) || !Array.isArray(options.segments) || options.segments.length < 1) {
    return bad('a finite start point and at least one profile segment');
  }
  for (let i = 0; i < options.segments.length; i++) {
    const segCheck = validateSegment(options.segments[i] as ProfileSegment, i);
    if (!segCheck.ok) return segCheck;
  }
  return unwrapShape(rustBrepRevolveProfile(options));
}
